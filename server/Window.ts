import { createHash, randomUUID } from 'node:crypto'
import { budgetMs, initial, type WorldEvent } from '../contracts/index'
import type { Metrics } from './Metrics'
import { InputRegistry } from './InputRegistry'
import {
  ViewerHistory, expiryAt, priority,
  strongerMessage, type PaidReply, type ChatCandidates,
} from './ReplyCandidates'
import { normalizeEventId } from './types'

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
  abort: AbortController
  original: WorldEvent
  arrived: number
  result?: WorldEvent | null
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
  private onRemoved?: (event: WorldEvent, reason: Removal) => void
  constructor(
    private readonly metrics: Metrics,
    private readonly prepare: PrepareWindow,
    private readonly filler: (id: string) => boolean,
    private readonly isEventRevoked: (id: string) => boolean = () => false,
    private readonly beforeEvent?: (event: WorldEvent, signal: AbortSignal) => Promise<WorldEvent | null> | undefined,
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
    if (event.tags.includes('sc') && this.isEventRevoked(event.id)) {
      this.metrics.traces.receive(event, priority(event) >= 3, 'revoked')
      this.metrics.count('drop.revoked')
      return
    }
    const paid = priority(event) >= 3
    const arrived = performance.now()
    if (!this.inputs.accept(event, paid, arrived)) {
      this.metrics.traces.receive(event, false, 'duplicate')
      this.metrics.count('drop.duplicate_id')
      return
    }
    this.metrics.traces.receive(event, paid)
    if (!this.beforeEvent) return this.admit(event, arrived)

    // Dispatch concurrently but admit in input order. Bound the queue even during bursts.
    if (this.filtering.length >= 64) {
      this.metrics.count('plugin.filter.overflow')
      this.metrics.traces.note(this.filtering[0].original, 'filter_overflow')
      this.filtering[0].abort.abort()
      this.filtering[0].result = this.filtering[0].original
      this.drainFilters()
    }
    const abort = new AbortController()
    let check: Promise<WorldEvent | null> | undefined
    try {
      check = this.beforeEvent(event, abort.signal)
    } catch (error) {
      check = Promise.reject(error)
    }
    if (!check && this.filtering.length === 0) return this.admit(event, arrived)
    if (check) this.metrics.traces.note(event, 'filter_start')
    const slot: PendingInput = { original: event, arrived, abort }
    this.filtering.push(slot)
    const finish = (result: WorldEvent | null) => {
      if (abort.signal.aborted) return
      slot.result = result
      this.drainFilters()
      if (!this.hasCandidates) this.filtersEmpty?.()
    }
    if (check) void check.then(finish, error => {
      if (!abort.signal.aborted) {
        this.metrics.traces.note(event, 'filter_error')
        console.error('plugin.filter', String(error))
      }
      finish(event)
    })
    else finish(event)
  }
  private drainFilters(prepare = this.prepare): void {
    while (this.filtering[0]?.result !== undefined) {
      const { result, original, arrived } = this.filtering.shift()!
      if (result) {
        this.metrics.traces.adopt(original, result)
        this.metrics.traces.note(result, 'filter_pass')
        this.admit(result, arrived, prepare)
      } else this.removed(original, 'filtered')
    }
    // Coalesce late results with the same original deadline. A later
    // arrival still closes the earlier window before it is admitted.
    if (this.buffered && performance.now() >= this.arrived + budgetMs.arrivalToDecision)
      this.check('deadline', prepare)
  }
  private removed(event: WorldEvent, reason: Removal): void {
    this.inputs.seal(event)
    if (reason === 'cancelled') this.metrics.traces.note(event, 'clear')
    this.metrics.traces.finish(event, reason)
    if (priority(event) >= 3) this.inputs.release(event)
    this.onRemoved?.(event, reason)
  }
  private admit(event: WorldEvent, arrived: number, prepare = this.prepare): void {
    // The timer may be late after a blocked event loop. Never extend that window with a new arrival.
    if (this.buffered && arrived - this.arrived >= budgetMs.arrivalToDecision) this.check('deadline', prepare)
    const now = performance.now()
    const eventPrio = priority(event)
    if (expiryAt(arrived, eventPrio) <= now) {
      this.metrics.count('drop.pending_expired')
      this.removed(event, 'expired')
      return
    }
    if (eventPrio === 0 && this.isCoolingDown(event.uid, now)) {
      this.metrics.traces.finish(event, 'recent_viewer')
      this.metrics.count('drop.recent_viewer')
      return
    }
    if (eventPrio < 3) this.inputs.recordChat(event, arrived)
    const idle = this.activityListener?.() === true
    const first = !this.buffered
    if (eventPrio >= 3) {
      let i = 0
      for (; i < this.paid.length; i++) {
        const merged = this.inputs.combine(this.paid[i], event)
        if (!merged) continue
        this.paid[i] = merged
        this.metrics.count('window.gift_merged')
        this.metrics.count('window.compressed')
        break
      }
      if (i === this.paid.length) this.paid.push(event)
    } else {
      const result = this.chat.collect(event)
      if (!result) {
        this.metrics.traces.finish(event, 'overflow')
        this.metrics.count('drop.window_overflow')
        return
      }
      if (result.duplicate || result.dropped) this.metrics.count('window.compressed')
      if (result.dropped) this.metrics.traces.finish(result.dropped, 'compressed', result.kept)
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
    const before = this.filtering.length
    this.filtering = this.filtering.filter(slot => {
      if (!idSet.has(normalizeEventId(slot.original.id))) return true
      slot.abort.abort()
      this.removed(slot.original, 'revoked')
      return false
    })
    let removed = before - this.filtering.length
    // A filler callback can empty the window before its first timer is armed.
    const wasBuffered = this.buffered
    const kept = new ChatBuffer()
    for (const candidate of this.chat.groups().flat()) {
      if (idSet.has(normalizeEventId(candidate.id))) {
        removed++
        this.removed(candidate, 'revoked')
      } else kept.collect(candidate)
    }
    this.chat = kept
    this.paid = this.paid.filter(candidate => {
      if (!idSet.has(normalizeEventId(candidate.id))) return true
      removed++
      this.removed(candidate, 'revoked')
      return false
    })
    if (wasBuffered && !this.buffered) {
      this.resetWindow()
      onEmptied?.(this.id)
    } else if (removed) this.changed()
    // Only windows closed synchronously by this drain share the deletion.
    // Future timers and unresolved filters keep the normal preparation.
    this.drainFilters(prepare)
    return removed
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
    if (id === this.id) this.metrics.sample('arrivalToFiller', now - this.arrived)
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
    this.metrics.sample('arrivalToDecision', performance.now() - arrived)
  }

  isCoolingDown(uid: string | null, now = performance.now()): boolean {
    return this.viewers.cooling(uid, now)
  }
  markReplied(event: WorldEvent): void {
    this.viewers.markReplied(event, performance.now())
    this.changed()
  }
  discard(): string | null {
    for (const slot of this.filtering) {
      slot.abort.abort()
      this.removed(slot.original, 'cancelled')
    }
    for (const event of [...this.chat.groups().flat(), ...this.paid]) this.removed(event, 'cancelled')
    this.filtering = []
    if (!this.buffered) return null
    this.resetWindow()
    const discardedId = this.id
    this.id = ''
    return discardedId
  }
  close(): void {
    this.discard()
  }
}
export const digest = (text: string): string => createHash('sha256').update(text).digest('hex')
