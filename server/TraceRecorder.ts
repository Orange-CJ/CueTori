import { randomUUID } from 'node:crypto'
import { initial, type WorldEvent } from '../contracts/index'
import {
  memoryDetails, traceIdPattern, traceListLimit, traceStepLimit, type EventTrace, type TraceCode,
  type TraceFilter, type TraceState, type TraceStep, type TraceSummary,
} from '../contracts/trace'
import type { RecapTicket, StreamRecap } from './StreamRecap'
import type { TraceFields } from './turn/diagnostics'
import { notify, notifyTrace, readDiagnostic, viewerKind, type RequestProgress } from './types'

const retentionMs = 15 * 60_000
// The open window can hold one ID history of provisional inputs in addition
// to the bounded waiting groups, filter backlog and live turns.
const limits = { active: initial.dedupLimit + 512, activePaid: 1024, paid: 256, issues: 128, other: 512 }
type Pool = keyof typeof limits
interface Entry {
  data: EventTrace
  ticket?: RecapTicket
  selected?: boolean
  start: number
  updated: number
  paid: boolean
  pool: Pool
  aliases: Set<string>
  turnId?: string
  saving?: boolean
  route?: 'astra' | 'http' | 'fallback'
}
const anomalies = new Set<TraceCode>([
  'filter_error', 'filter_overflow', 'llm_auth', 'no_key', 'retry', 'fallback', 'transport_error',
  'turn_deadline', 'request_not_sent', 'timeout_token', 'timeout_text', 'stream_idle', 'llm_error',
  'incomplete', 'synthesis_failed', 'audio_error', 'end_failed', 'save_failed',
  'failed', 'expired', 'overflow', 'interrupted', 'pending_expired',
])

/** Correlation stays outside WorldEvent, prompts, persisted memory and the stage protocol. */
export class TraceRecorder {
  constructor(private readonly recap?: StreamRecap) {}
  private readonly sessionId = randomUUID()
  private readonly events = new WeakMap<WorldEvent, string>()
  private readonly index = new Map<string, Entry>()
  // Separate FIFO budgets keep a burst of ordinary drops from evicting active or paid traces.
  private readonly pools: Record<Pool, Map<string, Entry>> = {
    active: new Map(), activePaid: new Map(), paid: new Map(), issues: new Map(), other: new Map(),
  }
  snapshot?: () => TraceState

  private prune(now: number): void {
    for (const key of Object.keys(limits) as Pool[]) {
      const pool = this.pools[key]
      for (const [id, item] of pool) {
        if (pool.size <= limits[key] && item.updated > now - retentionMs) break
        pool.delete(id)
        this.index.delete(id)
        for (const alias of item.aliases) this.index.delete(alias)
      }
    }
  }

  private retain(entry: Entry, now: number): void {
    const { data } = entry
    this.pools[entry.pool].delete(data.traceId)
    entry.pool = !data.outcome ? (entry.paid ? 'activePaid' : 'active') : entry.paid ? 'paid' : data.issue ? 'issues' : 'other'
    entry.updated = now
    this.pools[entry.pool].set(data.traceId, entry)
    this.prune(now)
  }

  private alias(entry: Entry, id: string): void {
    if (!traceIdPattern.test(id) || this.index.has(id)) return
    if (entry.aliases.size >= traceStepLimit) {
      const oldest = entry.aliases.values().next().value!
      entry.aliases.delete(oldest)
      this.index.delete(oldest)
    }
    this.index.set(id, entry)
    entry.aliases.add(id)
  }

  private get(key: WorldEvent | string): Entry | undefined {
    return this.index.get(typeof key === 'string' ? key : this.events.get(key) ?? '')
  }

  receive(event: WorldEvent, paid: boolean, drop?: 'duplicate' | 'revoked'): void {
    const traceId = randomUUID()
    const start = performance.now()
    const data: EventTrace = {
      traceId, sessionId: this.sessionId, kind: viewerKind(event), startedAt: Date.now(),
      attempts: 0, issue: false, outcome: null, last: 'received', omitted: 0,
      steps: [{ seq: 1, ms: 0, code: 'received' }],
    }
    const entry: Entry = { data, start, updated: start, pool: 'active', paid, aliases: new Set() }
    this.index.set(traceId, entry)
    // Index ownership and expiry must survive a disabled or failing step recorder.
    this.retain(entry, start)
    // A duplicate can even be the same object. Never rebind the original.
    if (!drop) this.events.set(event, traceId)
    entry.ticket = readDiagnostic('recap.receive', () => this.recap?.receive(data.kind, paid, !!drop))
    if (drop) notify('trace.drop', () => this.finish(traceId, drop))
  }

  adopt(aliases: readonly [original: WorldEvent, replacement: WorldEvent][]): void {
    for (const [original, replacement] of aliases) {
      const id = this.events.get(original)
      if (id) this.events.set(replacement, id)
    }
  }

  merge(kept: WorldEvent, incoming: WorldEvent): void {
    if (!this.get(kept)?.data.outcome)
      notifyTrace(this, kept, 'gift_merge', { relatedTraceId: this.events.get(incoming) })
    notify('trace.merge', () => this.finish(incoming, 'merged', kept))
  }

