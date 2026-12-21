import { paidOutcomes, timingStages, type PaidOutcome, type TimingHistory } from './diagnostics'
import { traceIdPattern } from './trace'

export const recapLimits = { sessions: 6, automatic: 200, manual: 100, quietMs: 60_000, markMs: 3000 }
export const counters = [
  'chat', 'gift', 'guard', 'sc', 'selected', 'merged', 'skipped', 'spoken', 'partial', 'captionOnly',
  'idle', 'idleSpoken', 'interrupted', 'recovered', 'timeout', 'astraTimeout', 'fallback', 'shortAudio',
  'underrun', 'audioError', 'deviceExit', 'ttsExit', 'failed', 'omitted',
] as const
export const markKinds = [
  'manual', 'gift', 'guard', 'sc', 'quiet', 'slow', 'interrupted', 'recovered', 'timeout', 'astraTimeout',
  'fallback', 'shortAudio', 'underrun', 'audioError', 'deviceExit', 'ttsExit', 'failed', 'partial',
] as const
export interface RecapMark {
  ms: number
  kind: typeof markKinds[number]
  // Quiet interval length or estimated first-sound latency, never a platform identifier.
  duration?: number
  queue?: number
}
export interface Recap {
  id: string
  startedAt: number
  elapsed: number
  origin: 'manual' | 'input' | 'idle'
  replay: boolean
  status: 'active' | 'ended' | 'exit' | 'checkpoint'
  counts: Record<typeof counters[number], number>
  paid: Record<PaidOutcome, number>
  timing: TimingHistory['percentiles']
  timeline: RecapMark[]
}
export interface RecapPage {
  sessions: Recap[]
  storage: 'ok' | 'invalid' | 'failed'
  automatic: boolean
}
export interface RecapCommand {
  action: 'start' | 'mark' | 'end'
  id: string | null
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const natural = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const fields = (v: unknown, names: readonly string[], check: (x: unknown) => boolean) =>
  record(v) && Object.keys(v).length === names.length && names.every(k => check(v[k]))

export function isRecapCommand(v: unknown): v is RecapCommand {
  return record(v) && Object.keys(v).length === 2 &&
    (v.action === 'start' || v.action === 'mark' || v.action === 'end') &&
    (v.id === null || (typeof v.id === 'string' && traceIdPattern.test(v.id)))
}

// Apply the same closed schema to local archives and the operator response, including nested fields.
function isRecap(v: unknown): v is Recap {
  if (!record(v) || Object.keys(v).length !== 10 || typeof v.id !== 'string' || !traceIdPattern.test(v.id) ||
      !natural(v.startedAt) || v.startedAt > 8.64e15 || !natural(v.elapsed) || typeof v.replay !== 'boolean' ||
      !['manual', 'input', 'idle'].some(k => v.origin === k) ||
      !['active', 'ended', 'exit', 'checkpoint'].some(k => v.status === k) ||
      !fields(v.counts, counters, natural) || !fields(v.paid, paidOutcomes, natural) ||
      !fields(v.timing, timingStages, t => record(t) && Object.keys(t).length === 3 && natural(t.n) &&
        (t.n === 0 ? t.p50 === null && t.p95 === null : natural(t.p50) && natural(t.p95) && t.p50 <= t.p95)) ||
      !Array.isArray(v.timeline) || v.timeline.length > recapLimits.automatic + recapLimits.manual) return false
  const elapsed = v.elapsed
  let manual = 0
  return v.timeline.every(m => {
    if (!record(m) || !natural(m.ms) || m.ms > elapsed || !markKinds.some(k => m.kind === k)) return false
    if ((m.kind === 'quiet' || m.kind === 'slow') !== natural(m.duration)) return false
    if (m.queue !== undefined && m.kind !== 'slow') return false
    if (m.kind === 'manual') manual++
    return Object.keys(m).every(k => k === 'ms' || k === 'kind' || ((k === 'duration' || k === 'queue') && natural(m[k])))
  }) && manual <= recapLimits.manual && v.timeline.length - manual <= recapLimits.automatic
}

export function isRecapList(v: unknown): v is Recap[] {
  return Array.isArray(v) && v.length <= recapLimits.sessions &&
    v.every((r, i) => isRecap(r) && (!i || r.status !== 'active')) && new Set(v.map(r => r.id)).size === v.length
}

export function isRecapPage(v: unknown): v is RecapPage {
  return record(v) && Object.keys(v).length === 3 && typeof v.automatic === 'boolean' &&
    (v.storage === 'ok' || v.storage === 'invalid' || v.storage === 'failed') && isRecapList(v.sessions)
}
