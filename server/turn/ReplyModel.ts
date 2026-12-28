import { timing, type OperatorDiagnostics, type StreamEvent, type TurnMetrics } from '../../contracts/index'
import { LLMStreamWorker, type LlmEndpoint } from '../LLMStreamWorker'
import { makeLlmEndpoint, llmToolsEnabled } from '../LlmEndpoint'
import { TurnWatchdog } from '../TurnWatchdog'
import type { Window } from '../Window'
import { notify, notifyTrace, viewerKind, type RequestProgress } from '../types'
import type { ReplyOutput } from './ReplyOutput'
import type { ActiveTurn, ReplyContext, ReplyDeps, ReplyHost } from './types'

// Local output can end before the provider sends its final frame.
const localFinishGraceMs = 500

// The per-turn result remains available if a provider throws after streaming partial text.
export interface ReplyRequest {
  turn: ActiveTurn
  context: ReplyContext
  output: ReplyOutput
  watchdog: TurnWatchdog
  providerFinish?: string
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
    const { sentences } = output
    const { session } = context
    const { traces, recap } = this.deps.metrics
    const watchdog = new TurnWatchdog({
      started: turn.started,
      modelAbort: turn.modelAbort,
      metrics: this.deps.metrics,
      backpressureMs: now => sentences.backpressureMs(now),
      onSlow: decision.kind === 'idle' ? undefined : () => window.tryFiller(decision.id),
      onTimeout: (reason, elapsedMs) => {
        this.llmFailure = 'timeout'
        notify('llm.timeout', () => recap.alert('timeout', session))
        notifyTrace(traces, decision.id, reason === 'first_token' ? 'timeout_token' : reason === 'first_text' ? 'timeout_text' : reason)
        this.deps.observe('llm', { type: 'watchdog_abort', id: decision.id, reason, elapsedMs })
      },
    })
    return { turn, context, output, watchdog, finishAccepted: false, usedFallback: false, retryIfUndelivered: false, usage: null }
  }

  private observerFor({ turn }: ReplyRequest) {
    const { traces } = this.deps.metrics
    const { decision } = turn
    let record: ReturnType<typeof traces.requestObserver> | undefined
    return (event: RequestProgress | { type: 'content_finished' }) => {
      const elapsedMs = Math.round(performance.now() - turn.started)
      notify('llm.' + event.type, () => {
        record ??= traces.requestObserver(decision.selected)
        return record(event)
      })
      this.deps.observe('llm', { ...event, id: decision.id, elapsedMs })
    }
  }

  async stream(request: ReplyRequest, finishContent: (reason: string) => void): Promise<void> {
    const { turn, context, output, watchdog } = request
    const { decision } = turn
    const { session, settings: snapshot } = context
    const { traces, recap } = this.deps.metrics
    const { modelAbort } = turn
    const { text } = output
    const observe = this.observerFor(request)
    let localTimer: ReturnType<typeof setTimeout> | undefined
    const waitForFinish = () => {
      if (modelAbort.signal.aborted || request.providerFinish !== undefined || localTimer) return
      // Only the local grace period applies once we stop consuming generated text.
      watchdog.stop()
      localTimer = setTimeout(() => {
        if (modelAbort.signal.aborted) return
        // A cap can complete locally. A safety block never authorizes the provider's answer.
        if (text.clamped && !text.blocked) this.acceptFinish(request)
        modelAbort.abort()
      }, localFinishGraceMs)
    }
    const stopWaiting = () => {
      turn.abort.signal.removeEventListener('abort', waitForFinish)
      clearTimeout(localTimer)
      watchdog.stop()
    }
    const onTail = (reason: string) => {
      if (request.providerFinish !== undefined || modelAbort.signal.aborted) return
      request.providerFinish = reason
      stopWaiting()
      turn.promptSealed = true
      finishContent(reason)
      observe({ type: 'content_finished' })
    }
    // Synthesis can block speech while the transport is waiting for its next frame.
    turn.abort.signal.addEventListener('abort', waitForFinish, { once: true })
    try {
      if (modelAbort.signal.aborted) return
      const key = this.host.requestKey()
      const { replyProvider } = this.deps
      if (!key && !replyProvider) return notifyTrace(traces, decision.id, 'no_key')
      const plugins = decision.kind === 'idle' ? null : this.deps.plugins
      if (plugins) notifyTrace(traces, decision.id, 'references')
      const references = plugins ? await plugins.references(decision.selected, modelAbort.signal) : undefined
      if (modelAbort.signal.aborted) return
      if (plugins) notifyTrace(traces, decision.id, 'references_done')
      const tools = !replyProvider && plugins && llmToolsEnabled(this.llmEndpoint, snapshot.thinking) ? plugins.modelTools() : []
      const peers = this.host.refreshInputs(turn)
      if (modelAbort.signal.aborted) return
      const prompt = this.deps.context.assemble(
        decision.selected,
        peers,
        snapshot,
        {
          proactiveTopic: decision.kind === 'idle' ? decision.selected.text : undefined,
          references, hasTools: tools.length > 0,
          trackSources: sources => { turn.promptSources = sources },
        }
      )
      let continuing = false
      const progress = (event: RequestProgress) => {
        watchdog.progress(event, performance.now())
        if (event.type === 'response_progress') return
        if (event.type === 'tool_tail') continuing = true
        // A tool selection can still resend the prompt in its continuation.
        if (event.type === 'response_headers' && (!tools.length || continuing)) turn.promptSealed = true
        observe(event)
      }
      const worker = key ? new LLMStreamWorker(key, snapshot, modelAbort.signal, this.llmEndpoint, progress, tools) : null
      this.requestPhase = 'requesting'
      const selectedText = replyProvider && decision.kind !== 'idle' && ['chat', 'sc'].includes(viewerKind(decision.selected))
        ? decision.selected.text : undefined
      notifyTrace(traces, decision.id, replyProvider ? 'astra' : 'http')
      const explicit = turn.promptSources!
      const stream = replyProvider ? replyProvider.stream(prompt, selectedText, modelAbort.signal, progress, {
        async *stream(messages, onTail) {
          turn.promptSources = explicit
          request.usedFallback = true
          notifyTrace(traces, decision.id, 'fallback')
          notify('llm.fallback', () => recap.alert('fallback', session))
          if (worker) yield* worker.stream(messages, onTail)
          else if (!replyProvider.ready) request.retryIfUndelivered = true
          // A ready provider declined this input. Requeueing would immediately pick the same route.
          else yield { type: 'error', status: null, code: 'fallback_unavailable', message: 'no HTTP fallback', retriable: false }
        },
      }, onTail, (session, reused) => {
        const sources = this.deps.context.attachPromptSession(session, reused, explicit, decision.selected.id)
        if (!sources) return false
        turn.promptSources = sources
        return true
      }) : worker!.stream(prompt, onTail)
      for await (const event of stream) {
        if (modelAbort.signal.aborted) break
        if (event.type === 'text' || event.type === 'reasoning') {
          if (text.clamped || text.blocked) continue
          const firstToken = watchdog.firstToken === null
          const firstText = event.type === 'text' && watchdog.firstText === null
          if (firstToken) this.requestPhase = 'receiving'
          if (firstText) turn.promptSealed = true
          watchdog.token(event.type)
          if (firstToken) notifyTrace(traces, decision.id, 'first_token')
          if (firstText) notifyTrace(traces, decision.id, 'first_text')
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
            if (text.clamped || text.blocked) {
              waitForFinish()
              finishContent(text.blocked ? 'content_filter' : 'length')
            }
          }
        } else if (event.type === 'done') {
          // Providers without an early content boundary finish here.
          onTail(event.finishReason)
          request.usage = event.usage ?? null
          if (event.finishReason === 'stop') this.acceptFinish(request)
          else {
            this.llmFailure = 'error'
            this.deps.metrics.faults.delete('llm_http')
            this.deps.metrics.faults.add('llm_cut')
            notifyTrace(traces, decision.id, 'incomplete')
            notify('llm.incomplete', () => this.deps.metrics.count('llm.incomplete'))
            this.deps.observe('llm', { type: 'incomplete', id: decision.id, finishReason: event.finishReason })
          }
        } else {
          // Iterator cleanup can outlive the local deadline. The received error wins now.
          stopWaiting()
          this.handleError(event, request)
          break
        }
      }
    } finally {
      stopWaiting()
      this.requestPhase = 'idle'
      turn.promptSealed = true
    }
  }

  private acceptFinish(request: ReplyRequest): void {
    request.finishAccepted = true
    this.llmFailure = null
    this.deps.metrics.faults.delete('llm_http')
    this.deps.metrics.faults.delete('llm_cut')
  }

  private handleError(event: Extract<StreamEvent, { type: 'error' }>, request: ReplyRequest): void {
    const { turn, context: { session } } = request
    const { decision } = turn
    const { traces, recap } = this.deps.metrics
    this.llmFailure = event.status === 408 || event.status === 504 ? 'timeout' : 'error'
    this.deps.metrics.faults.add(event.code === 'llm_cut' ? 'llm_cut' : 'llm_http')
    const http = !this.deps.replyProvider || request.usedFallback
    const auth = http && (event.status === 401 || event.status === 403)
    const limited = http && (event.status === 429 || (event.retriable && event.retryAfterMs !== undefined))
    // Only a fallback auth error has another route. Never replay a completed stream or spin on a zero delay.
    request.retryIfUndelivered = request.providerFinish === undefined &&
      (auth ? request.usedFallback : limited && event.retryAfterMs !== 0)
    notify('llm.error', () => this.deps.metrics.count(`llm.error.${event.code}`))
    if (this.llmFailure === 'timeout') notify('llm.timeout', () => recap.alert('timeout', session))
    notifyTrace(traces, decision.id, 'llm_error', { status: event.status ?? undefined })
    if (auth) {
      this.host.authFailed()
    } else if (limited) {
      const delayMs = event.retryAfterMs ?? timing.llmRateLimitBackoffMs
      this.host.backoff(performance.now() + delayMs)
      notifyTrace(traces, decision.id, 'cooldown', { delayMs })
    }
    console.error(JSON.stringify({ type: 'llm.error', id: decision.id, code: event.code, status: event.status }))
  }
}
