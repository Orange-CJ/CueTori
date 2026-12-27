import { timing, type OperatorDiagnostics, type StreamEvent, type TurnMetrics } from '../../contracts/index'
import { LLMStreamWorker, type LlmEndpoint, type RequestTrace } from '../LLMStreamWorker'
import { makeLlmEndpoint, llmToolsEnabled } from '../LlmEndpoint'
import { TurnWatchdog } from '../TurnWatchdog'
import type { Window } from '../Window'
import { viewerKind } from '../types'
import type { ReplyOutput } from './ReplyOutput'
import type { ActiveTurn, ReplyContext, ReplyDeps, ReplyHost } from './types'

// Allow a separate finish frame after the local cap, without waiting indefinitely for more prose.
const cappedFinishGraceMs = 500

// The per-turn result remains available if a provider throws after streaming partial text.
export interface ReplyRequest {
  turn: ActiveTurn
  context: ReplyContext
  output: ReplyOutput
  watchdog: TurnWatchdog
  finishAccepted: boolean
  usedFallback: boolean
  retryIfUndelivered: boolean
  usage: TurnMetrics['usage']
}

export class ReplyModel {
  private llmFailure: 'timeout' | 'error' | null = null
  private requestPhase: 'idle' | 'requesting' | 'receiving' = 'idle'
  private readonly llmEndpoint: LlmEndpoint

  constructor(
    private readonly deps: ReplyDeps,
    private readonly host: ReplyHost,
  ) {
    this.llmEndpoint = {
      ...makeLlmEndpoint(deps.config),
      onProviderUsage: deps.onProviderUsage,
      budget: deps.requestBudget,
    }
  }

  get state(): OperatorDiagnostics['llm'] {
    return this.requestPhase === 'idle' ? this.llmFailure ?? 'idle' : this.requestPhase
  }

  prepare(turn: ActiveTurn, context: ReplyContext, output: ReplyOutput, window: Pick<Window, 'tryFiller'>): ReplyRequest {
    const { decision } = turn
    const { modelAbort, sentences } = output
    const { session } = context
    const { traces, recap } = this.deps.metrics
    const watchdog = new TurnWatchdog({
      started: turn.started,
      modelAbort,
      metrics: this.deps.metrics,
      backpressureMs: now => sentences.backpressureMs(now),
      onSlow: decision.kind === 'idle' ? undefined : () => window.tryFiller(decision.id),
      onTimeout: (reason, elapsedMs) => {
        this.llmFailure = 'timeout'
        recap.alert('timeout', session)
        traces.note(decision.id, reason === 'first_token' ? 'timeout_token' : reason === 'first_text' ? 'timeout_text' : reason)
        this.deps.observe('llm', { type: 'watchdog_abort', id: decision.id, reason, elapsedMs })
      },
    })
    return { turn, context, output, watchdog, finishAccepted: false, usedFallback: false, retryIfUndelivered: false, usage: null }
  }

  private traceFor({ turn, output, watchdog }: ReplyRequest, hasTools: boolean) {
    const { decision } = turn
    const { modelAbort } = output
    const observeRequest = this.deps.metrics.traces.requestObserver(decision.selected)
    let continuing = false
    return (event: RequestTrace) => {
      const now = performance.now()
      watchdog.trace(event, now)
      if (event.type === 'response_progress') return
      observeRequest(event)
      if (event.type === 'tool_tail') {
        continuing = true
      } else if (event.type === 'response_headers' && (!hasTools || continuing)) {
        // Only tool selection can still issue a new request after receiving headers.
        turn.promptSealed = true
      } else if (event.type === 'content_finished') {
        turn.tailAbort = modelAbort
        turn.promptSealed = true
        watchdog.stop()
      }
      this.deps.observe('llm', { ...event, id: decision.id, elapsedMs: Math.round(now - turn.started) })
    }
  }

