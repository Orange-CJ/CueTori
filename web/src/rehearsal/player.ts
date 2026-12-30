import { cues } from '../../../contracts/rehearsal.mjs'
import { BIRD_MODEL } from '../../../contracts/modelAssets.mjs'
import { initial, type EmotionTag } from '../../../contracts/index'
import { Bus } from '../bus'
import { defaultCalibration } from '../calibration'
import { FrameStore } from '../FrameState'
import { SubtitleStore } from '../state/subtitleStore'
import { bird } from '../png/bird'
import { PngStage } from '../png/PngStage'
import { chirp, envelope, type Clip } from './sound'

type Check = {
  id: 'config' | 'python' | 'worker' | 'vc' | 'cuda' | 'model' | 'voice' | 'device'
  state: 'found' | 'missing' | 'attention'
  detail: string
}
declare global {
  interface Window {
    rehearsal?: {
      check(): Promise<Check[]>
      voice(): Promise<Uint8Array[] | null>
      studio?: () => Promise<void>
      playground?: () => Promise<void>
      setup?: import('./VoiceSetup').SetupRequest
      makerOnly?: boolean
      onProgress?: (callback: (percent: number) => void) => () => void
    }
  }
}

export type Sound = 'voice' | 'chirp' | 'silent'
type State = {
  index: number
  phase: 'ready' | 'preparing' | 'reading' | 'reply' | 'between' | 'stopped' | 'finished'
  sound: Sound
  emotion: EmotionTag
  notice: '' | 'noVoice' | 'noAudio' | 'playbackFailed'
  all: boolean
}

/** A private stage bus. No live client, config, operator token, microphone or memory store. */
export class Rehearsal {
  private readonly bus = new Bus()
  private readonly calibration = defaultCalibration(BIRD_MODEL)
  private readonly frames = new FrameStore(this.bus, this.calibration, 'rehearsal')
  readonly subtitles = new SubtitleStore(this.bus)
  private context?: AudioContext
  private narration?: Promise<Clip[]>
  private source?: AudioBufferSourceNode
  private run = 0
  private id = ''
  private timer?: number
  private readonly listeners = new Set<() => void>()
  private state: State = {
    index: -1, phase: 'ready', sound: 'silent',
    emotion: 'neutral', notice: '', all: false,
  }
  constructor() {
    this.calibration.gaze.danmaku_box = [0.9, 0.1]
    this.bus.on('expression_changed', ({ tag }) => this.update({ emotion: tag }))
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }
  snapshot = () => this.state
  private update(patch: Partial<State>) {
    this.state = { ...this.state, ...patch }
    for (const fn of this.listeners) fn()
  }
  mount(element: HTMLElement) {
    const stage = new PngStage(element, this.bus, this.frames, this.calibration, bird, BIRD_MODEL, false, true, () => {}, false)
    return () => stage.destroy()
  }

  setSound(sound: Sound) {
    if (this.state.sound === sound) return
    if (this.id) this.stop()
    this.update({ sound, notice: '' })
  }
  stop = () => {
    this.run++
    window.clearTimeout(this.timer)
    if (this.source) {
      this.source.stop()
      this.source.disconnect()
      this.source = undefined
    }
    if (this.id) this.bus.emit('BARGE_IN', { id: this.id, reason: 'operator' })
    this.id = ''
    this.subtitles.clear()
    this.update({ phase: 'stopped', all: false })
  }

  play(index: number, all = false) {
    this.stop()
    const run = this.run
    this.id = 'rehearsal-' + run
    this.update({ index, all, phase: 'preparing', notice: '' })
    void this.prepare(run, index)
  }

