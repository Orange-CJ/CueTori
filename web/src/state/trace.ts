import { llmStates } from '../../../contracts/diagnostics'
import {
  memoryDetails, traceCodes, traceIdPattern, traceListLimit, traceStepLimit,
  type EventTrace, type TraceStep, type TraceSummary,
} from '../../../contracts/trace'

export type TracePage = { traces: TraceSummary[] } | { trace: EventTrace | null }
const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const uuid = (v: unknown) => typeof v === 'string' && traceIdPattern.test(v)
const code = (v: unknown) => traceCodes.some(c => c === v)
const only = (v: object, keys: string[]) => Object.keys(v).every(k => keys.includes(k))
const summaryKeys = ['traceId', 'kind', 'startedAt', 'attempts', 'issue', 'outcome', 'last']
const fields = ['attempt', 'round', 'requestAttempt', 'segmentIndex', 'status', 'delayMs']
const stepKeys = ['memory', 'seq', 'ms', 'code', 'turnId', 'relatedTraceId', 'state', ...fields]

function summary(v: unknown): v is TraceSummary {
  return record(v) && uuid(v.traceId) && ['chat', 'gift', 'guard', 'sc'].some(k => k === v.kind) &&
    count(v.startedAt) && Number.isFinite(new Date(v.startedAt).getTime()) && count(v.attempts) &&
    typeof v.issue === 'boolean' && (v.outcome === null || code(v.outcome)) && code(v.last)
}

function step(v: unknown): v is TraceStep {
  if (!record(v) || !only(v, stepKeys) || !count(v.seq) || !count(v.ms) || !code(v.code) ||
      (v.memory !== undefined && !memoryDetails.some(k => k === v.memory)) ||
      !fields.every(k => v[k] === undefined || count(v[k])) ||
      (v.turnId !== undefined && !uuid(v.turnId)) ||
      (v.relatedTraceId !== undefined && !uuid(v.relatedTraceId))) return false
  const s = v.state
  return s === undefined || (record(s) && only(s, ['route', 'pending', 'llm', 'ttsReady', 'deviceReady', 'bufferedMs', 'underruns']) &&
    (s.route === undefined || s.route === 'astra' || s.route === 'http' || s.route === 'fallback') &&
    count(s.pending) && llmStates.some(k => k === s.llm) && typeof s.ttsReady === 'boolean' &&
    typeof s.deviceReady === 'boolean' && (s.bufferedMs === null || count(s.bufferedMs)) && count(s.underruns))
}

// Reject unexpected fields too. The validated response is also the local export source.
export function isTracePage(v: unknown): v is TracePage {
  if (!record(v)) return false
  if ('traces' in v) return only(v, ['traces']) && Array.isArray(v.traces) && v.traces.length <= traceListLimit &&
    v.traces.every(t => summary(t) && only(t, summaryKeys))
  if (!only(v, ['trace'])) return false
  const t = v.trace
  if (t === null) return true
  if (!record(t) || !summary(t) || !only(t, [...summaryKeys, 'sessionId', 'omitted', 'steps']) ||
      !uuid(t.sessionId) || !count(t.omitted) || !Array.isArray(t.steps)) return false
  const { steps, omitted } = t
  return steps.length > 0 && steps.length <= traceStepLimit && steps.every((s, i) =>
    step(s) && s.seq === (i ? i + 1 + omitted : 1) && (!i || s.ms >= steps[i - 1].ms))
}

export function traceJsonl({ steps, ...summary }: EventTrace): string {
  return [JSON.stringify({ type: 'trace', ...summary }), ...steps.map(step =>
    JSON.stringify({ type: 'step', traceId: summary.traceId, ...step }))].join('\n') + '\n'
}