  async stream(request: ReplyRequest, finishContent: (reason: string) => void): Promise<void> {
    const { turn, context, output, watchdog } = request
    const { decision } = turn
    const { session, settings: snapshot } = context
    const { traces, recap } = this.deps.metrics
    const { modelAbort, text } = output
    let capTimer: ReturnType<typeof setTimeout> | undefined
    const onTail = (reason: string) => {
      clearTimeout(capTimer)
      finishContent(reason)
    }
    try {
      const key = this.host.requestKey()
      const { replyProvider } = this.deps
      if (!key && !replyProvider) return traces.note(decision.id, 'no_key')
      const plugins = decision.kind === 'idle' ? null : this.deps.plugins
      if (plugins) traces.note(decision.id, 'references')
      const references = plugins ? await plugins.references(decision.selected, modelAbort.signal) : undefined
      if (modelAbort.signal.aborted) return
      if (plugins) traces.note(decision.id, 'references_done')
      const tools = !replyProvider && plugins && llmToolsEnabled(this.llmEndpoint, snapshot.thinking) ? plugins.modelTools() : []
      const prompt = this.deps.context.assemble(
        decision.selected,
        this.host.refreshPeers(decision),
        snapshot,
        {
          proactiveTopic: decision.kind === 'idle' ? decision.selected.text : undefined,
          references, hasTools: tools.length > 0,
          trackSources: sources => { turn.promptSources = sources },
        }
      )
      const trace = this.traceFor(request, tools.length > 0)
      const worker = key ? new LLMStreamWorker(key, snapshot, modelAbort.signal, this.llmEndpoint, trace, tools) : null
      this.requestPhase = 'requesting'
      const selectedText = replyProvider && decision.kind !== 'idle' && ['chat', 'sc'].includes(viewerKind(decision.selected))
        ? decision.selected.text : undefined
      traces.note(decision.id, replyProvider ? 'astra' : 'http')
      const stream = replyProvider ? replyProvider.stream(prompt, selectedText, modelAbort.signal, trace, {
        async *stream(messages, onTail) {
          traces.note(decision.id, 'fallback')
          recap.alert('fallback', session)
          request.usedFallback = true
          if (worker) yield* worker.stream(messages, onTail)
          else if (!replyProvider.ready) request.retryIfUndelivered = true
          // A ready provider declined this input. Requeueing would immediately pick the same route.
          else yield { type: 'error', status: null, code: 'fallback_unavailable', message: 'no HTTP fallback', retriable: false }
        },
      }, onTail) : worker!.stream(prompt, onTail)
      for await (const event of stream) {
        if (modelAbort.signal.aborted) break
        if (event.type === 'text' || event.type === 'reasoning') {
          if (text.clamped) continue
          if (watchdog.firstToken === null) {
            traces.note(decision.id, 'first_token')
            this.requestPhase = 'receiving'
          }
          // Visible text belongs to the final answer. No prompt can be resent.
          if (event.type === 'text' && watchdog.firstText === null) {
            traces.note(decision.id, 'first_text')
            turn.promptSealed = true
          }
          watchdog.token(event.type)
          if (event.type === 'reasoning') {
            output.reasoning(event.delta)
          } else {
            output.endThinking()
            watchdog.beginAppend()
            try {
              await text.append(event.delta)
            } finally {
              watchdog.endAppend()
            }
            if (text.clamped) {
              // Close output immediately. Only the transport may continue, for status and usage.
              finishContent('length')
              capTimer = setTimeout(() => {
                if (modelAbort.signal.aborted) return
                // Only our own deadline can accept a capped answer without a provider stop.
                request.finishAccepted = true
                modelAbort.abort()
              }, cappedFinishGraceMs)
            }
          }
        } else if (event.type === 'done') {
          // Providers without an early content boundary finish here.
          onTail(event.finishReason)
          request.finishAccepted = event.finishReason === 'stop'
          this.llmFailure = request.finishAccepted ? null : 'error'
          request.usage = event.usage ?? null
          this.deps.metrics.faults.delete('llm_http')
          if (request.finishAccepted) {
            this.deps.metrics.faults.delete('llm_cut')
          } else {
            this.deps.metrics.faults.add('llm_cut')
            traces.note(decision.id, 'incomplete')
            this.deps.metrics.count('llm.incomplete')
            this.deps.observe('llm', { type: 'incomplete', id: decision.id, finishReason: event.finishReason })
          }
        } else {
          clearTimeout(capTimer)
          this.handleError(event, request)
          break
        }
      }
    } finally {
      clearTimeout(capTimer)
      this.requestPhase = 'idle'
      turn.promptSealed = true
      watchdog.stop()
    }
  }

  private handleError(event: Extract<StreamEvent, { type: 'error' }>, request: ReplyRequest): void {
    const { turn, context: { session } } = request
    const { decision } = turn
    const { traces, recap } = this.deps.metrics
    this.deps.metrics.count(`llm.error.${event.code}`)
    this.llmFailure = event.status === 408 || event.status === 504 ? 'timeout' : 'error'
    if (this.llmFailure === 'timeout') recap.alert('timeout', session)
    this.deps.metrics.faults.add(event.code === 'llm_cut' ? 'llm_cut' : 'llm_http')
    traces.note(decision.id, 'llm_error', { status: event.status ?? undefined })
    const http = !this.deps.replyProvider || request.usedFallback
    const auth = http && (event.status === 401 || event.status === 403)
    const limited = http && (event.status === 429 || (event.retriable && event.retryAfterMs !== undefined))
    // Only a fallback auth error has another route. Never replay a completed stream or spin on a zero delay.
    request.retryIfUndelivered = !turn.tailAbort && (auth ? request.usedFallback : limited && event.retryAfterMs !== 0)
    if (auth) {
      this.host.authFailed()
    } else if (limited) {
      const delayMs = event.retryAfterMs ?? timing.llmRateLimitBackoffMs
      this.host.backoff(performance.now() + delayMs)
      traces.note(decision.id, 'cooldown', { delayMs })
    }
    console.error(JSON.stringify({ type: 'llm.error', id: decision.id, code: event.code, status: event.status }))
  }
}
