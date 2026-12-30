import { astraModelPattern } from '../../contracts/index'
import type { ClientFrame, Settings, StageCalibration, StageSync, ViewportState } from '../../contracts/index'
import { decodeStageModelPath } from '../../contracts/modelAssets.mjs'
import { validSummary } from '../../contracts/summary'
import { isRecognizedViewer } from '../../contracts/chatIdentity'
import { isRecord } from '../types'

const finite = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
const mood = (v: unknown): v is Settings['mood_baseline'] =>
  isRecord(v) && finite(v.valence, -1, 1) && finite(v.arousal, 0, 1)
function parseViewport(v: unknown): ViewportState {
  if (!isRecord(v) || !finite(v.panX, -2000, 2000) || !finite(v.panY, -2000, 2000) || !finite(v.zoom, 0.1, 5))
    throw new Error('invalid viewport')
  return { panX: v.panX, panY: v.panY, zoom: v.zoom }
}
function parseModelUrl(v: unknown): string {
  if (typeof v !== 'string' || (v !== '' && decodeStageModelPath(v) === null)) throw new Error('invalid modelUrl')
  return v
}
function parseSpring(v: unknown): { k: number; d: number; m: number } {
  if (!isRecord(v) || !finite(v.k, 1, 2000) || !finite(v.d, 0.1, 500) || !finite(v.m, 0.1, 100))
    throw new Error('invalid spring')
  return { k: v.k, d: v.d, m: v.m }
}
function parseCalibration(v: unknown): StageCalibration {
  if (!isRecord(v) || v.schemaVersion !== 1 || typeof v.modelId !== 'string' || v.modelId.length > 512)
    throw new Error('invalid calibration')
  if (
    !finite(v.noiseFloor, 0, 1) ||
    !finite(v.attackSec, 0.001, 1) ||
    !finite(v.releaseSec, 0.001, 2) ||
    !finite(v.breathPeriodSec, 0.5, 30)
  )
    throw new Error('invalid calibration audio/breath')
  if (
    !finite(v.vorGain, 0, 1) ||
    !finite(v.vorMax, 0, 2) ||
    !finite(v.beatSlope, 0, 100) ||
    !finite(v.beatImpulse, 0, 100) ||
    !finite(v.beatRearmSec, 0.01, 10) ||
    !finite(v.emotionWeight, 0, 2)
  )
    throw new Error('invalid calibration physics')
  const idleEnergy = v.idleEnergy === undefined ? 1 : v.idleEnergy
  if (!finite(idleEnergy, 0, 1.5)) throw new Error('invalid calibration idleEnergy')
  if (!isRecord(v.gaze)) throw new Error('invalid calibration gaze')
  const gaze = {} as StageCalibration['gaze']
  for (const key of ['camera', 'danmaku_box', 'secondary_monitor', 'idle'] as const) {
    const pair = v.gaze[key]
    if (!Array.isArray(pair) || pair.length !== 2 || !finite(pair[0], -1, 1) || !finite(pair[1], -1, 1))
      throw new Error(`invalid gaze.${key}`)
    gaze[key] = [pair[0], pair[1]]
  }
  return {
    schemaVersion: 1,
    modelId: v.modelId,
    head: parseSpring(v.head),
    lid: parseSpring(v.lid),
    noiseFloor: v.noiseFloor,
    attackSec: v.attackSec,
    releaseSec: v.releaseSec,
    breathPeriodSec: v.breathPeriodSec,
    vorGain: v.vorGain,
    vorMax: v.vorMax,
    beatSlope: v.beatSlope,
    beatImpulse: v.beatImpulse,
    beatRearmSec: v.beatRearmSec,
    emotionWeight: v.emotionWeight,
    idleEnergy,
    gaze,
  }
}
/** Restore per-model fields without turning a default selection into a pinned model. */
export function decodeStageState(disk: unknown, defaultModelUrl: string): StageSync {
  if (!isRecord(disk)) throw new Error('invalid stage state')
  const frame = decodeControl({ ...disk, type: 'STAGE_SYNC', requestId: 'disk' })
  if (frame.type !== 'STAGE_SYNC') throw new Error('invalid stage state')
  const { type, requestId, viewportModelId, ...state } = frame
  const target = state.modelUrl || defaultModelUrl || 'default'
  const owner = viewportModelId ?? (state.modelUrl || state.calibration?.modelId || 'default')
  if (owner !== target) delete state.viewport
  if (state.calibration && state.calibration.modelId !== target) delete state.calibration
  return state
}