  start(event: WorldEvent, turnId: string): string | undefined {
    const entry = this.get(event)
    if (!entry) return
    this.alias(entry, turnId)
    entry.turnId = traceIdPattern.test(turnId) ? turnId : undefined
    entry.route = undefined
    entry.data.attempts++
    notifyTrace(this, event, 'started')
    return entry.ticket?.session
  }

  note(key: WorldEvent | string, code: TraceCode, fields: TraceFields = {}): void {
    const entry = this.get(key)
    if (!entry) return
    const { data } = entry
    // An earlier callback in the same batch may have already withdrawn this event.
    if (code === 'clear' && data.outcome === 'revoked') return
    const now = performance.now()
    const step: TraceStep = {
      seq: data.omitted + data.steps.length + 1, ms: Math.round(now - entry.start), code,
    }
    if (entry.turnId) step.turnId = entry.turnId
    if (data.attempts) step.attempt = data.attempts
    for (const name of ['round', 'requestAttempt', 'segmentIndex', 'status', 'delayMs'] as const) {
      const n = fields[name]
      if (n !== undefined && Number.isSafeInteger(Math.round(n)) && n >= 0) step[name] = Math.round(n)
    }
    if (fields.memory && memoryDetails.includes(fields.memory)) step.memory = fields.memory
    if (fields.relatedTraceId && traceIdPattern.test(fields.relatedTraceId)) step.relatedTraceId = fields.relatedTraceId
    if (code === 'astra' || code === 'http' || code === 'fallback') entry.route = code
    const anomaly = anomalies.has(code)
    if (anomaly) data.issue = true
    // Replacing the representative can select a previously queued viewer again.
    const selected = code === 'selected' && !entry.selected ? entry.ticket : undefined
    if (selected) entry.selected = true
    if (code === 'committed') entry.saving = true
    if (data.steps.length === traceStepLimit) {
      data.steps.splice(1, 1) // preserve arrival and the newest tail
      data.omitted++
    }
    data.steps.push(step)
    data.last = code
    this.retain(entry, now)
    if (selected) notify('recap.selected', () => this.recap?.selected(selected))
    // A snapshot can re-enter with a withdrawal. Commit this step's sequence first.
    if (anomaly && this.snapshot) {
      const state = readDiagnostic('trace.snapshot', this.snapshot)
      if (state) {
        const { pending, llm, ttsReady, deviceReady, bufferedMs, underruns } = state
        step.state = { pending, llm, ttsReady, deviceReady, bufferedMs, underruns, route: entry.route }
      }
    }
  }

  link(event: WorldEvent, id: string): void {
    const entry = this.get(event)
    if (entry) this.alias(entry, id)
  }

  finish(key: WorldEvent | string, outcome: TraceCode, related?: WorldEvent): void {
    const entry = this.get(key)
    if (!entry) return
    if (entry.data.outcome && outcome !== 'revoked') return
    if (entry.data.outcome === outcome) return
    entry.data.outcome = outcome
    this.retain(entry, performance.now())
    notifyTrace(this, key, outcome, { relatedTraceId: related && this.events.get(related) })
    const { ticket } = entry
    if (ticket && entry.data.outcome === outcome)
      notify('recap.finish', () => this.recap?.finish(ticket, entry.data.kind, outcome))
  }

  preempt(current: WorldEvent, next: WorldEvent): void {
    notifyTrace(this, current, 'priority', { relatedTraceId: this.events.get(next) })
    notifyTrace(this, next, 'preempt', { relatedTraceId: this.events.get(current) })
  }

  // Project the existing request observer onto a fixed schema. Never spread a worker event.
  requestObserver(event: WorldEvent) {
    let round = 1
    return (signal: RequestProgress | { type: 'content_finished' }) => {
      switch (signal.type) {
        case 'request': return this.note(event, 'request', { round, requestAttempt: signal.attempt })
        case 'response_headers': return this.note(event, signal.type, { round, status: signal.status })
        case 'tools_done':
          return this.note(event, signal.type, { round: round++ })
        case 'request_flushed': case 'first_bytes': case 'tool_tail': case 'tools_start':
        case 'transport_error': case 'content_finished': return this.note(event, signal.type, { round })
      }
    }
  }

  memoryResult(id: string, saved: boolean): void {
    const entry = this.get(id)
    if (!entry?.saving || entry.turnId !== id) return
    notifyTrace(this, id, saved ? 'saved' : 'save_failed')
    if (saved) entry.saving = false
  }

  read(key: string | WorldEvent): EventTrace | null {
    this.prune(performance.now())
    return this.get(key)?.data ?? null
  }

  list(filter: TraceFilter): TraceSummary[] {
    this.prune(performance.now())
    return Object.values(this.pools).flatMap(pool => [...pool.values()])
      .filter(e => filter === 'recent' || (filter === 'paid' ? e.paid : e.data.issue))
      .sort((a, b) => b.updated - a.updated).slice(0, traceListLimit)
      .map(({ data: { traceId, kind, startedAt, attempts, issue, outcome, last } }) =>
        ({ traceId, kind, startedAt, attempts, issue, outcome, last }))
  }
}
