import { initial, budgetMs, promptCacheRate, timing } from '../../contracts/index'
import type { OperatorDiagnostics, PaidOutcome, Settings, TurnMetrics, TurnTiming } from '../../contracts/index'
import type { PromptSources } from '../ContextManager'
import { LLMStreamWorker, type LlmEndpoint, type RequestTrace } from '../LLMStreamWorker'
import { makeLlmEndpoint, llmToolsEnabled } from '../LlmEndpoint'
import { ContentSafetyFilter } from '../ContentSafety'
import type { OperatorCommands } from '../OperatorCommands'
import type { PlaybackSession } from '../PlaybackSession'
import { SentenceStream } from '../SentenceStream'
import { TurnTextStream } from '../TurnTextStream'
import { TurnWatchdog } from '../TurnWatchdog'
import { TTSPipeline } from '../TTSPipeline'
import type { MemoryChatPair } from '../../contracts/wire'
import type { Decision, Window } from '../Window'
import { viewerKind } from '../types'
import type { CoordinatorDeps, PlaybackHost } from './types'

function elapsed(start: number | null | undefined, end: number | null | undefined): number | null {
  return start != null && end != null && end >= start ? Math.round(end - start) : null
}

export interface ActiveTurn {
  decision: Decision
  abort: AbortController
  tailAbort?: AbortController
  started: number
  playback: PlaybackSession
  filteredWithoutReply?: boolean
  revoked?: boolean
  // Edits affect prompts that could still be resent. Revocations also cover playback and commit.
  promptSources?: PromptSources
  promptSealed?: boolean
  sourceRevoked?: boolean
  retryUnplayedPaid?: boolean
}

interface ReplyHost extends PlaybackHost {
  requestKey(): string | undefined
  authFailed(turn: ActiveTurn): Promise<void> | null
  backoff(until: number): void
  canRetryPaid(): boolean
  hasFiller(id: string): boolean
  settled(turn: ActiveTurn, outcome: PaidOutcome, requeue: boolean): void
}

type ReplyDeps = Pick<CoordinatorDeps, 'config' | 'tts' | 'context' | 'plugins' | 'metrics' | 'observe'
  | 'replyProvider' | 'onProviderUsage' | 'requestBudget'>

/** Streams one live reply at a time. Only the coordinator admits or requeues turns. */
export class LiveReply {
  private llmFailure: 'timeout' | 'error' | null = null
  lastReplyAt: number | null = null
  replyFailures = 0
  private requestPhase: 'idle' | 'requesting' | 'receiving' = 'idle'
  private readonly llmEndpoint: LlmEndpoint
  private readonly safety: ContentSafetyFilter

  constructor(
    private readonly deps: ReplyDeps,
    private readonly commands: Pick<OperatorCommands, 'settings' | 'discussionStartedAt'>,
    private readonly host: ReplyHost,
  ) {
    this.llmEndpoint = {
      ...makeLlmEndpoint(deps.config),
      onProviderUsage: deps.onProviderUsage,
      budget: deps.requestBudget,
    }
    this.safety = new ContentSafetyFilter(deps.config?.blockedWords ?? [])
  }

  get state(): OperatorDiagnostics['llm'] {
    return this.requestPhase === 'idle' ? this.llmFailure ?? 'idle' : this.requestPhase
  }

  private createTextStream(turn: ActiveTurn, emitText: (visible: string) => void) {
    const { decision } = turn
    const emotion = decision.priority >= 3 ? 'happy' : 'neutral'
    const fastFirstClause = Boolean(this.deps.tts.segmentText) && this.deps.config.ttsPlaybackMode !== 'sentence'
    const shortOpening = fastFirstClause ? this.deps.replyProvider?.firstClauseChars : undefined
    const sentences = new SentenceStream(
      decision.id,
      emotion,
      shortOpening ?? initial.minSentenceChars,
      initial.maxSentenceChars,
      false,
      {
        firstClauseWeakCut: fastFirstClause,
        firstClauseWeakMinChars: shortOpening,
        firstSentenceGraceMs: fastFirstClause && this.deps.config.ttsPlaybackMode === 'adaptive'
          ? initial.firstSentenceGraceMs : undefined,
      }
    )
    const modelAbort = new AbortController()
    const text = new TurnTextStream(emotion, {
      sentences,
      signal: turn.abort.signal,
      modelAbort,
      safety: this.safety,
      blockedReply: this.deps.config.blockedReply,
      emitText,
      onBlocked: () => {
        this.deps.metrics.traces.note(decision.id, 'blocked')
        this.deps.metrics.count('safety.blocked')
        this.deps.observe('safety', { type: 'blocked', id: decision.id })
        if (!turn.tailAbort) modelAbort.abort()
      },
      onCutoff: () => {
        turn.abort.abort()
        void turn.playback.cutoff()
        // Clear captions and reconnect snapshots before waiting for the provider tail.
        this.host.emit({ type: 'BARGE_IN', id: decision.id, reason: 'safety' })
      },
    })
    const cancelModel = () => {
      // A safety cutoff after finish_reason still owes the provider's error/usage tail.
      if (!text.midTurnBlocked || !turn.tailAbort) modelAbort.abort()
      sentences.cancel()
    }
    turn.abort.signal.addEventListener('abort', cancelModel, { once: true })
    return { sentences, modelAbort, text, cancelModel }
  }

