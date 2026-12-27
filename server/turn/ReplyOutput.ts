import { initial } from '../../contracts/index'
import type { ContentSafetyFilter } from '../ContentSafety'
import { SentenceStream } from '../SentenceStream'
import { TurnTextStream } from '../TurnTextStream'
import type { TurnWatchdog } from '../TurnWatchdog'
import { TTSPipeline } from '../TTSPipeline'
import type { ActiveTurn, ReplyContext, ReplyDeps, ReplyHost } from './types'

/** Captions and synthesis share the safety gate, but audio failure alone must not stop captions. */
export class ReplyOutput {
  readonly sentences: SentenceStream
  readonly text: TurnTextStream
  readonly modelAbort = new AbortController()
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
    const fastFirstClause = Boolean(this.deps.tts.segmentText) && this.deps.config.ttsPlaybackMode !== 'sentence'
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
    const { modelAbort } = this
    this.text = new TurnTextStream(emotion, {
      sentences: this.sentences,
      signal: turn.abort.signal,
      modelAbort,
      safety: this.safety,
      blockedReply: this.deps.config.blockedReply,
      emitText: visible => this.host.emit({ type: 'control', ...this.control(), text_chunk: visible }),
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
    turn.abort.signal.addEventListener('abort', this.cancelModel, { once: true })
  }

  readonly cancelModel = () => {
    // A safety cutoff after finish_reason still owes the provider's error/usage tail.
    if (!this.text.midTurnBlocked || !this.turn.tailAbort) this.modelAbort.abort()
    this.sentences.cancel()
  }

  dispose(): void {
    this.turn.abort.signal.removeEventListener('abort', this.cancelModel)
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
    this.host.emit({ type: 'control', ...this.control() })

    // Local previews and demos keep their own playback path without the live word list.
    this.deps.tts.voice = this.context.settings.voice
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

    let failed = false
    const failAudio = (error: unknown) => {
      if (failed) return
      traces.note(decision.id, 'audio_error')
      recap.alert('audioError', session)
      failed = true
      console.error('audio.pipeline', String(error))
      if (playback.firstPcm !== null || this.host.hasFiller(decision.id)) void turn.playback.cutoff()
      sentences.cancel()
    }
    pipeline.failure.addEventListener('abort', () => failAudio(pipeline.failure.reason), { once: true })
    const audio = playback.pump(pipeline, sentences, this.host.pendingCutoff, at => {
      if (watchdog.firstToken !== null) this.deps.metrics.sample('firstTokenToPcm', at - watchdog.firstToken)
    }).then(submitted => {
      if (!submitted) failAudio(new Error('device lost during audio submission'))
    }).catch(failAudio)

    let finishing: Promise<boolean> | undefined
    const drain = async (complete: boolean) => {
      try {
        this.endThinking()
        if (!turn.abort.signal.aborted) {
          await text.finish(complete)
          // No caption after the final safety check means no fallback was queued for synthesis.
          turn.filteredWithoutReply = text.blocked && !text.caption
        }
        if (playback.stopped || failed) sentences.cancel()
        else await sentences.end()
      } catch (error) {
        // A prior device failure already triggered cutoff, but a separate drain error is still actionable.
        if (failed && error !== pipeline.failure.reason) console.error('audio.drain', String(error))
        pipeline.fail(error)
        throw error
      }
      await audio
      const finished = await playback.finish(pipeline)
      if (!playback.ended && !playback.stopped && playback.firstPcm !== null &&
          !pipeline.playbackSignal.aborted && !failed) recap.alert('audioError', session)
      return finished
    }

    // A single SSE chunk can contain both finish_reason and [DONE], skipping tail().
    const finish = (complete: boolean) => finishing ??= drain(complete).catch(error => {
      failAudio(error)
      return false
    })
    return {
      pipeline,
      get failed() { return failed },
      tail: (reason: string) => { void finish(reason === 'stop') },
      finish,
    }
  }
}
