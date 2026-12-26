import { emotionTags, initial, type Mood, type EmotionTag, type ServerFrame } from '../../contracts/index'
import { isRecord } from '../../server/types'
import { Bus } from '../../web/src/bus'
import { assignCalibration, defaultCalibration, parseCalibrationData } from '../../web/src/calibration'
import { FrameStore } from '../../web/src/FrameState'
import { Beat } from '../../web/src/layers/Beat'
import { Emotion } from '../../web/src/layers/Emotion'
import { GazeSpring } from '../../web/src/layers/GazeSpring'
import { Mouth } from '../../web/src/layers/Mouth'
import { Physiology } from '../../web/src/layers/Physiology'
import { DEFAULT_MAPPING, type VtsMapping } from './profile.mjs'

const clamp = (v: number, min = 0, max = 1) => Math.max(min, Math.min(max, v))
const unit = (x: unknown): x is number => typeof x === 'number' && x >= 0 && x <= 1
const mood = (x: unknown): x is Mood => isRecord(x) && typeof x.valence === 'number' &&
  Math.abs(x.valence) <= 1 && unit(x.arousal)
const tag = (x: unknown): x is EmotionTag => typeof x === 'string' && emotionTags.some(t => t === x)

export const BRIDGE_INPUT_PARAMETERS = [
  'MouthOpen',
  'MouthSmile',
  'JawOpen',
  'FaceAngleX',
  'FaceAngleY',
  'FaceAngleZ',
  'EyeLeftX',
  'EyeRightX',
  'EyeLeftY',
  'EyeRightY',
  'EyeOpenLeft',
  'EyeOpenRight',
  'Brows',
  'CheekPuff',
] as const

// The last pose can survive a model load. Only reset inputs this driver actually writes.
export function neutralPose(mapping: VtsMapping, available: Set<string>) {
  const eye = clamp(mapping.eyeOpenScale)
  const rest: Partial<Record<typeof BRIDGE_INPUT_PARAMETERS[number], number>> = {
    MouthSmile: 0.5, EyeOpenLeft: eye, EyeOpenRight: eye, Brows: mapping.browCenter,
  }
  return BRIDGE_INPUT_PARAMETERS.filter(id => available.has(id)).map(id => ({ id, value: rest[id] ?? 0 }))
}

// Only local, read-only stage events enter the driver. No text, model files or audio are sent to VTS.
export class Driver {
  private readonly bus = new Bus()
  private readonly cfg = defaultCalibration('')
  private readonly frames = new FrameStore(this.bus, this.cfg)
  private readonly physiology = new Physiology(this.cfg)
  private readonly emotion = new Emotion(this.cfg)
  private readonly gaze = new GazeSpring(this.cfg, this.emotion)
  private readonly mouth = new Mouth(this.cfg, this.emotion, { open: 0, form: 0 })
  private readonly beat = new Beat(this.cfg)
  private lastFrame = performance.now()
  private current = ''
  private seq = 0
  private endsAt = Infinity
  private cornerLift = 0
  private cutoff = false
  private readonly mapping: VtsMapping
  constructor(private readonly bufferMs: number, mapping: VtsMapping = DEFAULT_MAPPING) {
    this.mapping = mapping
  }

  receive(raw: unknown) {
    if (!isRecord(raw) || !Number.isSafeInteger(raw.seq) || raw.seq !== ++this.seq ||
        !Number.isFinite(raw.t_server) || typeof raw.type !== 'string') throw Error('Invalid stage sequence')
    const e = raw as ServerFrame
    const now = performance.now()
    if (e.type === 'stage_sync') {
      const cfg = parseCalibrationData(e.calibration, e.modelUrl)
      if (cfg) assignCalibration(this.cfg, cfg)
      return
    }
    if (e.type === 'baseline') {
      if (mood(e.mood_baseline)) this.bus.emit('baseline', e)
      return
    }
    if (!('id' in e) || typeof e.id !== 'string' || !e.id) return
    // Both live replies and the reconnect snapshot publish thinking before control.
    if (e.type === 'STATE_THINKING') {
      this.bus.emit('STATE_THINKING', e)
      return
    }
    if (e.type === 'THINKING_END') {
      this.bus.emit('THINKING_END', e)
      return
    }
    if (e.type === 'control') {
      if (!tag(e.emotion_tag) || !mood(e) || !mood(e.mood_baseline) ||
          !Object.hasOwn(this.cfg.gaze, e.gaze_target) || !Number.isFinite(e.half_life_ms) ||
          e.half_life_ms <= 0 || (e.text_chunk !== undefined && typeof e.text_chunk !== 'string'))
        throw Error('Invalid stage control')
      if (this.current !== e.id) {
        if (this.current) this.stop()
        this.current = e.id
      }
      this.bus.emit('control', e)
      return
    }
    if (e.id !== this.current) return
    switch (e.type) {
      case 'speech_start': this.bus.emit('speech_start', e); break
      case 'BARGE_IN': this.stop(); break
      case 'speak_done':
        if (e.ok !== true || !Number.isFinite(this.endsAt)) this.stop()
        else this.bus.emit('speak_done', e)
        break
      case 'playback_start':
      case 'speech_end': {
        if (!Number.isFinite(e.ts) || e.ts - e.t_server > 2000) throw Error('Invalid playback clock')
        const at = now + e.ts - e.t_server + this.bufferMs
        if (e.type === 'speech_end') {
          this.endsAt = at
          this.bus.emit('speech_end', { ...e, at })
        } else {
          if (e.emotion !== undefined && !tag(e.emotion)) throw Error('Invalid emotion')
          this.cutoff = false
          this.bus.emit('playback_start', { ...e, at })
        }
        break
      }
      case 'envelope': {
        if (e.filler || this.endsAt !== Infinity) break
        const n = e.frames?.length
        if (!Array.isArray(e.frames) || n > 128 || !e.frames.every(unit) || e.hopMs !== 20 ||
            !Number.isFinite(e.ts) || Math.abs(e.ts - e.t_server) > 2000 ||
            (e.high !== undefined && (!Array.isArray(e.high) || e.high.length !== n || !e.high.every(unit))))
          throw Error('Invalid device envelope')
        // DeviceSink emits uniformly spaced frames. Compensate once for EnvelopePlayer's built-in buffer.
        this.frames.envelope.push(e.frames, e.hopMs, e.ts + this.bufferMs - initial.envelopeBufferMs,
          e.t_server, undefined, e.high)
        break
      }
    }
  }

