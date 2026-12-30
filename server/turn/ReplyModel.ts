import type { OperatorDiagnostics, TurnMetrics } from '../../contracts/index'
import { toolSelector, withTools, type ModelEvent, type ModelFailure, type StreamEngine } from './ModelCompletion'
import { TurnWatchdog } from '../TurnWatchdog'
import type { Window } from '../Window'
import { notify, notifyTrace, readDiagnostic, viewerKind, viewerText, type Prompt, type RequestProgress } from '../types'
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

  constructor(
    private readonly deps: ReplyDeps,
    private readonly host: ReplyHost,
  ) {}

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
      record ??= readDiagnostic('llm.observer', () => traces.requestObserver(decision.selected))
      notify('llm.' + event.type, () => record?.(event))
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
      const progress = (event: RequestProgress) => {
        watchdog.progress(event, performance.now())
        if (event.type !== 'response_progress') observe(event)
      }
      const engine = this.host.openCompletion(snapshot, modelAbort.signal, progress, () => { turn.promptSealed = true })
      const { replyProvider } = this.deps
      if (!engine && !replyProvider) return notifyTrace(traces, decision.id, 'no_key')
      const lookup = decision.kind === 'idle' ? undefined : this.deps.references
      if (lookup) notifyTrace(traces, decision.id, 'references')
      const references = lookup ? await lookup(decision.selected, modelAbort.signal) : undefined
      if (modelAbort.signal.aborted) return
      if (lookup) notifyTrace(traces, decision.id, 'references_done')
      const select = decision.kind !== 'idle' && !replyProvider ? toolSelector(engine) : undefined
      const tools = select ? this.deps.modelTools?.() ?? [] : []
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
      this.requestPhase = 'requesting'
      const route = (replyProvider ?? engine)?.trace
      if (route) notifyTrace(traces, decision.id, route)
      if (modelAbort.signal.aborted) return
      const stream = replyProvider ? this.sessionReply(request, prompt, progress, onTail, engine)
        : select && tools.length ? withTools(select, prompt, onTail, tools, modelAbort.signal, progress)
        : engine!.stream(prompt, onTail)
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
          break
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

  private async *sessionReply(request: ReplyRequest, prompt: Prompt, progress: (event: RequestProgress) => void,
    tail: (reason: string) => void, backup?: StreamEngine): AsyncGenerator<ModelEvent> {
    const provider = this.deps.replyProvider!
    const { turn } = request
    const { decision, modelAbort: { signal } } = turn
    const selected = decision.kind !== 'idle' && ['chat', 'sc'].includes(viewerKind(decision.selected))
      ? viewerText(decision.selected) : undefined
    const explicit = turn.promptSources!
    // Message fields are mutable. A provider may edit its copy without changing the backup input.
    const stream = provider.stream(prompt.map(message => ({ ...message })), selected, signal, progress, tail, (session, reused) => {
      const sources = this.deps.context.attachPromptSession(session, reused, explicit, decision.selected.id)
      if (!sources) return false
      turn.promptSources = sources
      return true
    })
    // Close the primary iterator before handing off. It cannot choose a different prompt or retry twice.
    let unavailable = false
    for await (const event of stream) {
      if (event.type === 'unavailable') {
        unavailable = true
        break
      }
      yield event
    }
    if (!unavailable || signal.aborted || turn.abort.signal.aborted) return
    if (request.watchdog.firstText !== null || request.providerFinish !== undefined) {
      yield { type: 'error', status: null, code: 'llm_cut' }
      return
    }
    turn.promptSources = explicit
    request.usedFallback = true
    const { traces, recap } = this.deps.metrics
    notifyTrace(traces, decision.id, 'fallback')
    notify('llm.fallback', () => recap.alert('fallback', request.context.session))
    if (signal.aborted) return
    if (backup) yield* backup.stream(prompt, tail)
    else if (!provider.ready) request.retryIfUndelivered = true
    // A ready provider declined this input. Requeueing would immediately pick the same route.
    else yield { type: 'error', status: null, code: 'fallback_unavailable' }
  }

  private acceptFinish(request: ReplyRequest): void {
    request.finishAccepted = true
    this.llmFailure = null
    this.deps.metrics.faults.delete('llm_http')
    this.deps.metrics.faults.delete('llm_cut')
  }

  private handleError(event: ModelFailure, request: ReplyRequest): void {
    const { turn, context: { session } } = request
    const { decision } = turn
    const { traces, recap } = this.deps.metrics
    this.llmFailure = event.timeout ? 'timeout' : 'error'
    this.deps.metrics.faults.add(event.code === 'llm_cut' ? 'llm_cut' : 'llm_http')
    // A session owns its own recovery. Its faults must never disable the default route.
    const { auth, backoffMs } = !this.deps.replyProvider || request.usedFallback ? event : {}
    // Only a fallback auth error has another route. Never replay a completed stream or spin on a zero delay.
    request.retryIfUndelivered = request.providerFinish === undefined &&
      (auth ? request.usedFallback : backoffMs !== undefined && backoffMs > 0)
    notify('llm.error', () => this.deps.metrics.count(`llm.error.${event.code}`))
    if (this.llmFailure === 'timeout') notify('llm.timeout', () => recap.alert('timeout', session))
    notifyTrace(traces, decision.id, 'llm_error', { status: event.status ?? undefined })
    if (auth) {
      this.host.authFailed()
    } else if (backoffMs !== undefined) {
      this.host.backoff(performance.now() + backoffMs)
      notifyTrace(traces, decision.id, 'cooldown', { delayMs: backoffMs })
    }
    console.error(JSON.stringify({ type: 'llm.error', id: decision.id, code: event.code, status: event.status }))
  }
}