  private async prepare(run: number, index: number) {
    const cue = cues[index]
    let clip: Clip | undefined
    if (this.state.sound !== 'silent') {
      try {
        const context = this.context ??= new AudioContext({ latencyHint: 'interactive' })
        if (context.state !== 'running') {
          let timer: number | undefined
          try {
            await Promise.race([context.resume(), new Promise((_, reject) => {
              timer = window.setTimeout(() => reject(new Error('Audio unavailable')), 2000)
            })])
          } finally {
            window.clearTimeout(timer)
          }
        }
        if (run !== this.run) return
        if (this.state.sound === 'voice' && window.rehearsal) {
          try {
            this.narration ??= window.rehearsal.voice().then(files => {
              if (!files || files.length !== cues.length) throw new Error('No local voice')
              return Promise.all(files.map(async file => {
                const data = await context.decodeAudioData(new Uint8Array(file).buffer)
                return { pcm: data.getChannelData(0), sampleRate: data.sampleRate }
              }))
            })
            clip = (await this.narration)[index]
          } catch {
            this.narration = undefined
            if (run !== this.run) return
            this.update({ sound: 'silent', notice: 'noVoice' })
          }
        }
      } catch {
        if (run !== this.run) return
        this.update({ sound: 'silent', notice: 'noAudio' })
      }
    }
    if (run !== this.run) return
    const id = this.id
    this.bus.emit('control', {
      id, valence: 0, arousal: 0.4, mood_baseline: { valence: 0, arousal: 0.2 },
      text_chunk: cue.reply, emotion_tag: cue.emotion, gaze_target: 'danmaku_box', half_life_ms: initial.halfLifeMs,
    })
    this.bus.emit('STATE_THINKING', { id })
    this.update({ phase: 'reading' })
    this.timer = window.setTimeout(() => {
      if (run !== this.run) return
      this.reply(index, clip ?? chirp(cue.reply, cue.emotion))
    }, 850)
  }

  private reply(index: number, clip: Clip) {
    const { id, context } = this
    const cue = cues[index]
    const frames = envelope(clip)
    let lead = 75
    if (context && this.state.sound !== 'silent') {
      try {
        const buffer = context.createBuffer(1, clip.pcm.length, clip.sampleRate)
        buffer.getChannelData(0).set(clip.pcm)
        const source = context.createBufferSource()
        source.buffer = buffer
        const gain = context.createGain()
        gain.gain.value = this.state.sound === 'voice' ? 0.7 : 0.45
        source.connect(gain).connect(context.destination)
        source.start(context.currentTime + lead / 1000)
        this.source = source
        lead += ((context.baseLatency || 0) + (context.outputLatency || 0)) * 1000
      } catch {
        this.update({ sound: 'silent', notice: 'playbackFailed' })
      }
    }
    // Bridge Web Audio's scheduled start to the same performance clock used by BypassClient.
    const at = performance.now() + lead
    const ts = Date.now() + lead - initial.envelopeBufferMs
    this.bus.emit('gaze', { target: 'camera' })
    this.bus.emit('THINKING_END', { id })
    this.bus.emit('playback_start', { id, at, ts, latencyMs: 0, emotion: cue.emotion })
    this.bus.emit('envelope', { id, ts, frames, hopMs: 20, latencyMs: 0 })
    const duration = clip.pcm.length / clip.sampleRate * 1000
    this.bus.emit('speech_end', { id, at: at + duration, ts: ts + duration })
    this.timer = window.setTimeout(() => {
      this.update({ phase: 'reply' })
      this.bus.emit('text', { id, delta: cue.reply })
      this.timer = window.setTimeout(() => {
        this.source?.disconnect()
        this.source = undefined
        this.bus.emit('speak_done', { id, ok: true, cancelled: false, firstAudioMs: null })
        this.update({ phase: 'between' })
        this.timer = window.setTimeout(() => {
          if (this.state.all && index < cues.length - 1) this.play(index + 1, true)
          else {
            this.id = ''
            this.subtitles.clear()
            this.update({ phase: 'finished', all: false })
          }
        }, 850)
      }, duration)
    }, lead)
  }

  dispose() {
    this.stop()
    this.subtitles.dispose()
    void this.context?.close()
  }
}
