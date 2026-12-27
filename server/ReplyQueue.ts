import { randomUUID } from 'node:crypto'
import { initial, replyLimits, type PaidOutcome, type ReplyItem, type ReplyStatus, type WorldEvent } from '../contracts/index'
import type { Metrics } from './Metrics'
import { normalizeEventId, viewerKind } from './types'
import {
  chooseChat, expiryAt, filterPeers, finishPeers, packGift, sealGift, priority, prunePeers, recentViewerRank, sameQuestion, sameViewer,
  selectionRank, strongerMessage, type Choices, type Decision,
} from './Window'

type DiscardReason = 'pending_replaced' | 'pending_lower_priority' | 'pending_expired' | 'operator' | 'llm_auth' | 'recent_viewer'

const rank = (d: Decision) => selectionRank(d.selected, d.rank ?? d.priority)
const firstArrival = (d: Decision) => d.firstArrived ?? d.arrived
const lastArrival = (d: Decision) => d.lastArrived ?? d.choices?.get(d.selected)?.received ?? d.arrived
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
    private readonly viewerRank: (event: WorldEvent) => number = selectionRank,
  ) {}

  get head(): Decision | null { return this.items[0] ?? null }
  get count(): number { return this.items.length }
  get nextExpiry(): number {
    let next = Infinity
    for (const item of this.items) {
      next = Math.min(next, expires(item))
      for (const choice of item.choices?.values() ?? []) next = Math.min(next, expiryAt(choice.received, 0))
    }
    return next
  }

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

  private recordDiscard(item: Decision, reason: DiscardReason, promoted = false): void {
    if (item.priority < 3) {
      if (!promoted) finishPeers(item, this.metrics)
      this.metrics.traces.finish(item.selected, reason === 'operator' ? 'cancelled' : reason)
    } else this.metrics.traces.note(item.selected, reason)
    this.metrics.count('drop.' + reason)
    this.metrics.count('queue.discarded_inputs', promoted ? 1 : 1 + item.others.length)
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
    this.removeCandidates('pending_expired', (event, item) =>
      expiryAt(item.choices?.get(event)?.received ?? lastArrival(item), item.priority) <= now)
  }

  private conflicts(event: WorldEvent, item: Decision): boolean {
    return item.priority < 3 && (sameViewer(item.selected, event) || sameQuestion(item.selected, event))
  }

  // Selection is a projection of the original input order, never of the previous ranking.
  private select(item: Decision, choices: Choices, rankEvent: (event: WorldEvent) => number | null): Decision | null {
    const next = chooseChat(choices, rankEvent)
    if (!next) return null
    if (next.selected !== item.selected) this.metrics.traces.note(next.selected, 'selected')
    return { ...item, ...next }
  }

  private available(event: WorldEvent, item: Decision, incoming?: Decision) {
    return !this.items.some(d => d !== item && this.conflicts(event, d)) &&
      !(incoming && (sameViewer(event, incoming.selected) || sameQuestion(event, incoming.selected)))
  }

  autoSelection(item: Decision, rankEvent: (event: WorldEvent) => number | null): Decision | null {
    if (item.priority >= 3 || this.isPinned(item)) return item
    if (!item.choices) return rankEvent(item.selected) === null ? null : item
    return this.select(item, item.choices, event => this.available(event, item) ? rankEvent(event) : null)
  }

  replace(item: Decision, next: Decision): void {
    if (next.selected === item.selected) {
      item.rank = next.rank
      this.sort()
      return
    }
    this.take(item)
    this.insert({ ...next, id: randomUUID() })
  }

  revoke(ids: Set<string>, known?: (id: string) => boolean): number {
    for (const { eventId, row } of this.recent) {
      if (!ids.has(eventId)) continue
      this.metrics.traces.finish(row.id, 'revoked')
      row.outcome = 'revoked'
      row.text = row.nickname = ''
    }
    return this.removeRevoked(id => ids.has(normalizeEventId(id)) || known?.(id) === true)
  }

  removeRevoked(matches: (id: string) => boolean): number {
    for (const item of this.items) if (!item.choices) prunePeers(item, matches, this.metrics)
    return this.removeCandidates('revoked', event => matches(event.id))
  }

  // Remove all lost representatives before electing against surviving queue entries.
  // An unaffected representative (including a pin) keeps its waiting ID.
  private removeCandidates(
    reason: 'pending_expired' | 'revoked' | 'pending_replaced',
    remove: (event: WorldEvent, item: Decision) => boolean, incoming?: Decision,
  ): number {
    const displaced: Decision[] = []
    for (const item of this.items.slice()) {
      const lost = remove(item.selected, item)
      const choices = item.choices
      if (choices) {
        const size = choices.size
        for (const event of choices.keys()) {
          if (event === item.selected || !remove(event, item)) continue
          if (!this.carry(item, event, incoming)) this.metrics.traces.finish(event, reason)
          choices.delete(event)
        }
        if (choices.size !== size) filterPeers(item, event => choices.has(event))
      }
      if (lost) {
        this.take(item)
        displaced.push(item)
      }
    }
    for (const item of displaced) {
      const next = this.retire(item, reason, incoming)
      if (next) this.insert({ ...next, id: randomUUID() })
    }
    return displaced.length
  }

  // One pending owner per viewer and per question, including unselected peers.
  // A carried member takes the question's slot but retains its own clocks.
  private carry(item: Decision, event: WorldEvent, incoming?: Decision): boolean {
    const target = incoming?.choices
    const origin = item.choices?.get(event)
    if (!target || !origin) return false
    const group = [...target.keys()].filter(peer => sameQuestion(event, peer))
    if (!group.length || group.length >= initial.windowSize || [...target.keys()].some(peer => sameViewer(peer, event)))
      return false
    target.set(event, { ...origin, slot: target.get(group[0])!.slot })
    return true
  }

  private retire(item: Decision, reason: 'revoked' | 'pending_replaced' | 'pending_expired', incoming?: Decision): Decision | null {
    const carried = this.carry(item, item.selected, incoming)
    item.choices?.delete(item.selected)
    const next = item.choices ? this.select(item, item.choices, event =>
      this.available(event, item, incoming) ? this.viewerRank(event) : null) : null
    if (reason === 'revoked') this.settle(item.selected, reason)
    else if (!carried) {
      this.recordDiscard(item, reason, !!next)
      return next
    }
    if (!next && item.priority < 3) finishPeers(item, this.metrics)
    return next
  }

  // Apply the same permanent exclusions before both direct launch and enqueue.
  admitWindow(item: Decision, now: number, revoked: (id: string) => boolean): Decision | null {
    if (!item.choices) {
      prunePeers(item, revoked, this.metrics)
      if (this.dropExpired(item, now)) return null
      return revoked(item.selected.id) ? this.retire(item, 'revoked') : item
    }
    const choices = item.choices
    for (const [event, origin] of choices) {
      const expired = expiryAt(origin.received, 0) <= now
      if (!expired && !revoked(event.id)) continue
      choices.delete(event)
      this.metrics.traces.finish(event, expired ? 'pending_expired' : 'revoked')
      if (expired) this.metrics.count('drop.pending_expired')
    }
    return this.select(item, choices, this.viewerRank)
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

  private mergeChat(decision: Decision): Decision | null {
    const chats = this.items.filter(item => item.priority < 3)
    if (!chats.length) return decision
    const waiting = chats.flatMap(item => [...(item.choices?.keys() ?? [item.selected])])
    const fresh = chats.some(item => rank(item) >= 0)
    const blocked = (event: WorldEvent, score: number) =>
      chats.some(item => this.conflicts(event, item) && (item === this.pinned || rank(item) > score)) ||
      waiting.some(previous => strongerMessage(previous, event))

    const choices = decision.choices
    if (choices) {
      // A protected question is unavailable, but a recent viewer may still be
      // a peer. Only apply that fairness penalty when electing the speaker.
      for (const event of choices.keys()) {
        if (!blocked(event, this.viewerRank(event))) continue
        choices.delete(event)
        this.metrics.traces.finish(event, 'pending_lower_priority')
      }
      const selected = this.select(decision, choices, event => {
        const score = this.viewerRank(event)
        return fresh && score === recentViewerRank ? null : score
      })
      if (!selected) return null
      decision = selected
    } else if (blocked(decision.selected, rank(decision)) || (fresh && rank(decision) === recentViewerRank)) return null

    const incoming = [...(choices?.keys() ?? [decision.selected])]
    const updated = (event: WorldEvent) => incoming.some(next => sameViewer(event, next))
    // Keep an independent queued question if the new window only mentions it
    // as a peer. Otherwise the newer window owns the shared question.
    const owners = new Map(chats.filter(item => !updated(item.selected) && !sameQuestion(item.selected, decision.selected))
      .map(item => [item.selected.text, item]))
    this.removeCandidates('pending_replaced', (event, item) => item.priority < 3 &&
      (updated(event) || (!owners.has(event.text) && incoming.some(next => sameQuestion(event, next)))), decision)
    for (const event of incoming) {
      const owner = owners.get(event.text)
      if (!owner || !choices) continue
      if (!this.carry(decision, event, owner)) this.metrics.traces.finish(event, 'compressed', owner.selected)
      choices.delete(event)
    }
    return decision
  }

  enqueue(decision: Decision): boolean {
    const incoming = decision.selected
    const paid = decision.priority >= 3
    let partlyMerged = false
    if (paid) {
      this.removeCandidates('pending_replaced', (event, item) =>
        item.priority < 3 && sameViewer(event, incoming), decision)
      const remaining = this.mergePaid(decision)
      if (!remaining) return true
      partlyMerged = remaining !== decision
      decision = remaining
    } else {
      const admitted = this.mergeChat(decision)
      if (!admitted) {
        this.recordDiscard(decision, 'pending_lower_priority')
        return false
      }
      decision = admitted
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
