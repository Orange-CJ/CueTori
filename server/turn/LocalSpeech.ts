import { initial, type EmotionTag } from '../../contracts/index'
import type { OperatorCommands } from '../OperatorCommands'
import { PlaybackSession } from '../PlaybackSession'
import { TTSPipeline } from '../TTSPipeline'
import type { CoordinatorDeps, PlaybackHost } from './types'

interface LocalPlayback {
  id: string
  run: Promise<void>
  abort: AbortController
  playback: PlaybackSession
  readonly demoText: string | null
  captionSent: boolean
  emotion: EmotionTag
}

interface LocalHost extends PlaybackHost {
  takeFiller(): { previousStop: Promise<boolean> | null; stop?: () => void }
  publishStatus(): void
  settled(): void
}

/** Previews show their caption immediately. Demo captions wait for device playback. */
export class LocalSpeech {
  private current: LocalPlayback | null = null

  constructor(
    private readonly deps: Pick<CoordinatorDeps, 'config' | 'device' | 'tts' | 'observe'>,
    private readonly commands: Pick<OperatorCommands, 'settings'>,
    private readonly host: LocalHost,
  ) {}

  get playback() { return this.current?.playback }
  get busy(): boolean { return this.current !== null }
  get id(): string | null { return this.current?.id ?? null }
  get demoId(): string | null { return this.current?.demoText == null ? null : this.current.id }
  get activeRun(): Promise<void> | null { return this.current?.run ?? null }

  interrupt(reason: 'priority' | 'operator'): void {
    const turn = this.current
    if (!turn || turn.abort.signal.aborted) return
    void turn.playback.cutoff(turn.abort)
    if (turn.playback.isReleased) return
    this.host.emit({ type: 'BARGE_IN', id: turn.id, reason })
  }

  publishDemoCaption(id: string): void {
    const turn = this.current
    if (!turn || turn.id !== id || turn.abort.signal.aborted || turn.demoText === null || turn.captionSent) return
    turn.captionSent = true
    this.host.emit({
      type: 'control',
      id,
      ...this.host.getMood(),
      mood_baseline: this.commands.settings.mood_baseline,
      emotion_tag: turn.emotion,
      gaze_target: 'camera',
      half_life_ms: initial.halfLifeMs,
      text_chunk: turn.demoText,
    })
  }

  private prepare(turn: LocalPlayback, text: string, voice: string): TTSPipeline {
    const { id, emotion } = turn
    const demo = turn.demoText !== null
    this.deps.tts.voice = voice
    this.host.publishStatus()

    this.host.emit({
      type: 'control',
      id,
      ...this.host.getMood(),
      mood_baseline: this.commands.settings.mood_baseline,
      emotion_tag: emotion,
      gaze_target: 'camera',
      half_life_ms: initial.halfLifeMs,
      ...(demo ? {} : { text_chunk: text }),
    })

    const chars = Array.from(text).length
    const bufferSec = demo
      ? Math.min(this.deps.config.cosyBufferSeconds, chars <= 32 ? 3 : chars <= 64 ? 3.5 : 4)
      : undefined
    const pipeline = new TTSPipeline(
      this.deps.tts,
      turn.abort.signal,
      this.host.emit,
      this.deps.config,
      event => this.deps.observe('pipeline', event),
      bufferSec
    )

    pipeline.failure.addEventListener('abort', () => { void turn.playback.cutoff() }, { once: true })
    return pipeline
  }

  async play(id: string, text: string, voice: string, emotion: EmotionTag, demo = false): Promise<boolean> {
    const { previousStop, stop } = this.host.takeFiller()
    let settleLocalRun!: () => void
    const turn: LocalPlayback = {
      id,
      run: new Promise<void>(resolve => { settleLocalRun = resolve }),
      abort: new AbortController(),
      playback: new PlaybackSession(id, this.deps.device, previousStop),
      demoText: demo ? text : null,
      captionSent: false,
      emotion,
    }
    const input = async function* () {
      yield { id, index: 0, text, emotion }
    }
    let pipeline: TTSPipeline | undefined
    let succeeded = false
    this.current = turn
    try {
      stop?.()
      if (turn.abort.signal.aborted) return false
      pipeline = this.prepare(turn, text, voice)
      const submitted = await turn.playback.pump(pipeline, input())
      if (!submitted && turn.playback.firstPcm !== null) void turn.playback.cutoff()
      const ended = await turn.playback.finish(pipeline)
      succeeded = ended && !turn.abort.signal.aborted && !turn.playback.stopped
      return succeeded
    } catch (error) {
      // Setup alone owns no device audio. Don't replace a pending filler cutoff.
      if (pipeline) void turn.playback.cutoff()
      else if (previousStop) await previousStop
      throw error
    } finally {
      try {
        // A stop may have arrived while setup was waiting for the filler.
        if (turn.playback.stopped) await turn.playback.cutoffResult
        turn.playback.release()
        this.host.emitSpeakDone({
          id,
          ok: succeeded,
          cancelled: turn.abort.signal.aborted,
          firstAudioMs: null,
        })
      } finally {
        this.current = null
        settleLocalRun()
        this.host.settled()
      }
    }
  }
}
