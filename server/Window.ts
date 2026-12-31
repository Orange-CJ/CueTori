import { randomUUID } from 'node:crypto'
import { budgetMs, initial, type WorldEvent } from '../contracts/index'
import type { TurnDiagnostics } from './turn/diagnostics'
import { InputRegistry } from './InputRegistry'
import {
  ViewerHistory, expiryAt, priority,
  strongerMessage, type PaidReply, type ChatCandidates,
} from './ReplyCandidates'
import { errorMessage, normalizeEventId, notify, notifyCount, notifyTrace, type BeforeEvent, type FilterDecision, type FilterResult } from './types'

export interface WindowBatch {
  id: string
  arrived: number
  windowOrder: number
  decidedAt: number
  candidates: ChatCandidates
  paid: PaidReply[]
}

export type PrepareWindow = (batch: WindowBatch) => {
  effective: number
  nextChange?: number
  commit: () => void
}

export { priority } from './ReplyCandidates'

type Removal = 'cancelled' | 'revoked' | 'filtered' | 'expired'
interface PendingInput {
  abort?: AbortController
  original: WorldEvent
  arrived: number
  result?: FilterResult | 'admitting'
  onOverflow?: FilterDecision
}

// A viewer with several texts can contribute at most one. A single-text
// viewer adds at most one distinct text across all such viewers. The index
// only rules out a full window; actual admission belongs to ReplyQueue.
class ChatBuffer {
  private readonly viewers = new Map<string | WorldEvent, Map<string, WorldEvent[]>>()
  private readonly fixed = new Map<string, number>()
  private readonly texts = new Set<string>()
  private flexible = 0
  size = 0

  get bound() { return Math.min(this.texts.size, this.fixed.size + this.flexible) }

  collect(event: WorldEvent) {
    const id = event.uid ?? event
    let choices = this.viewers.get(id)
    const same = choices?.get(event.text)
    const gift = event.tags.includes('free_gift')
    const previous = same?.find(e => e.tags.includes('free_gift') === gift)
    if (previous && same) {
      if (strongerMessage(previous, event)) return { kept: previous, dropped: event }
      same[same.indexOf(previous)] = event
      return { kept: event, dropped: previous }
    }
    if (this.size >= initial.dedupLimit) return
    this.size++
    const duplicate = this.texts.has(event.text)
    this.texts.add(event.text)
    if (same) same.push(event)
    else {
      if (!choices) {
        choices = new Map()
        this.viewers.set(id, choices)
        this.fixed.set(event.text, (this.fixed.get(event.text) ?? 0) + 1)
      } else if (choices.size === 1) {
        const text = choices.keys().next().value!
        const count = this.fixed.get(text)!
        if (count === 1) this.fixed.delete(text)
        else this.fixed.set(text, count - 1)
        this.flexible++
      }
      choices.set(event.text, [event])
    }
    return { kept: event, duplicate }
  }

  groups() {
    const groups = new Map<string, WorldEvent[]>()
    for (const choices of this.viewers.values()) for (const [text, events] of choices) {
      const group = groups.get(text)
      if (group) group.push(...events)
      else groups.set(text, events.slice())
    }
    return [...groups.values()]
  }
}

