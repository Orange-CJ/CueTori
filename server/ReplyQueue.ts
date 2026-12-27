import { randomUUID } from 'node:crypto'
import { replyLimits, type PaidOutcome, type ReplyItem, type ReplyStatus, type WorldEvent } from '../contracts/index'
import type { Metrics } from './Metrics'
import { normalizeEventId, viewerKind } from './types'
import { expiryAt, packGift, priority, recentViewerRank, revokePeers, sealGift, selectionRank, type Decision } from './Window'

type DiscardReason = 'pending_replaced' | 'pending_lower_priority' | 'pending_expired' | 'operator' | 'llm_auth' | 'recent_viewer'

const rank = (d: Decision) => selectionRank(d.selected, d.rank ?? d.priority)
const firstArrival = (d: Decision) => d.firstArrived ?? d.arrived
const lastArrival = (d: Decision) => d.lastArrived ?? d.arrived
const expires = (d: Decision) => expiryAt(lastArrival(d), d.priority)
function describe(event: WorldEvent, id: string): ReplyItem {
  return { id, kind: viewerKind(event), nickname: event.nickname, text: event.text }
}

/** Only the operator sees these snapshots. Never expose the platform ID or viewer UID. */
export class ReplyQueue {
  private items: Decision[] = []
  private pinned: Decision | null = null
  private nextPaidOrder = 0
  private recent: { eventId: string; row: ReplyStatus['recentPaid'][number] }[] = []
  paused = false

  constructor(
    private readonly metrics: Metrics,
    private readonly releasePaid: ((event: WorldEvent) => void) | null,
  ) {}

  get head(): Decision | null { return this.items[0] ?? null }
  get count(): number { return this.items.length }
  get nextExpiry(): number { return Math.min(...this.items.map(expires)) }

  snapshot(active: Decision | null, busy: boolean): ReplyStatus {
    const now = performance.now()
    return {
      paused: this.paused, busy,
      current: active && !active.proactive ? describe(active.selected, active.id) : null,
      waiting: this.items.map(d => ({
        ...describe(d.selected, d.id), pinned: this.isPinned(d), remainingMs: Math.max(0, Math.ceil(expires(d) - now)),
      })),
      recentPaid: this.recent.map(entry => entry.row),
    }
  }

  settle(event: WorldEvent, outcome: PaidOutcome): void {
    sealGift(event, this.metrics)
    if (priority(event) >= 3) this.releasePaid?.(event)
    this.recordOutcome(event, outcome)
  }

  // A live revocation is visible immediately, even while the device is still stopping.
  recordOutcome(event: WorldEvent, outcome: PaidOutcome): void {
    if (priority(event) < 3) return this.metrics.traces.finish(event, outcome)
    const row = { ...describe(event, randomUUID()), outcome, at: Date.now() }
    this.metrics.traces.link(event, row.id)
    this.metrics.traces.finish(event, outcome)
    if (outcome === 'revoked') row.nickname = row.text = ''
    this.recent.unshift({ eventId: normalizeEventId(event.id), row })
    if (this.recent.length > replyLimits.history) this.recent.pop()
  }

  private comparePaid(a: Decision, b: Decision): number {
    return firstArrival(a) - firstArrival(b) || a.firstOrder! - b.firstOrder!
  }

  private sort(): void {
    // Paid events always take precedence. Within a group, keep paid FIFO and prefer fresh chat.
    this.items.sort((a, b) => Number(b.priority >= 3) - Number(a.priority >= 3) ||
      Number(b === this.pinned) - Number(a === this.pinned) || rank(b) - rank(a) ||
      (a.priority >= 3 ? this.comparePaid(a, b) : lastArrival(b) - lastArrival(a)))
  }

  find(id: string): Decision | undefined { return this.items.find(item => item.id === id) }
  isPinned(item: Decision): boolean { return this.pinned === item }

  setPaused(paused: boolean): void {
    if (paused !== this.paused)
      for (const item of this.items) this.metrics.traces.note(item.selected, paused ? 'paused' : 'resumed')
    this.paused = paused
  }

  pin(item: Decision, enabled: boolean): void {
    this.metrics.traces.note(item.selected, enabled ? 'pin' : 'unpin')
    if (enabled) this.pinned = item
    else if (this.pinned === item) this.pinned = null
    this.sort()
  }

  take(item: Decision): void {
    const index = this.items.indexOf(item)
    if (index < 0) throw new Error('decision no longer pending')
    this.items.splice(index, 1)
    if (this.pinned === item) this.pinned = null
  }

  discard(item: Decision, reason: DiscardReason): void {
    this.take(item)
    this.recordDiscard(item, reason)
  }

