import { initial } from '../../contracts/index'
import type { ContentSafetyFilter } from '../ContentSafety'
import { SentenceStream } from '../SentenceStream'
import { TurnTextStream } from '../TurnTextStream'
import type { TurnWatchdog } from '../TurnWatchdog'
import { TTSPipeline } from '../TTSPipeline'
import { errorMessage, notify, notifyTrace } from '../types'
import type { ActiveTurn, ReplyContext, ReplyDeps, ReplyHost } from './types'

/** Captions and synthesis share the safety gate, but audio failure alone must not stop captions. */
export class ReplyOutput {
  readonly sentences: SentenceStream
  readonly text: TurnTextStream
  private thinkingEnded = false

  constructor(
    private readonly turn: ActiveTurn,
    private readonly context: ReplyContext,
    private readonly deps: ReplyDeps,
    private readonly host: ReplyHost,
    private readonly safety: ContentSafetyFilter,
  ) {
    const { decision } = turn
    const emotion = decision.priority >= 3 ? 'happy' : 'neutral'
    const fastFirstClause = Boolean(this.deps.tts.segments) && this.deps.config.ttsPlaybackMode !== 'sentence'
    const shortOpening = fastFirstClause ? this.deps.replyProvider?.firstClauseChars : undefined
    this.sentences = new SentenceStream(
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
    const { modelAbort } = turn
    this.text = new TurnTextStream(emotion, {
      sentences: this.sentences,
      signal: turn.abort.signal,
      modelSignal: modelAbort.signal,
      onBufferOverflow: () => modelAbort.abort(),
      safety: this.safety,
      blockedReply: this.deps.config.blockedReply,
      emitText: visible => this.host.emit({ type: 'control', ...this.control(), text_chunk: visible }),
      onBlocked: () => {
        notifyTrace(this.deps.metrics.traces, decision.id, 'blocked')
        notify('safety.blocked', () => this.deps.metrics.count('safety.blocked'))
        this.deps.observe('safety', { type: 'blocked', id: decision.id })
      },
      onCutoff: () => {
        void turn.playback.cutoff(turn.abort)
        // Clear captions and reconnect snapshots before waiting for the provider tail.
        this.host.emit({ type: 'BARGE_IN', id: decision.id, reason: 'safety' })
      },
    })
    turn.abort.signal.addEventListener('abort', this.cancelSentences, { once: true })
  }

  private readonly cancelSentences = () => this.sentences.cancel()

  cancelModel(): void {
    this.turn.modelAbort.abort()
    this.sentences.cancel()
  }

  dispose(): void {
    this.turn.abort.signal.removeEventListener('abort', this.cancelSentences)
  }

  private control() {
    const { decision } = this.turn
    const { text } = this
    return {
      id: decision.id,
      ...this.host.getMood(),
      emotion_tag: text.emotion,
      mood_baseline: this.context.settings.mood_baseline,
      // Keep reading through reasoning, emotion tags and held text. Face the
      // audience as soon as the first visible reply reaches the stage.
      gaze_target: decision.kind === 'idle' || /\S/u.test(text.caption) ? ('camera' as const) : ('danmaku_box' as const),
      half_life_ms: initial.halfLifeMs,
    }
  }

  reasoning(delta: string): void {
    this.host.emit({ type: 'control', ...this.control(), reasoning_chunk: delta }, 'operator')
  }

  endThinking(): void {
    if (this.thinkingEnded) return
    this.thinkingEnded = true
    this.host.emit({ type: 'THINKING_END', id: this.turn.decision.id })
  }

  start(watchdog: TurnWatchdog) {
    const { turn, text, sentences } = this
    const { decision, playback } = turn
    const { session } = this.context
    const { traces, recap } = this.deps.metrics
    this.host.getMood(decision.priority)
    this.host.emit({ type: 'STATE_THINKING', id: decision.id })
    if (!turn.abort.signal.aborted) this.host.emit({ type: 'control', ...this.control() })

    // Local previews and demos keep their own playback path without the live word list.
    const pipeline = new TTSPipeline(
      this.deps.tts,
      turn.abort.signal,
      this.host.emit,
      this.deps.config,
      event => this.deps.observe('pipeline', event),
      {
        voice: this.context.settings.voice,
        safety: this.safety.active ? { filter: this.safety, onBlock: text.block } : undefined,
        traces,
      },
    )

    let failure: { cause: unknown } | undefined
    const failAudio = (error: unknown) => {
      if (failure) return
      failure = { cause: error }
      if (playback.firstPcm !== null || this.host.hasFiller(decision.id)) void playback.cutoff()
      sentences.cancel()
      console.error('audio.pipeline', errorMessage(error))
      notifyTrace(traces, decision.id, 'audio_error')
      notify('turn.audioError', () => recap.alert('audioError', session))
    }
    pipeline.failure.addEventListener('abort', () => failAudio(pipeline.failure.reason), { once: true })
    const audio = playback.pump(pipeline, sentences, at => {
      const { firstToken } = watchdog
      if (firstToken !== null) notify('turn.firstTokenToPcm', () => this.deps.metrics.sample('firstTokenToPcm', at - firstToken))
    }).then(submitted => {
      if (!submitted) failAudio(new Error('device lost during audio submission'))
      // The filter may stop synthesis while the model is still producing captions.
      // Release a blocked sentence writer without cancelling the caption stream.
      else if (pipeline.hasSentenceFailure) sentences.cancel()
    }).catch(failAudio)

    let finishing: Promise<boolean> | undefined
    const drain = async (complete: boolean) => {
      this.endThinking()
      if (!turn.abort.signal.aborted) {
        await text.finish(complete)
        // No caption after the final safety check means no fallback was queued for synthesis.
        turn.filteredWithoutReply = text.blocked && !text.caption
      }
      if (playback.stopped || failure) sentences.cancel()
      else await sentences.end()
      await audio
      // Only a filler with no subsequent speech still needs an explicit stop.
      if (playback.firstPcm === null && this.host.hasFiller(decision.id)) await playback.cutoff()
      const finished = await playback.finish(pipeline)
      if (!playback.ended && !playback.stopped && playback.firstPcm !== null &&
          !pipeline.playbackSignal.aborted && !failure) notify('turn.audioError', () => recap.alert('audioError', session))
      return finished && !failure
    }

    // Only the first content boundary starts the drain. A provider error or
    // cancellation without a boundary reaches the same operation without a reason.
    const finish = (reason?: string) => finishing ??= drain(reason === 'stop').catch(async error => {
      if (failure && error !== failure.cause) console.error('audio.drain', errorMessage(error))
      failAudio(error)
      // Cancellation requests cleanup. Do not release this turn while synthesis or submit still owns it.
      pipeline.fail(error)
      await audio
      return false
    })
    return { pipeline, finish }
  }
}