const filterLimit = 64
const mixedIntervalMs = 50
/** 输入已通过清洗边界；此类独占窗口、去重和旁路资格。 */
export class Window {
  readonly inputs: InputRegistry
  readonly viewers = new ViewerHistory()
  private chat = new ChatBuffer()
  private paid: WorldEvent[] = []
  private filtering: PendingInput[] = []
  private windowOrder = 0
  private shortAt = Infinity
  private mixedAt = -Infinity
  private changeAt = Infinity
  private alarm = Infinity
  private timer: ReturnType<typeof setTimeout> | null = null
  private arrived = 0
  private id = ''
  private lastFiller = -Infinity
  private filled = new Set<string>()
  // A true result permits a short window for an isolated message.
  private activityListener: (() => boolean | void) | null = null
  private filtersEmpty?: () => void
  private onRemoved?: (event: WorldEvent, reason: Removal, reports: (() => void)[]) => void | (() => void)
  constructor(
    private readonly metrics: TurnDiagnostics,
    private readonly prepare: PrepareWindow,
    private readonly filler: (id: string) => boolean,
    private readonly isEventRevoked: (id: string) => boolean,
    private readonly beforeEvent?: BeforeEvent,
  ) { this.inputs = new InputRegistry(metrics.traces) }
  onActivity(listener: () => boolean | void, onFiltersEmpty?: () => void, onRemoved?: Window['onRemoved']): void {
    this.activityListener = listener
    this.filtersEmpty = onFiltersEmpty
    this.onRemoved = onRemoved
  }
  get hasCandidates(): boolean {
    return this.buffered || this.filtering.length > 0
  }
  private get buffered() { return this.chat.size > 0 || this.paid.length > 0 }
  accept(event: WorldEvent): void {
    if (this.isEventRevoked(event.id)) {
      notify('window.receive', () => this.metrics.traces.receive(event, priority(event) >= 3, 'revoked'))
      notifyCount(this.metrics, 'drop.revoked')
      return
    }
    const paid = priority(event) >= 3
    const arrived = performance.now()
    if (!this.inputs.accept(event, paid, arrived)) {
      notify('window.receive', () => this.metrics.traces.receive(event, false, 'duplicate'))
      notifyCount(this.metrics, 'drop.duplicate_id')
      return
    }
    // The input stays visible to clear/revoke until it enters the window or settles.
    const abort = this.beforeEvent && new AbortController()
    const slot: PendingInput = { original: event, arrived, abort }
    this.filtering.push(slot)
    notify('window.receive', () => this.metrics.traces.receive(event, paid))
    if (paid && this.metrics.paidFact) notify('window.paid', () =>
      this.metrics.paidFact?.({ type: 'input', source: event.source, key: event.id }))
    if (this.filtering.length > filterLimit) this.drainFilters()
    if (abort?.signal.aborted) return
    let check: ReturnType<BeforeEvent>
    try {
      if (abort) check = this.beforeEvent!(event, abort.signal)
    } catch (error) {
      check = Promise.reject(error)
    }
    if (!abort || !check) {
      slot.abort = undefined
      slot.result = event
      return this.drainFilters()
    }
    if ('ready' in check) {
      const { ready, decide } = check
      slot.onOverflow = decide
      check = ready.then(() => decide)
    }
    if (!abort.signal.aborted) notifyTrace(this.metrics.traces, event, 'filter_start')
    const finish = (result: FilterResult) => {
      if (abort.signal.aborted) return
      slot.result = result
      this.drainFilters()
      if (!this.hasCandidates) this.filtersEmpty?.()
    }
    void check.then(finish, error => {
      if (!abort.signal.aborted) finish(this.filterFailed(event, error))
    })
  }

  private filterFailed(event: WorldEvent, error: unknown): WorldEvent {
    notifyTrace(this.metrics.traces, event, 'filter_error')
    console.error('plugin.filter', errorMessage(error))
    return event
  }

  private finishTrace(...args: Parameters<TurnDiagnostics['traces']['finish']>): void {
    notify('window.finish', () => this.metrics.traces.finish(...args))
  }

  // Withdrawing a held input can synchronously drain the entire filter backlog.
  private drainFilters(prepare = this.prepare): void {
    while (this.filtering.length) {
      const slot = this.filtering[0]
      if (slot.result === 'admitting') return // Only the outer call may close this batch.
      const overflow = slot.result === undefined && this.filtering.length > filterLimit
      const decision = overflow ? slot.onOverflow ?? slot.original : slot.result
      if (decision === undefined) break // A pending filter must not delay a due window.
      slot.result = 'admitting'
      try {
        this.consumeFilter(slot, decision, overflow, prepare)
      } finally {
        slot.result = undefined // Never leave a reentry guard on the FIFO after an exception.
      }
    }
    // Coalesce late results with the same original deadline. A later
    // arrival still closes the earlier window before it is admitted.
    if (this.buffered && performance.now() >= this.arrived + budgetMs.arrivalToDecision)
      this.check('deadline', prepare)
  }