  private stop(cutoff = true) {
    this.cutoff = cutoff
    this.cornerLift = 0
    this.bus.emit('BARGE_IN', { id: this.current, reason: 'operator' })
    this.frames.envelope.reset()
    this.current = ''
    this.endsAt = Infinity
  }

  private liftCorners(form: number, open: number, dt: number) {
    // Ease in above closed lips and reserve the upper range for stressed syllables.
    const voice = clamp((open - 0.06) / 0.28)
    const peak = clamp((open - 0.46) / 0.30)
    const target = Math.min(1, 0.48 + 0.5 * form + 0.48 * peak * peak * (3 - 2 * peak))
    const lift = voice * Math.max(0, target - form)
    const tau = lift > this.cornerLift ? 0.032 : 0.065
    this.cornerLift += (lift - this.cornerLift) * -Math.expm1(-dt / tau)
    return clamp(form + this.cornerLift, -1, 1)
  }

  sample() {
    const now = performance.now()
    const dt = clamp((now - this.lastFrame) / 1000, 0, initial.maxDtSec)
    this.lastFrame = now
    if (now >= this.endsAt) this.stop(false)
    const st = this.frames.frame(now, dt, this.physiology.step(dt))
    const idle = this.physiology.update(st)
    const exp = this.emotion.update(st)
    const gaze = this.gaze.update(st)
    const mouth = this.mouth.update(st)
    const beat = this.beat.update(st)
    // Measure silence from the last frame actually played, including device and stage latency.
    const open = this.frames.envelope.isStale(now) ? 0 : clamp(mouth.ParamMouthOpenY ?? 0)
    const rawForm = mouth.ParamMouthForm ?? exp.ParamMouthForm ?? 0
    const form = this.mapping.voicedCornerLift && this.current ? this.liftCorners(rawForm, open, dt) : rawForm
    const sum = (id: string) => (idle[id] ?? 0) + (exp[id] ?? 0) + (gaze[id] ?? 0)
    const m = this.mapping
    const x = m.gazeXScale * clamp(sum('ParamEyeBallX'), -1, 1)
    const y = m.gazeYScale * clamp(sum('ParamEyeBallY'), -1, 1)
    const params: Record<string, number> = {
      MouthOpen: open * m.mouthOpenScale,
      MouthSmile: clamp(0.5 + m.mouthSmileScale * form),
      JawOpen: open * m.jawOpenScale,
      FaceAngleX: sum('ParamAngleX'),
      FaceAngleY: (sum('ParamAngleY') + (beat.ParamAngleY ?? 0)) * 2 / 3,
      FaceAngleZ: sum('ParamAngleZ'),
      EyeLeftX: x,
      EyeRightX: x,
      EyeLeftY: y,
      EyeRightY: y,
      EyeOpenLeft: clamp((1 + sum('ParamEyeLOpen')) * st.eyeGate * m.eyeOpenScale),
      EyeOpenRight: clamp((1 + sum('ParamEyeROpen')) * st.eyeGate * m.eyeOpenScale),
      Brows: clamp(m.browCenter + sum('ParamBrowLY') * m.browScale),
      CheekPuff: st.emotion.tag === 'pout' ? m.cheekPuff : 0,
    }
    return { turn: this.current, emotion: st.emotion.tag, cutoff: this.cutoff, params }
  }
}