/** 唯一网页控制边界。只把白名单字段投射为内部 ClientFrame。 */
export function decodeControl(raw: unknown): ClientFrame {
  if (!isRecord(raw) || typeof raw.type !== 'string') throw new Error('invalid control')
  if (raw.type === 'PONG' && Number.isSafeInteger(raw.seq)) return { type: 'PONG', seq: Number(raw.seq) }
  if (typeof raw.requestId !== 'string' || raw.requestId.length === 0 || raw.requestId.length > 80)
    throw new Error('invalid requestId')
  if (raw.type === 'BARGE_IN') {
    if (raw.scope === undefined) return { type: raw.type, requestId: raw.requestId }
    if (raw.scope === 'current' || raw.scope === 'all')
      return { type: raw.type, requestId: raw.requestId, scope: raw.scope }
    throw new Error('invalid interrupt scope')
  }
  if (raw.type === 'QUEUE_CONTROL') {
    const { op, id } = raw
    if (op === 'pause' || op === 'resume') return { type: raw.type, requestId: raw.requestId, op }
    if ((op === 'pin' || op === 'unpin' || op === 'skip' || op === 'reply') &&
        typeof id === 'string' && id.length > 0 && id.length <= 80)
      return { type: raw.type, requestId: raw.requestId, op, id }
    throw new Error('invalid queue command')
  }
  if (raw.type === 'MEMORY_READ') return { type: raw.type, requestId: raw.requestId }
  if (raw.type === 'MEMORY_OP' && typeof raw.op === 'string') {
    const req = raw.requestId
    if (raw.op === 'set_summary' &&
        validSummary(raw.baseSummary) && validSummary(raw.summary))
      return { type: 'MEMORY_OP', requestId: req, op: 'set_summary', baseSummary: raw.baseSummary, summary: raw.summary }
    if (
      raw.op === 'clear_summary' ||
      raw.op === 'flush_summary' ||
      raw.op === 'clear_history' ||
      raw.op === 'clear_profiles' ||
      raw.op === 'reset_all'
    )
      return { type: 'MEMORY_OP', requestId: req, op: raw.op }
    if (raw.op === 'delete_pair' && typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= 128)
      return { type: 'MEMORY_OP', requestId: req, op: 'delete_pair', id: raw.id }
    if (typeof raw.uid !== 'string' || !isRecognizedViewer(raw.uid)) throw new Error('invalid memory op')
    if (raw.op === 'add_trait' && typeof raw.text === 'string') {
      const trimmed = raw.text.trim()
      if (trimmed.length > 0 && Array.from(trimmed).length <= 24)
        return { type: 'MEMORY_OP', requestId: req, op: 'add_trait', uid: raw.uid, text: trimmed }
    }
    if (
      raw.op === 'delete_trait' &&
      typeof raw.text === 'string' &&
      raw.text.length > 0 &&
      Array.from(raw.text).length <= 24 &&
      (raw.eventId === null || (typeof raw.eventId === 'string' && raw.eventId.length > 0 && Array.from(raw.eventId).length <= 200))
    )
      return { type: 'MEMORY_OP', requestId: req, op: 'delete_trait', uid: raw.uid, text: raw.text, eventId: raw.eventId }
    if (raw.op === 'delete_profile')
      return { type: 'MEMORY_OP', requestId: req, op: 'delete_profile', uid: raw.uid }
    throw new Error('invalid memory op')
  }
  if (raw.type === 'DANMAKU_SOURCE_SET' && (raw.source === 'web' || raw.source === 'blivechat'))
    return { type: raw.type, requestId: raw.requestId, source: raw.source }
  if (raw.type === 'BLIVECHAT_HOST_SET' && (raw.action === 'start' || raw.action === 'stop'))
    return { type: raw.type, requestId: raw.requestId, action: raw.action }
  if (raw.type === 'ASTRA_SET' && typeof raw.revision === 'number' && Number.isSafeInteger(raw.revision) && raw.revision >= 0) {
    const base = { type: raw.type, requestId: raw.requestId, revision: raw.revision } as const
    if (raw.action === 'reload' || raw.action === 'login') return { ...base, action: raw.action }
    if (raw.action === 'save' && typeof raw.enabled === 'boolean' && typeof raw.model === 'string' &&
        (astraModelPattern.test(raw.model) || (!raw.enabled && raw.model === '')))
      return { ...base, action: raw.action, enabled: raw.enabled, model: raw.model }
    throw new Error('请填写有效的 Astra 模型 ID')
  }
  if (raw.type === 'STAGE_SYNC') {
    const sync: { type: 'STAGE_SYNC'; requestId: string; viewportModelId?: string } & StageSync = {
      type: 'STAGE_SYNC',
      requestId: raw.requestId,
    }
    if (raw.viewport !== undefined) sync.viewport = parseViewport(raw.viewport)
    if (raw.viewportModelId !== undefined) {
      if (typeof raw.viewportModelId !== 'string' || raw.viewportModelId.length === 0 || raw.viewportModelId.length > 512)
        throw new Error('invalid viewportModelId')
      sync.viewportModelId = raw.viewportModelId
    }
    if (raw.calibration !== undefined) sync.calibration = parseCalibration(raw.calibration)
    if (raw.modelUrl !== undefined) sync.modelUrl = parseModelUrl(raw.modelUrl)
    if (sync.viewport === undefined && sync.calibration === undefined && sync.modelUrl === undefined)
      throw new Error('empty stage sync')
    return sync
  }
  if (raw.type === 'PREVIEW' && typeof raw.voice === 'string' && /^[\p{L}\p{N}_-]{1,64}$/u.test(raw.voice))
    return { type: raw.type, requestId: raw.requestId, voice: raw.voice }
  if (raw.type === 'MOOD_SET' && raw.op === 'read')
    return { type: raw.type, op: 'read', requestId: raw.requestId }
  if (!Number.isSafeInteger(raw.revision) || Number(raw.revision) < 0) throw new Error('invalid revision')
  if (raw.type === 'MOOD_SET' && raw.op === 'write' && mood(raw.mood_baseline))
    return {
      type: 'MOOD_SET',
      op: 'write',
      requestId: raw.requestId,
      revision: Number(raw.revision),
      mood_baseline: { valence: raw.mood_baseline.valence, arousal: raw.mood_baseline.arousal },
    }
  if (raw.type === 'SETTINGS_SET' && isRecord(raw.patch)) {
    const patch: Partial<Omit<Settings, 'revision' | 'mood_baseline'>> = {}
    for (const [key, value] of Object.entries(raw.patch)) {
      if (key === 'persona' && typeof value === 'string' && Array.from(value).length <= 3000)
        patch.persona = value
      else if (key === 'thinking' && typeof value === 'string' && ['disabled', 'low', 'high', 'max'].includes(value))
        patch.thinking = value as Settings['thinking']
      else if (key === 'longQuestionLow' && typeof value === 'boolean') patch.longQuestionLow = value
      else if (key === 'temperature' && typeof value === 'number' && value >= 0 && value <= 2)
        patch.temperature = value
      else if (key === 'top_p' && typeof value === 'number' && value > 0 && value <= 1) patch.top_p = value
      else if (key === 'voice' && typeof value === 'string' && /^[\p{L}\p{N}_-]{1,64}$/u.test(value))
        patch.voice = value
      else if (key === 'basicReplyFilter' && typeof value === 'boolean') patch.basicReplyFilter = value
      else if (key === 'idleTalkEnabled' && typeof value === 'boolean') patch.idleTalkEnabled = value
      else if (key === 'idleTalkIntervalSec' && finite(value, 30, 600))
        patch.idleTalkIntervalSec = Math.round(value)
      else if ((key === 'streamTopic' || key === 'streamActivity') && typeof value === 'string' &&
               Array.from(value).length <= 100 && !/\p{Cc}/u.test(value)) patch[key] = value.trim()
      else if (key === 'viewerProfilesEnabled' && typeof value === 'boolean')
        patch.viewerProfilesEnabled = value
      else throw new Error(`invalid settings field: ${key}`)
    }
    return { type: 'SETTINGS_SET', requestId: raw.requestId, revision: Number(raw.revision), patch }
  }
  throw new Error('unknown or invalid control')
}