  private consumeFilter(slot: PendingInput, decision: FilterResult, overflow: boolean, prepare: PrepareWindow): void {
    const { original, arrived } = slot
    let result: WorldEvent | null
    try {
      // Take the decision before cancelling outstanding work. A withdrawal cancels without taking it.
      result = typeof decision === 'function' ? decision(overflow ? 'overflow' : 'complete') : decision
    } catch (error) {
      result = this.filterFailed(original, error)
    }
    if (overflow) {
      slot.abort?.abort()
      notifyCount(this.metrics, 'plugin.filter.overflow')
      notifyTrace(this.metrics.traces, original, 'filter_overflow')
    }
    if (this.filtering[0] !== slot) return
    if (!result) {
      this.filtering.shift()
      this.removed([original], 'filtered')
      return
    }
    if (slot.abort) {
      this.inputs.adoptTrace(original, result)
      notifyTrace(this.metrics.traces, result, 'filter_pass')
    }
    // A late timer must not extend an earlier window with the next arrival.
    if (this.buffered && arrived - this.arrived >= budgetMs.arrivalToDecision) this.check('deadline', prepare)
    if (this.filtering[0] !== slot) return
    const now = performance.now()
    const rank = priority(result)
    const expired = expiryAt(arrived, rank) <= now
    const cooling = rank === 0 && this.isCoolingDown(result.uid, now)
    let idle = false
    if (!expired && !cooling) notify('window.activity', () => { idle = this.activityListener?.() === true })
    if (this.filtering[0] !== slot) return
    this.filtering.shift()
    if (expired) {
      this.removed([result], 'expired')
      notifyCount(this.metrics, 'drop.pending_expired')
    } else if (cooling) {
      this.finishTrace(result, 'recent_viewer')
      notifyCount(this.metrics, 'drop.recent_viewer')
    } else this.admit(result, arrived, rank, now, idle, prepare)
  }
  // Detach the batch and register all receipts before waking observers or abort listeners.
  private removed(events: WorldEvent[], reason: Removal): void {
    const reports: (() => void)[] = []
    for (const event of events) {
      this.inputs.seal(event, reports)
      if (priority(event) >= 3) this.inputs.release(event)
      const publish = this.onRemoved?.(event, reason, reports)
      reports.push(() => {
        if (reason === 'cancelled') notifyTrace(this.metrics.traces, event, 'clear')
        this.finishTrace(event, reason)
        publish?.()
      })
    }
    for (const report of reports) notify('window.report', report)
    if (reason === 'cancelled' && events.length)
      notifyCount(this.metrics, 'drop.window_cancelled', events.length)
  }
  private collectPaid(event: WorldEvent): void {
    for (let i = 0; i < this.paid.length; i++) {
      const original = this.paid[i]
      const merged = this.inputs.combine(original, event)
      if (!merged) continue
      // The merge is final even if a callback immediately clears the window.
      this.paid[i] = merged
      this.inputs.adoptTrace(original, merged)
      notifyCount(this.metrics, 'window.gift_merged')
      notifyCount(this.metrics, 'window.compressed')
      return
    }
    this.paid.push(event)
  }

  private admit(event: WorldEvent, arrived: number, eventPrio: number, now: number, idle: boolean, prepare: PrepareWindow): void {
    if (eventPrio < 3) this.inputs.recordChat(event, arrived)
    const first = !this.buffered
    if (eventPrio >= 3) this.collectPaid(event)
    else {
      const result = this.chat.collect(event)
      if (!result) {
        this.finishTrace(event, 'overflow')
        notifyCount(this.metrics, 'drop.window_overflow')
        return
      }
      if (result.duplicate || result.dropped) notifyCount(this.metrics, 'window.compressed')
      if (result.dropped) this.finishTrace(result.dropped, 'compressed', result.kept)
      if (result.kept !== event) return
    }
    this.changeAt = now
    if (first) {
      this.id = randomUUID()
      this.windowOrder++
      this.arrived = arrived
      if (idle && !event.tags.includes('gift'))
        this.shortAt = arrived + (eventPrio >= 3 ? initial.idlePaidWindowMs : initial.idleWindowMs)
      this.tryFiller(this.id)
    }
    this.check('full', prepare)
  }

  revoke(ids: readonly string[], onEmptied?: (id: string) => void, prepare = this.prepare): number {
    const idSet = new Set(ids.map(normalizeEventId))
    for (const id of idSet) this.inputs.remember(id)
    const matches = (event: WorldEvent) => idSet.has(normalizeEventId(event.id))
    const cancelled = this.filtering.filter(slot => matches(slot.original))
    this.filtering = this.filtering.filter(slot => !matches(slot.original))
    const removed = cancelled.map(slot => slot.original)
    // A filler callback can empty the window before its first timer is armed.
    const wasBuffered = this.buffered
    const kept = new ChatBuffer()
    for (const candidate of this.chat.groups().flat()) {
      if (matches(candidate)) removed.push(candidate)
      else kept.collect(candidate)
    }
    this.chat = kept
    this.paid = this.paid.filter(event => {
      if (!matches(event)) return true
      removed.push(event)
      return false
    })
    const emptied = wasBuffered && !this.buffered ? this.id : null
    if (emptied) this.resetWindow()
    else if (removed.length) this.changed()
    this.removed(removed, 'revoked')
    for (const slot of cancelled) slot.abort?.abort()
    if (emptied) onEmptied?.(emptied)
    // Only windows closed synchronously by this drain share the deletion.
    // Future timers and unresolved filters keep the normal preparation.
    this.drainFilters(prepare)
    return removed.length
  }
  detachFiller(id: string): void {
    // DeviceSink and the stage permanently reject a stopped playback ID.
    if (this.id === id && this.buffered) this.id = randomUUID()
  }
  tryFiller(id: string): boolean {
    const now = performance.now()
    if (this.filled.has(id) || now - this.lastFiller < initial.fillerCooldownMs || !this.filler(id))
      return false
    this.lastFiller = now
    this.filled.add(id)
    if (id === this.id) notify('window.filler', () => this.metrics.sample('arrivalToFiller', now - this.arrived))
    if (this.filled.size > 128) this.filled.delete(this.filled.values().next().value!)
    return true
  }
  flush(): void { this.check('deadline') }