  private recordTimings(
    turn: ActiveTurn, watchdog: TurnWatchdog, pipeline: TTSPipeline,
    outcome: TurnTiming['outcome'], usage: TurnMetrics['usage'],
    session: string | undefined, delivery: MemoryChatPair['delivery'],
  ): void {
    const { decision, playback } = turn
    const { firstToken, firstText } = watchdog
    const timing: TurnTiming = {
      id: decision.id,
      outcome,
      stages: {
        window: elapsed(decision.arrived, decision.decidedAt),
        queue: elapsed(decision.decidedAt, turn.started),
        request: elapsed(turn.started, watchdog.firstRequestFlushedAt),
        token: elapsed(watchdog.firstRequestFlushedAt, firstToken),
        reasoning: elapsed(firstToken, firstText),
        sentence: elapsed(firstText, pipeline.synthesisStartedAt),
        synthesis: elapsed(pipeline.synthesisStartedAt, pipeline.firstRawPcmAt),
        buffer: elapsed(pipeline.firstRawPcmAt, playback.firstPcm),
        submit: elapsed(playback.firstPcm, playback.firstAccepted),
        device: elapsed(playback.firstAccepted, playback.firstPlayout),
        total: elapsed(decision.arrived, playback.firstPlayout),
      },
    }
    if (!decision.proactive) this.deps.metrics.recordTurn(timing)
    this.deps.metrics.recap.turn(session, !!decision.proactive, timing, decision.arrived, delivery)
    this.host.emit(
      {
        type: 'metrics',
        id: decision.id,
        firstTokenMs: firstToken === null ? null : firstToken - turn.started,
        firstTextMs: firstText === null ? null : firstText - turn.started,
        usage,
        cacheHitRate: promptCacheRate(usage),
        p95Ms: Object.fromEntries(
          Object.keys(budgetMs).map(key => [key, this.deps.metrics.p95(key)])
        ) as TurnMetrics['p95Ms'],
      },
      'operator'
    )
  }

