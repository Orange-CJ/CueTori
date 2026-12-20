import type { OperatorStatus, ReplyItem } from './diagnostics'

// Closed vocabulary. Never send log strings, platform IDs, prompts or media to this API.
export const traceCodes = [
  'received', 'duplicate', 'recent_viewer', 'compressed', 'merged', 'gift_merge', 'peer', 'selected',
  'filter_start', 'filter_pass', 'filter_overflow', 'filter_error', 'filtered',
  'queued', 'paused', 'resumed', 'pin', 'unpin', 'reply', 'skip', 'clear', 'dequeued',
  'pending_replaced', 'pending_lower_priority', 'pending_expired', 'llm_auth',
  'preempt', 'priority', 'operator', 'invalidated', 'cooldown', 'retry', 'started',
  'references', 'references_done', 'astra', 'http', 'fallback', 'no_key',
  'request', 'request_flushed', 'response_headers', 'first_bytes', 'transport_error',
  'tool_tail', 'tools_start', 'tools_done', 'first_token', 'first_text', 'content_finished',
  'turn_deadline', 'request_not_sent', 'stream_idle', 'timeout_token', 'timeout_text',
  'llm_error', 'incomplete', 'blocked', 'clamped',
  'synthesis', 'raw_pcm', 'synthesis_failed', 'submit', 'accepted', 'playout', 'audio_error',
  'cutoff', 'cutoff_done', 'ended', 'end_failed',
  'committed', 'skipped', 'saved', 'save_failed',
  'replied', 'failed', 'expired', 'cancelled', 'revoked', 'overflow', 'interrupted',
] as const
export type TraceCode = typeof traceCodes[number]
export const traceStepLimit = 128
export const traceListLimit = 50
export const traceFilters = ['recent', 'paid', 'issues'] as const
export type TraceFilter = typeof traceFilters[number]
export interface TraceState {
  route?: 'astra' | 'http' | 'fallback'
  pending: number
  llm: OperatorStatus['llm']
  ttsReady: boolean
  deviceReady: boolean
  bufferedMs: number | null
  underruns: number
}
export const memoryDetails = [
  'spoken', 'partial', 'caption_only', 'unconfirmed', 'retry', 'revoked', 'blocked', 'no_caption',
] as const
export interface TraceStep {
  memory?: typeof memoryDetails[number]
  seq: number
  ms: number
  code: TraceCode
  turnId?: string
  attempt?: number
  round?: number
  requestAttempt?: number
  segmentIndex?: number
  status?: number
  delayMs?: number
  relatedTraceId?: string
  state?: TraceState
}
export interface TraceSummary {
  traceId: string
  kind: ReplyItem['kind']
  startedAt: number
  attempts: number
  issue: boolean
  outcome: TraceCode | null
  last: TraceCode
}
export interface EventTrace extends TraceSummary {
  sessionId: string
  omitted: number
  steps: TraceStep[]
}
export const traceIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