  // Facts can change without a new input. Wake the current window, never
  // call back into the scheduler while it is committing a queue change.
  changed(): void {
    if (!this.buffered) return
    this.changeAt = performance.now()
    this.arm()
  }

  private get possible() {
    return this.inputs.paidBound(this.paid) + this.chat.bound >= initial.windowSize
  }

  private arm() {
    const at = Math.min(this.arrived + budgetMs.arrivalToDecision, this.shortAt,
      this.possible ? Math.max(this.mixedAt, this.changeAt) : Infinity)
    if (at === this.alarm) return
    if (this.timer !== null) clearTimeout(this.timer)
    this.alarm = at
    const timer = setTimeout(() => {
      if (timer !== this.timer) return
      this.timer = null
      this.alarm = Infinity
      this.check('timer')
    }, Math.max(0, Math.ceil(at - performance.now()))).unref()
    this.timer = timer
  }

  private resetWindow() {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.alarm = this.shortAt = this.changeAt = Infinity
    this.mixedAt = -Infinity
    this.chat = new ChatBuffer()
    this.paid = []
  }

  private check(trigger: 'timer' | 'full' | 'deadline', prepare = this.prepare): void {
    if (!this.buffered) return
    const now = performance.now()
    const overdue = now >= this.arrived + budgetMs.arrivalToDecision
    const final = trigger === 'deadline' || this.paid.length >= initial.windowSize
    if (!final && overdue && trigger === 'full') return this.arm()
    const shortDue = now >= this.shortAt
    const short = shortDue && !this.filtering.length && !this.paid.some(e => e.tags.includes('gift'))
    if (shortDue) this.shortAt = Infinity
    const mixed = this.possible && now >= this.mixedAt && now >= this.changeAt
    if (!final && !overdue && !short && !mixed) return this.arm()
    const base = { arrived: this.arrived, decidedAt: now, windowOrder: this.windowOrder }
    const result = prepare({
      ...base, id: this.id,
      candidates: this.inputs.candidates(this.chat.groups(), this.arrived, now, this.windowOrder),
      paid: this.paid.map(selected => ({
        ...base, kind: 'paid', id: '', selected, priority: priority(selected), rank: priority(selected),
        candidates: this.inputs.candidates([], this.arrived, now, this.windowOrder), ...this.inputs.timing(selected),
      })),
    })
    if (!final && !overdue && result.effective < initial.windowSize && !(short && result.effective === 1)) {
      if (mixed) this.mixedAt = now + mixedIntervalMs
      this.changeAt = result.nextChange ?? Infinity
      return this.arm()
    }
    const arrived = this.arrived
    this.resetWindow()
    result.commit()
    notify('window.decision', () => this.metrics.sample('arrivalToDecision', performance.now() - arrived))
  }

  isCoolingDown(uid: string | null, now = performance.now()): boolean {
    return this.viewers.cooling(uid, now)
  }
  markReplied(event: WorldEvent): void {
    this.viewers.markReplied(event, performance.now())
    this.changed()
  }
  discard(): string | null {
    const cancelled = this.filtering
    const events = [...cancelled.map(slot => slot.original), ...this.chat.groups().flat(), ...this.paid]
    const discardedId = this.buffered ? this.id : null
    this.filtering = []
    this.resetWindow()
    this.id = ''
    this.removed(events, 'cancelled')
    for (const slot of cancelled) slot.abort?.abort()
    return discardedId
  }
  close(): void {
    this.discard()
  }
}