  private recordDiscard(item: Decision, reason: DiscardReason): void {
    if (item.priority < 3) this.metrics.traces.finish(item.selected, reason === 'operator' ? 'cancelled' : reason)
    else this.metrics.traces.note(item.selected, reason)
    this.metrics.count('drop.' + reason)
    this.metrics.count('queue.discarded_inputs', 1 + item.others.length)
    if (item.priority < 3) return
    this.settle(item.selected, reason === 'pending_expired' ? 'expired' : reason === 'operator' ? 'cancelled'
      : reason === 'llm_auth' ? 'failed' : 'overflow')
  }

  clear(reason: 'operator' | 'llm_auth'): void {
    for (const item of this.items.slice()) {
      if (reason === 'operator') this.metrics.traces.note(item.selected, 'clear')
      this.discard(item, reason)
    }
  }

  expire(now: number): void {
    for (const item of this.items.slice()) if (expires(item) <= now) this.discard(item, 'pending_expired')
  }

  revoke(ids: Set<string>): number {
    for (const { eventId, row } of this.recent) {
      if (!ids.has(eventId)) continue
      this.metrics.traces.finish(row.id, 'revoked')
      row.outcome = 'revoked'
      row.text = row.nickname = ''
    }
    let removed = 0
    for (const item of this.items.slice()) {
      if (!ids.has(normalizeEventId(item.selected.id))) {
        revokePeers(item, ids)
        continue
      }
      this.take(item)
      this.settle(item.selected, 'revoked')
      removed++
    }
    return removed
  }

  admitWindow(item: Decision, now: number, revoked: (id: string) => boolean): Decision | null {
    if (this.dropExpired(item, now)) return null
    if (!revoked(item.selected.id)) return item
    this.settle(item.selected, 'revoked')
    return null
  }

  // A late window and a retry must both expire before they can displace a fresh reply.
  private dropExpired(decision: Decision, now: number): boolean {
    if (expires(decision) > now) return false
    this.recordDiscard(decision, 'pending_expired')
    return true
  }

  requeue(decision: Decision, now: number): void {
    this.expire(now)
    if (!this.dropExpired(decision, now)) this.enqueue(decision)
  }

  private insert(decision: Decision): void {
    const { selected } = decision
    this.metrics.traces.link(selected, decision.id)
    this.metrics.traces.note(selected, 'queued')
    if (this.paused) this.metrics.traces.note(selected, 'paused')
    this.items.push(decision)
    this.sort()
  }

  private mergePaid(decision: Decision): Decision | null {
    decision.firstOrder ??= this.nextPaidOrder++
    // Iterate in FIFO order even if the operator has pinned a later group.
    const gifts = this.items.filter(item => item.selected.tags.includes('gift')).sort((a, b) => this.comparePaid(a, b))
    for (const item of gifts) {
      const queued = item.selected
      const age = lastArrival(decision) - lastArrival(item)
      const earlier = this.comparePaid(decision, item) < 0
      const older = age < 0 || (age === 0 && earlier)
      const packed = packGift(queued, decision.selected, older, this.metrics)
      if (!packed) continue
      if (earlier) item.firstOrder = decision.firstOrder
      item.selected = packed.merged
      item.firstArrived = Math.min(firstArrival(item), firstArrival(decision))
      if (!older) {
        item.arrived = decision.arrived
        item.lastArrived = packed.lastMerged ?? lastArrival(decision)
        item.decidedAt = decision.decidedAt
        item.others = decision.others
      }
      this.metrics.count('queue.gift_merged')
      this.sort()
      if (!packed.remainder) return null
      decision = {
        ...decision, selected: packed.remainder, others: [],
        firstArrived: packed.firstRemaining.received, firstOrder: packed.firstRemaining.order,
      }
    }
    sealGift(decision.selected, this.metrics)
    return decision
  }

  enqueue(decision: Decision): boolean {
    const incoming = decision.selected
    const paid = decision.priority >= 3
    let partlyMerged = false
    if (paid) {
      const chat = this.items.find(item => item.priority < 3 && incoming.uid !== null && item.selected.uid === incoming.uid)
      if (chat) this.discard(chat, 'pending_replaced')
      const remaining = this.mergePaid(decision)
      if (!remaining) return true
      partlyMerged = remaining !== decision
      decision = remaining
    } else {
      const chats = this.items.filter(item => item.priority < 3)
      const conflicts = chats.filter(item => item.selected.text === incoming.text ||
        (incoming.uid !== null && item.selected.uid === incoming.uid))
      if (conflicts.some(item => item === this.pinned || rank(item) > rank(decision)) ||
          (rank(decision) === recentViewerRank && chats.some(item => rank(item) >= 0))) {
        this.recordDiscard(decision, 'pending_lower_priority')
        return false
      }
      for (const item of conflicts) this.discard(item, 'pending_replaced')
    }
    this.insert(decision)
    if (this.items.length > replyLimits.pending ||
        this.items.filter(item => item.priority < 3).length > replyLimits.chats) {
      const last = this.items[this.items.length - 1]
      this.discard(last, !paid && last !== decision ? 'pending_replaced' : 'pending_lower_priority')
      return partlyMerged || last !== decision
    }
    return true
  }
}