  async run(turn: ActiveTurn, window: Pick<Window, 'markReplied' | 'tryFiller'>): Promise<void> {
    const { decision, playback } = turn
    let output: ReturnType<LiveReply['createTextStream']> | undefined
    let activeWatchdog: TurnWatchdog | undefined
    let settlement: { ok: boolean; cancelled: boolean; captionOnly: boolean; paidOutcome: PaidOutcome } | undefined
    const retryPaid = () => turn.retryUnplayedPaid && this.host.canRetryPaid() &&
      !turn.revoked && !output?.text.blocked && decision.priority >= 3 && playback.firstAccepted === null

    try {
      const traces = this.deps.metrics.traces
      const { recap } = this.deps.metrics
      const session = decision.proactive ? recap.idle() : traces.start(decision.selected, decision.id)
      const observeRequest = traces.requestObserver(decision.selected)
      output = this.createTextStream(turn, visible => {
        this.host.emit({ type: 'control', ...control(), text_chunk: visible })
      })

      const { sentences, modelAbort, text } = output
      const snapshot: Settings = structuredClone(this.commands.settings)
      // A queue pause or plugin filter can span a topic change. Still answer the
      // selected message, but don't seed the new discussion with the old window.
      const currentWindow = decision.arrived >= this.commands.discussionStartedAt
      const others = currentWindow ? decision.others : []
      if (
        snapshot.longQuestionLow &&
        snapshot.thinking === 'disabled' &&
        Array.from(decision.selected.text).length >= 80 &&
        /为什么|推导|算一下/u.test(decision.selected.text)
      ) {
        snapshot.thinking = 'low'
      }

      this.host.getMood(decision.priority)
      const control = () => ({
        id: decision.id,
        ...this.host.getMood(),
        emotion_tag: text.emotion,
        mood_baseline: snapshot.mood_baseline,
        // Keep reading through reasoning, emotion tags and held text. Face the
        // audience as soon as the first visible reply reaches the stage.
        gaze_target: decision.proactive || /\S/u.test(text.caption) ? ('camera' as const) : ('danmaku_box' as const),
        half_life_ms: initial.halfLifeMs,
      })

      this.host.emit({ type: 'STATE_THINKING', id: decision.id })
      this.host.emit({ type: 'control', ...control() })

      // Local previews and demos keep their own playback path without the live word list.
      this.deps.tts.voice = snapshot.voice
      const pipeline = new TTSPipeline(
        this.deps.tts,
        turn.abort.signal,
        this.host.emit,
        this.deps.config,
        event => this.deps.observe('pipeline', event),
        undefined,
        this.safety.active ? { filter: this.safety, onBlock: text.block } : undefined,
        traces,
      )

      let thinkingEnded = false
      let ending: 'done' | 'truncated' | 'interrupted' = 'truncated'
      let usedFallback = false
      let retryIfUndelivered = false
      let usage: TurnMetrics['usage'] = null
      let audioFailed = false

      const endThinking = () => {
        if (!thinkingEnded) {
          thinkingEnded = true
          this.host.emit({ type: 'THINKING_END', id: decision.id })
        }
      }

      const failAudio = (error: unknown) => {
        if (audioFailed) return
        audioFailed = true
        traces.note(decision.id, 'audio_error')
        recap.alert('audioError', session)
        console.error('audio.pipeline', String(error))
        if (playback.firstPcm !== null || this.host.hasFiller(decision.id)) void turn.playback.cutoff()
        sentences.cancel()
      }
      pipeline.failure.addEventListener('abort', () => failAudio(pipeline.failure.reason), { once: true })
      const watchdog = new TurnWatchdog({
        started: turn.started,
        modelAbort,
        metrics: this.deps.metrics,
        backpressureMs: now => sentences.backpressureMs(now),
        onSlow: decision.proactive ? undefined : () => window.tryFiller(decision.id),
        onTimeout: (reason, elapsedMs) => {
          this.llmFailure = 'timeout'
          recap.alert('timeout', session)
          traces.note(decision.id, reason === 'first_token' ? 'timeout_token' : reason === 'first_text' ? 'timeout_text' : reason)
          this.deps.observe('llm', { type: 'watchdog_abort', id: decision.id, reason, elapsedMs })
        },
      })
      activeWatchdog = watchdog
      const audio = playback.pump(pipeline, sentences, this.host.pendingCutoff, at => {
        if (watchdog.firstToken !== null) this.deps.metrics.sample('firstTokenToPcm', at - watchdog.firstToken)
      }).then(submitted => {
        if (!submitted) failAudio(new Error('device lost during audio submission'))
      }).catch(failAudio)

      let audioFinished: Promise<boolean> | undefined
      const finishAudio = async (complete: boolean) => {
        try {
          endThinking()
          if (!turn.abort.signal.aborted) {
            await text.finish(complete)
            // No caption after the final safety check means no fallback was queued for synthesis.
            turn.filteredWithoutReply = text.blocked && !text.caption
          }
          if (playback.stopped || audioFailed) sentences.cancel()
          else await sentences.end()
        } catch (error) {
          pipeline.fail(error)
          throw error
        }
        await audio
        const finished = await playback.finish(pipeline)
        if (!playback.ended && !playback.stopped && playback.firstPcm !== null &&
            !pipeline.playbackSignal.aborted && !audioFailed) recap.alert('audioError', session)
        return finished
      }

      try {
        const key = this.host.requestKey()
        const { replyProvider } = this.deps
        if (!key && !replyProvider) return traces.note(decision.id, 'no_key')
        const plugins = decision.proactive ? null : this.deps.plugins
        if (plugins) traces.note(decision.id, 'references')
        const references = plugins ? await plugins.references(decision.selected, modelAbort.signal) : undefined
        if (modelAbort.signal.aborted) return
        if (plugins) traces.note(decision.id, 'references_done')
        const tools = !replyProvider && plugins && llmToolsEnabled(this.llmEndpoint, snapshot.thinking) ? plugins.modelTools() : []
        const prompt = this.deps.context.assemble(
          decision.selected,
          others,
          snapshot,
          {
            proactiveTopic: decision.proactive ? decision.idleTopic ?? decision.selected.text : undefined,
            references, hasTools: tools.length > 0,
            trackSources: sources => { turn.promptSources = sources },
          }
        )
        let continuing = false
        const trace = (event: RequestTrace) => {
          const now = performance.now()
          watchdog.trace(event, now)
          if (event.type === 'response_progress') return
          observeRequest(event)
          if (event.type === 'tool_tail') {
            continuing = true
          } else if (event.type === 'response_headers' && (!tools.length || continuing)) {
            // Only tool selection can still issue a new request after receiving headers.
            turn.promptSealed = true
          } else if (event.type === 'content_finished') {
            turn.tailAbort = modelAbort
            turn.promptSealed = true
            watchdog.stop()
          }
          this.deps.observe('llm', { ...event, id: decision.id, elapsedMs: Math.round(now - turn.started) })
        }
        const worker = key ? new LLMStreamWorker(key, snapshot, modelAbort.signal, this.llmEndpoint, trace, tools) : null
        this.requestPhase = 'requesting'
        // Drain audio while the provider sends usage or an error. Only the terminal
        // stream result can commit history, award reply credit or publish speak_done.
        const tail = (reason: string) => {
          audioFinished ??= finishAudio(reason === 'stop').catch(error => {
            failAudio(error)
            return false
          })
        }
        const selectedText = replyProvider && !decision.proactive && ['chat', 'sc'].includes(viewerKind(decision.selected))
          ? decision.selected.text : undefined
        traces.note(decision.id, replyProvider ? 'astra' : 'http')
        const stream = replyProvider ? replyProvider.stream(prompt, selectedText, modelAbort.signal, trace, {
          async *stream(messages, onTail) {
            traces.note(decision.id, 'fallback')
            recap.alert('fallback', session)
            usedFallback = true
            if (worker) yield* worker.stream(messages, onTail)
            else if (!replyProvider.ready) retryIfUndelivered = true
            // A ready provider declined this input. Requeueing would immediately pick the same route.
            else yield { type: 'error', status: null, code: 'fallback_unavailable', message: 'no HTTP fallback', retriable: false }
          },
        }, tail) : worker!.stream(prompt, tail)
        for await (const event of stream) {
          if (modelAbort.signal.aborted) break
          if (event.type === 'text' || event.type === 'reasoning') {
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
              this.host.emit({ type: 'control', ...control(), reasoning_chunk: event.delta }, 'operator')
            } else {
              endThinking()
              watchdog.beginAppend()
              try {
                await text.append(event.delta)
              } finally {
                watchdog.endAppend()
              }
            }
          } else if (event.type === 'done') {
            this.llmFailure = event.finishReason === 'stop' ? null : 'error'
            usage = event.usage ?? null
            this.deps.metrics.faults.delete('llm_http')
            if (event.finishReason === 'stop') {
              if (!text.clamped) ending = 'done'
              this.deps.metrics.faults.delete('llm_cut')
            } else {
              this.deps.metrics.faults.add('llm_cut')
              traces.note(decision.id, 'incomplete')
              this.deps.metrics.count('llm.incomplete')
              this.deps.observe('llm', { type: 'incomplete', id: decision.id, finishReason: event.finishReason })
            }
          } else {
            this.deps.metrics.count(`llm.error.${event.code}`)
            this.llmFailure = event.status === 408 || event.status === 504 ? 'timeout' : 'error'
            if (this.llmFailure === 'timeout') recap.alert('timeout', session)
            this.deps.metrics.faults.add(event.code === 'llm_cut' ? 'llm_cut' : 'llm_http')
            traces.note(decision.id, 'llm_error', { status: event.status ?? undefined })
            const http = !replyProvider || usedFallback
            const auth = http && (event.status === 401 || event.status === 403)
            const limited = http && (event.status === 429 || (event.retriable && event.retryAfterMs !== undefined))
            // Only a fallback auth error has another route. Never replay a completed stream or spin on a zero delay.
            retryIfUndelivered = !turn.tailAbort && (auth ? usedFallback : limited && event.retryAfterMs !== 0)
            if (auth) {
              const cutoff = this.host.authFailed(turn)
              if (cutoff) await cutoff
            } else if (limited) {
              const delayMs = event.retryAfterMs ?? timing.llmRateLimitBackoffMs
              this.host.backoff(performance.now() + delayMs)
              traces.note(decision.id, 'cooldown', { delayMs })
            }
            console.error(JSON.stringify({ type: 'llm.error', id: decision.id, code: event.code, status: event.status }))
            break
          }
        }
      } finally {
        this.requestPhase = 'idle'
        turn.promptSealed = true
        watchdog.stop()
        const deviceEndedOk = await (audioFinished ?? finishAudio(ending === 'done'))
        if (text.clamped) {
          traces.note(decision.id, 'clamped')
          ending = 'truncated'
        }
        if (playback.stopped) await playback.cutoff()
        if (turn.abort.signal.aborted) {
          ending = text.midTurnBlocked ? 'truncated' : 'interrupted'
        } else if (text.blocked && !text.midTurnBlocked && text.caption) {
          ending = 'done'
        }
        const completed = ending === 'done' || text.clamped
        const ok = completed && !playback.stopped && !text.midTurnBlocked && !audioFailed && deviceEndedOk
        if (!ok && ending === 'done') ending = 'truncated'
        // finishAudio may have published a final caption held by the safety filter.
        const hasCaption = !!text.caption.trim()
        if (retryIfUndelivered && !turn.abort.signal.aborted && !hasCaption) turn.retryUnplayedPaid = true
        const requeuePaid = retryPaid()
        const said = playback.confirmedText(pipeline)
        const captionOnly = !ok && !turn.abort.signal.aborted && playback.firstAccepted === null &&
          !text.blocked && hasCaption
        const cancelled = ending === 'interrupted'
        const paidOutcome = text.blocked ? 'filtered' : ok ? 'replied' : cancelled ? 'interrupted' : 'failed'
        settlement = { ok, cancelled, captionOnly, paidOutcome }
        // A backup failure has no Astra conversation to discard. Invalidating it
        // would also retire an unrelated warmup before it can take the queue.
        if (!usedFallback && (!ok || text.blocked || turn.revoked || text.clamped)) this.deps.replyProvider?.invalidate()
        let delivery: MemoryChatPair['delivery']
        if (!text.blocked && !turn.revoked && !turn.sourceRevoked && !requeuePaid && hasCaption) {
          delivery = said ? (playback.ended && !pipeline.hasSentenceFailure ? 'spoken' : 'partial')
            : captionOnly ? 'caption_only' : 'unconfirmed'
          this.deps.context.commit(
            {
              id: decision.id,
              eventId: decision.selected.id,
              kind: decision.proactive ? 'idle' : viewerKind(decision.selected),
              ask: decision.proactive ? '（直播间安静暖场）' : decision.selected.text,
              nickname: decision.proactive ? '暖场' : decision.selected.nickname,
              said,
              delivery,
              captionChars: Array.from(text.caption).length,
              ending,
            },
            !decision.proactive && ok && decision.selected.tags.includes('chat') ? decision.selected.uid : null,
            currentWindow ? { settings: snapshot, others } : undefined
          )
          traces.note(decision.id, 'committed', { memory: delivery })
        } else {
          const memory = turn.revoked || turn.sourceRevoked ? 'revoked' : text.blocked ? 'blocked' : requeuePaid ? 'retry' : 'no_caption'
          traces.note(decision.id, 'skipped', { memory })
        }
        if (!decision.proactive && !turn.revoked && !requeuePaid && ((ok && said) || text.blocked)) {
          window.markReplied(decision.selected)
        }
        if (!decision.proactive) {
          if (ok && !turn.revoked) {
            this.lastReplyAt = Date.now()
            this.replyFailures = 0
          } else if (!turn.abort.signal.aborted && !turn.revoked && !text.blocked) {
            this.replyFailures++
          }
        }
        this.recordTimings(turn, watchdog, pipeline, ok ? 'ok' : ending === 'interrupted' ? 'interrupted' : 'incomplete', usage, session, delivery)
      }
    } finally {
      // Setup can fail before the provider or audio pump starts. Always release the admitted turn.
      try {
        if (!settlement) {
          activeWatchdog?.stop()
          output?.cancelModel()
          // Let startRun register this turn before settling the next. A preemption may start a cutoff meanwhile.
          await Promise.resolve()
          if (playback.stopped || playback.firstPcm !== null || this.host.hasFiller(decision.id)) {
            await playback.cutoff().catch(error => console.error('turn.cutoff', decision.id, String(error)))
          }
        }
        // Telemetry errors cannot undo an acknowledged delivery.
        this.host.emitSpeakDone({
          id: decision.id,
          ok: settlement?.ok ?? false,
          cancelled: settlement?.cancelled ?? (turn.abort.signal.aborted && !output?.text.midTurnBlocked),
          ...(settlement?.captionOnly ? { captionOnly: true } : {}),
          firstAudioMs: playback.firstAccepted === null ? null : playback.firstAccepted - turn.started,
        })
      } finally {
        if (output) turn.abort.signal.removeEventListener('abort', output.cancelModel)
        // An operator clear or revocation during publication can still cancel a pending retry.
        this.host.settled(turn, settlement?.paidOutcome ?? 'failed', Boolean(retryPaid()))
      }
    }
  }
}
