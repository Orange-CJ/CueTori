import { initial, type EmotionTag } from '../../contracts/index'
import type { OperatorCommands } from '../OperatorCommands'
import { PlaybackSession } from '../PlaybackSession'
import { TTSPipeline } from '../TTSPipeline'
import type { CoordinatorDeps, PlaybackHost } from './types'

interface LocalPlayback {
  id: string
  abort: AbortController
  playback: PlaybackSession
  readonly demoText: string | null
  captionSent: boolean
  emotion: EmotionTag
}

interface LocalHost extends PlaybackHost {
  shuttingDown(): boolean
  stopFiller(): void
  publishStatus(): void
  settled(): void
}

/** Previews show their caption immediately. Demo captions wait for device playback. */
export class LocalSpeech {
  private current: LocalPlayback | null = null
  private running: Promise<void> | null = null

  constructor(
    private readonly deps: Pick<CoordinatorDeps, 'config' | 'device' | 'tts' | 'observe'>,
    private readonly commands: Pick<OperatorCommands, 'settings'>,
    private readonly host: LocalHost,
  ) {}

  get busy(): boolean { return this.current !== null }
  get id(): string | null { return this.current?.id ?? null }
  get demoId(): string | null { return this.current?.demoText == null ? null : this.current.id }
  get activeRun(): Promise<void> | null { return this.running }

  interrupt(reason: 'priority' | 'operator'): void {
    const turn = this.current
    if (!turn || turn.abort.signal.aborted) return
    turn.abort.abort()
    void turn.playback.cutoff()
    this.host.emit({ type: 'BARGE_IN', id: turn.id, reason })
  }

  onPlaybackStart(id: string): void {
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

  async play(id: string, text: string, voice: string, emotion: EmotionTag, demo = false): Promise<boolean> {
    if (this.host.shuttingDown()) return false
    this.host.stopFiller()
    let settleLocalRun!: () => void
    const localRun = new Promise<void>(resolve => {
      settleLocalRun = resolve
    })
    this.running = localRun
    const turn: LocalPlayback = {
      id,
      abort: new AbortController(),
      playback: new PlaybackSession(id, this.deps.device),
      demoText: demo ? text : null,
      captionSent: false,
      emotion,
    }
    this.current = turn
    this.deps.tts.voice = voice
    this.host.publishStatus()

    const sentence = { id, index: 0, text, emotion }
    const input = async function* () {
      yield sentence
    }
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
    let succeeded = false
    try {
      const cutoff = this.host.pendingCutoff()
      if (cutoff !== null) await cutoff
      const submitted = await turn.playback.pump(pipeline, input(), this.host.pendingCutoff)
      if (!submitted) void turn.playback.cutoff()
      const ended = await turn.playback.finish(pipeline)
      if (turn.playback.stopped) await turn.playback.cutoff()
      succeeded = ended && !turn.playback.stopped
      return succeeded
    } catch (error) {
      await turn.playback.cutoff()
      throw error
    } finally {
      this.host.emitSpeakDone({
        id,
        ok: succeeded,
        cancelled: turn.abort.signal.aborted,
        firstAudioMs: null,
      })
      this.current = null
      this.host.settled()
      if (this.running === localRun) this.running = null
      settleLocalRun()
    }
  }
}
