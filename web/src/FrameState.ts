import type { Control, EmotionTag, GazeTarget, Mood, ServerPayloads, VisemeId } from '../../contracts/index'
import { initial } from '../../contracts/index'
import type { Bus } from './bus'
import type { Calibration } from './calibration'
import { EnvelopePlayer } from './EnvelopePlayer'
export interface FrameState {
  readonly dt: number
  readonly time: number
  readonly audio: Readonly<{ rms: number; viseme: VisemeId | undefined; low: number; high: number }>
  readonly emotion: Readonly<Mood & { tag: EmotionTag }>
  readonly baseline: Readonly<Mood>
  readonly gaze_target: GazeTarget
  readonly speech: boolean
  readonly thinking: boolean
  readonly eyeGate: number
}
export class FrameStore {
  readonly envelope: EnvelopePlayer
  private control: Control = {
    id: '',
    valence: 0,
    arousal: 0.2,
    mood_baseline: { valence: 0, arousal: 0.2 },
    emotion_tag: 'neutral',
    gaze_target: 'camera',
    half_life_ms: initial.halfLifeMs,
  }
  private at = performance.now()
  private thinkingId: string | null = null
  private envelopeId: ServerPayloads['envelope']['id'] = ''
  private playbackId: string | null = null
  private playbackStarts: { id: string; tag: EmotionTag; at: number }[] = []
  private turnInitialEmotion: { id: string; tag: EmotionTag; lockedByText: boolean } | null = null
  private readonly playbackEnds = new Map<ServerPayloads['speak_done']['id'], number>()
  private expression: EmotionTag = 'neutral'
  private readonly unsubs: (() => void)[] = []
  microphone: { rms: number; low: number; high: number } | null = null
  constructor(private readonly bus: Bus, calibration: Calibration, source: 'live' | 'rehearsal' = 'live') {
    this.envelope = new EnvelopePlayer(calibration)
    const on: Bus['on'] = (type, handler) => {
      const off = bus.on(type, handler)
      this.unsubs.push(off)
      return off
    }
    on('control', control => {
      if (control.id !== this.thinkingId) this.thinkingId = null
      if (this.turnInitialEmotion === null || this.turnInitialEmotion.id !== control.id) {
        this.turnInitialEmotion = {
          id: control.id,
          tag: control.emotion_tag,
          lockedByText: Boolean(control.text_chunk?.trim()),
        }
      } else if (!this.turnInitialEmotion.lockedByText) {
        this.turnInitialEmotion.tag = control.emotion_tag
        if (control.text_chunk?.trim()) this.turnInitialEmotion.lockedByText = true
      }
      this.control = control
      this.at = performance.now()
    })
    on('baseline', event => {
      this.control = { ...this.control, mood_baseline: event.mood_baseline }
    })
    on('gaze', e => {
      this.control = { ...this.control, gaze_target: e.target }
    })
    on('STATE_THINKING', e => {
      this.thinkingId = e.id
    })
    for (const name of ['THINKING_END', 'speech_start'] as const)
      on(name, e => {
        if (e.id === this.thinkingId) this.thinkingId = null
      })
    on('playback_start', e => {
      if (e.id !== this.control.id) return
      this.thinkingId = null
      const fallbackTag =
        this.turnInitialEmotion?.id === e.id ? this.turnInitialEmotion.tag : this.control.emotion_tag
      this.playbackStarts.push({ id: e.id, tag: e.emotion ?? fallbackTag, at: e.at })
    })
    on('envelope', e => {
      const serverAnchor = 't_server' in e && typeof e.t_server === 'number' ? e.t_server : Date.now()
      this.envelopeId = e.id
      this.envelope.push(e.frames, e.hopMs, e.ts, serverAnchor, e.frameTimes, e.high)
    })
    on('visemes', e => {
      const serverAnchor = 't_server' in e && typeof e.t_server === 'number' ? e.t_server : Date.now()
      this.envelopeId = e.id
      this.envelope.pushVisemes(e.frames, serverAnchor)
    })
    on('speech_end', e => {
      this.playbackEnds.set(e.id, e.at)
      if (typeof document !== 'undefined' && document.hidden) this.advancePlayback(performance.now())
    })
    on('BARGE_IN', e => this.endPlayback(e.id))
    on('speak_done', e => {
      if (e.ok) this.finishReading(e.id)
      else this.endPlayback(e.id)
    })
    on('connection', () => this.resetPlayback())
    if (typeof document !== 'undefined') {
      // The server clock keeps ticking when the browser suspends animation frames.
      on('tick', () => {
        if (document.hidden) this.advancePlayback(performance.now())
      })
      const visibility = () => {
        this.advancePlayback(performance.now())
        // Offline playback schedules a whole utterance once. Its remaining frames still have valid timestamps.
        if (!document.hidden && source === 'live') {
          this.envelopeId = ''
          this.envelope.reset()
        }
      }
      document.addEventListener('visibilitychange', visibility)
      this.unsubs.push(() => document.removeEventListener('visibilitychange', visibility))
    }
  }
  dispose(): void {
    for (const off of this.unsubs.splice(0)) off()
    this.resetPlayback()
  }
  private resetPlayback(): void {
    this.finishReading()
    this.envelope.reset()
    this.envelopeId = ''
    this.playbackId = null
    this.playbackStarts = []
    this.turnInitialEmotion = null
    this.playbackEnds.clear()
    this.setExpression('neutral')
  }
  get emotionTag(): EmotionTag {
    return this.expression
  }
  private setExpression(tag: EmotionTag): void {
    if (tag === this.expression) return
    this.expression = tag
    this.bus.emit('expression_changed', { tag })
  }
  private finishReading(id?: ServerPayloads['speak_done']['id']): void {
    if (id === undefined || id === this.thinkingId) this.thinkingId = null
    // A cancelled or disconnected turn may never send a visible reply.
    if (id !== undefined && id !== this.control.id) return
    if (this.control.id && this.control.gaze_target === 'danmaku_box')
      this.control = { ...this.control, gaze_target: 'camera' }
  }
  private endPlayback(id: ServerPayloads['speak_done']['id']): void {
    this.playbackEnds.delete(id)
    this.playbackStarts = this.playbackStarts.filter(item => item.id !== id)
    this.finishReading(id)
    if (id === this.envelopeId) {
      this.envelopeId = ''
      this.envelope.reset()
    }
    if (id === this.playbackId) {
      this.playbackId = null
      this.setExpression('neutral')
    }
  }
  advancePlayback(now: number): void {
    while (this.playbackStarts.length > 0 && this.playbackStarts[0]!.at <= now) {
      const start = this.playbackStarts.shift()!
      const endAt = this.playbackEnds.get(start.id)
      if (endAt === undefined || now < endAt) {
        this.playbackId = start.id
        this.setExpression(start.tag)
      }
    }
    for (const [id, at] of this.playbackEnds) {
      if (now >= at) this.endPlayback(id)
    }
  }
  frame(now: number, dt: number, eyeGate: number): FrameState {
    this.advancePlayback(now)
    const baseline = this.control.mood_baseline,
      q = Math.exp((-Math.LN2 * (now - this.at)) / this.control.half_life_ms)
    const audio =
      this.microphone === null ? this.envelope.value(now, dt) : { ...this.microphone, viseme: undefined }
    const speech = this.microphone === null ? this.envelope.active : true
    return {
      dt,
      time: now / 1000,
      audio,
      baseline,
      gaze_target: this.control.gaze_target,
      speech,
      thinking: this.thinkingId !== null && !speech,
      eyeGate,
      emotion: {
        tag: this.emotionTag,
        valence: baseline.valence + (this.control.valence - baseline.valence) * q,
        arousal: baseline.arousal + (this.control.arousal - baseline.arousal) * q,
      },
    }
  }
}
