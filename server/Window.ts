import { createHash, randomUUID } from 'node:crypto'
import { budgetMs, initial, type WorldEvent } from '../contracts/index'
import type { Metrics } from './Metrics'
import { InputRegistry } from './InputRegistry'
import {
  ChatCandidates, ViewerHistory, expiryAt, priority, rankedGroups, sameQuestion, sameViewer, selectionRank,
  strongerMessage, type PaidReply, type PendingReply,
} from './ReplyCandidates'
import { normalizeEventId } from './types'

export { priority } from './ReplyCandidates'

type Removal = 'cancelled' | 'revoked' | 'filtered' | 'expired'
interface PendingInput {
  abort: AbortController
  original: WorldEvent
  arrived: number
  result?: WorldEvent | null
}
/** 输入已通过清洗边界；此类独占窗口、去重和旁路资格。 */
export class Window {
  readonly inputs: InputRegistry
  readonly viewers = new ViewerHistory()
  private readonly received = new WeakMap<WorldEvent, number>()
  // One slot per distinct text. Its representative is first, followed by bounded
  // alternatives in case one viewer changes their message before the window closes.
  private candidates: WorldEvent[][] = []
  private filtering: PendingInput[] = []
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
    private readonly decide: (first: PendingReply, rest: PaidReply[]) => void,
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
    return this.candidates.length > 0 || this.filtering.length > 0
  }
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
  private drainFilters(): void {
    while (this.filtering[0]?.result !== undefined) {
      const { result, original, arrived } = this.filtering.shift()!
      if (result) {
        this.metrics.traces.adopt(original, result)
        this.metrics.traces.note(result, 'filter_pass')
        this.admit(result, arrived)
      } else this.removed(original, 'filtered')
    }
  }
  private removed(event: WorldEvent, reason: Removal): void {
    this.inputs.seal(event)
    if (reason === 'cancelled') this.metrics.traces.note(event, 'clear')
    this.metrics.traces.finish(event, reason)
    if (priority(event) >= 3) this.inputs.release(event)
    this.onRemoved?.(event, reason)
  }
  private admit(event: WorldEvent, arrived: number): void {
    // The timer may be late after a blocked event loop. Never extend that window with a new arrival.
    if (this.candidates.length && arrived - this.arrived >= budgetMs.arrivalToDecision) this.flush()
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
    if (eventPrio < 3) this.received.set(event, arrived)
    const idle = this.activityListener?.() === true
    if (eventPrio >= 3) {
      for (const slot of this.candidates) {
        const merged = this.inputs.combine(slot[0], event)
        if (!merged) continue
        slot[0] = merged
        this.metrics.count('window.gift_merged')
        this.metrics.count('window.compressed')
        return
      }
    } else if (this.candidates.some(([x]) => sameViewer(x, event) && priority(x) >= 3)) {
      this.metrics.traces.finish(event, 'compressed')
      this.metrics.count('window.compressed')
      return
    }
    const same = this.candidates.find(([x]) => sameQuestion(x, event))
    if (event.uid !== null) {
      for (const [index, slot] of this.candidates.entries()) {
        if (priority(slot[0]) >= 3) continue
        const previous = slot.findIndex(x => sameViewer(x, event))
        if (previous === -1) continue
        if (strongerMessage(slot[previous], event)) {
          this.metrics.traces.finish(event, 'compressed', slot[previous])
          this.metrics.count('window.compressed')
          return
        }
        // One vote per known viewer, including retries of the exact same text.
        this.metrics.traces.finish(slot[previous], 'compressed', event)
        slot.splice(previous, 1)
        if (slot.length || slot === same) break
        if (same) {
          this.candidates.splice(index, 1)
          break
        }
        slot.push(event)
        // A paid event cannot inherit the FIFO position of an earlier chat.
        // Move the slot without restarting the window, its deadline or its filler.
        if (eventPrio >= 3 && index !== this.candidates.length - 1) {
          this.candidates.splice(index, 1)
          this.candidates.push(slot)
        }
        this.metrics.count('window.compressed')
        return
      }
    }
    if (same) {
      same.unshift(event)
      same.sort((a, b) => selectionRank(b) - selectionRank(a))
      if (same.length > initial.windowSize) this.metrics.traces.finish(same.pop()!, 'compressed', same[0])
      this.metrics.count('window.compressed')
      return
    }
    if (this.candidates.length === 0) {
      this.id = randomUUID()
      this.arrived = arrived
      this.tryFiller(this.id)
      const remaining = (ms: number) => Math.max(0, ms - Math.floor(performance.now() - arrived))
      const normal = () => setTimeout(() => this.flush(), remaining(budgetMs.arrivalToDecision)).unref()
      // Keep the original deadline for bursts, in-flight filters and mergeable gifts.
      if (idle && !event.tags.includes('gift')) {
        this.timer = setTimeout(() => {
          if (this.candidates.length === 1 && !this.filtering.length && !this.candidates[0][0].tags.includes('gift'))
            this.flush()
          else this.timer = normal()
        }, remaining(eventPrio >= 3 ? initial.idlePaidWindowMs : initial.idleWindowMs)).unref()
      } else this.timer = normal()
    }
    this.candidates.push([event])
    if (this.candidates.length === initial.windowSize) this.flush()
  }
  revoke(ids: readonly string[], onEmptied?: (id: string) => void): number {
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
    this.candidates = this.candidates.map(slot => slot.filter(candidate => {
      if (!idSet.has(normalizeEventId(candidate.id))) return true
      removed++
      this.removed(candidate, 'revoked')
      return false
    })).filter(slot => slot.length > 0)
    if (this.candidates.length === 0 && this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
      // Draining filters can immediately create a new window with a different ID.
      onEmptied?.(this.id)
    }
    this.drainFilters()
    return removed
  }
  detachFiller(id: string): void {
    // DeviceSink and the stage permanently reject a stopped playback ID.
    if (this.id === id && this.candidates.length) this.id = randomUUID()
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
  flush(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    if (!this.candidates.length) return
    const now = performance.now()
    const slots = this.candidates
    this.candidates = []
    const { rank } = this.viewers.at(now)
    const paid = slots.filter(([event]) => priority(event) >= 3)
    this.metrics.sample('arrivalToDecision', now - this.arrived)
    if (!paid.length) {
      const candidates = new ChatCandidates(slots, this.received, this.arrived, now)
      const item = candidates.pick(this.id, rank)!
      this.metrics.traces.note(item.selected, 'selected')
      this.decide(item, [])
      return
    }

    // Every paid member leaves with its own FIFO and expiry. Only the primary
    // carries the window's chat peers and the device's provisional filler ID.
    const peers = rankedGroups(slots.filter(([event]) => priority(event) < 3), rank)
    const [first, ...rest] = rankedGroups(paid, rank).map(([selected], i): PaidReply => {
      this.metrics.traces.note(selected, 'selected')
      return {
        kind: 'paid', id: i === 0 ? this.id : randomUUID(), selected, priority: priority(selected), rank: rank(selected),
        peers: i === 0 ? peers : [], arrived: this.arrived, decidedAt: now, ...this.inputs.timing(selected),
      }
    })
    this.decide(first, rest)
  }
  isCoolingDown(uid: string | null, now = performance.now()): boolean {
    return this.viewers.cooling(uid, now)
  }
  markReplied(event: WorldEvent): void {
    this.viewers.markReplied(event, performance.now())
  }
  discard(): string | null {
    for (const slot of this.filtering) {
      slot.abort.abort()
      this.removed(slot.original, 'cancelled')
    }
    for (const slot of this.candidates)
      for (const candidate of slot) this.removed(candidate, 'cancelled')
    this.filtering = []
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.candidates.length === 0) return null
    this.candidates = []
    const discardedId = this.id
    this.id = ''
    return discardedId
  }
  close(): void {
    this.discard()
  }
}
export const digest = (text: string): string => createHash('sha256').update(text).digest('hex')
