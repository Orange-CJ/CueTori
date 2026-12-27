import { randomUUID } from 'node:crypto'
import { replyLimits, type PaidOutcome, type ReplyItem, type ReplyStatus, type WorldEvent } from '../contracts/index'
import type { InputRegistry } from './InputRegistry'
import type { Metrics } from './Metrics'
import { normalizeEventId, viewerKind } from './types'
import {
  type ViewerHistory, expiryAt, isChat, priority, rankedGroups, recentViewerRank, sameQuestion, sameViewer, strongerMessage,
  type ChatReply, type Decision, type PaidReply, type PendingReply, type Selection,
} from './ReplyCandidates'

type DiscardReason = 'pending_replaced' | 'pending_lower_priority' | 'pending_expired' | 'operator' | 'llm_auth' | 'recent_viewer'
type WindowMode = 'start' | 'wait' | 'shutdown' | 'llm_auth'

const lastArrival = (item: PendingReply) => isChat(item) ? item.received : item.lastArrived
const expires = (item: PendingReply) => expiryAt(lastArrival(item), item.priority)
const comparePaid = (a: PaidReply, b: PaidReply) => a.firstArrived - b.firstArrived || a.firstOrder - b.firstOrder
function describe(event: WorldEvent, id: string): ReplyItem {
  return { id, kind: viewerKind(event), nickname: event.nickname, text: event.text }
}

/** Owns waiting identities, candidate transfers, ranking and the transition to a playable reply. */
export class ReplyQueue {
  private items: PendingReply[] = []
  private pinned: PendingReply | null = null
  private recent: { eventId: string; row: ReplyStatus['recentPaid'][number] }[] = []
  paused = false

  constructor(
    private readonly metrics: Metrics,
    private readonly inputs: Pick<InputRegistry, 'seal' | 'release' | 'pack'>,
    private readonly viewers: Pick<ViewerHistory, 'at'>,
    private readonly revoked: (id: string) => boolean,
  ) {}

  get head(): PendingReply | null { return this.items[0] ?? null }
  get count(): number { return this.items.length }
  get nextExpiry(): number {
    return Math.min(...this.items.map(item => isChat(item) ? item.candidates.nextExpiry : expires(item)))
  }

  snapshot(active: Decision | null, busy: boolean): ReplyStatus {
    const now = performance.now()
    return {
      paused: this.paused, busy,
      current: active && active.kind !== 'idle' ? describe(active.selected, active.id) : null,
      waiting: this.items.map(d => ({
        ...describe(d.selected, d.id), pinned: d === this.pinned, remainingMs: Math.max(0, Math.ceil(expires(d) - now)),
      })),
      recentPaid: this.recent.map(entry => entry.row),
    }
  }

  settle(event: WorldEvent, outcome: PaidOutcome, alreadyRevoked = false): void {
    if (priority(event) >= 3) {
      this.inputs.seal(event)
      this.inputs.release(event)
    }
    if (!alreadyRevoked) this.recordOutcome(event, outcome)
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

  private compare = (a: PendingReply, b: PendingReply): number =>
    Number(isChat(a)) - Number(isChat(b)) || Number(b === this.pinned) - Number(a === this.pinned) ||
    b.rank - a.rank || (!isChat(a) && !isChat(b) ? comparePaid(a, b) : lastArrival(b) - lastArrival(a))

  private sort(): void { this.items.sort(this.compare) }

  find(id: string): PendingReply | undefined { return this.items.find(item => item.id === id) }

  setPaused(paused: boolean): void {
    if (paused !== this.paused)
      for (const item of this.items) this.metrics.traces.note(item.selected, paused ? 'paused' : 'resumed')
    this.paused = paused
  }

  pin(item: PendingReply, enabled: boolean): void {
    this.metrics.traces.note(item.selected, enabled ? 'pin' : 'unpin')
    if (enabled) this.pinned = item
    else if (this.pinned === item) this.pinned = null
    this.sort()
  }

  take(item: PendingReply): void {
    const index = this.items.indexOf(item)
    if (index < 0) throw new Error('decision no longer pending')
    this.items.splice(index, 1)
    if (this.pinned === item) this.pinned = null
  }

  discard(item: PendingReply, reason: DiscardReason): void {
    this.take(item)
    this.recordDiscard(item, reason)
  }

  private countDiscard(reason: DiscardReason, questions: number): void {
    this.metrics.count('drop.' + reason)
    this.metrics.count('queue.discarded_inputs', questions)
  }

  private recordDiscard(item: PendingReply, reason: DiscardReason): void {
    if (isChat(item)) {
      this.countDiscard(reason, item.candidates.groups().length)
      for (const event of item.candidates.events)
        this.metrics.traces.finish(event, reason === 'operator' ? 'cancelled' : reason)
      return
    }
    this.countDiscard(reason, 1 + item.peers.length)
    this.metrics.traces.note(item.selected, reason)
    this.settle(item.selected, reason === 'pending_expired' ? 'expired' : reason === 'operator' ? 'cancelled'
      : reason === 'llm_auth' ? 'failed' : 'overflow')
  }

  clear(reason: 'operator' | 'llm_auth'): void {
    for (const item of this.items.slice()) {
      if (reason === 'operator') this.metrics.traces.note(item.selected, 'clear')
      this.discard(item, reason)
    }
  }

  private finishPeers(groups: WorldEvent[][], selected: WorldEvent): void {
    for (const [first, ...rest] of groups) {
      const same = sameQuestion(first, selected)
      if (!same) this.metrics.traces.finish(first, 'peer', selected)
      for (const event of same ? [first, ...rest] : rest)
        if (event !== selected) this.metrics.traces.finish(event, 'compressed', same ? selected : first)
    }
  }

  refreshPeers(item: Decision, revoked = this.revoked): WorldEvent[] {
    item.peers = item.peers.map(group => group.filter(event => {
      if (!revoked(event.id)) return true
      this.metrics.traces.finish(event, 'revoked')
      return false
    })).filter(group => group.length)
    return item.peers.map(([event]) => event)
  }

  // The speaker and each peer keep their own discussion boundary. A paid
  // window has one peer clock, including after a merge or an unplayed retry.
  launch(item: PendingReply, selection: Selection, since: number): Decision {
    if (!isChat(item)) {
      this.inputs.seal(item.selected)
      if (item.arrived < since) item.peers = []
      return item
    }
    const { candidates, received, ...reply } = item
    this.finishPeers(rankedGroups(candidates.groups(), selection.rank), item.selected)
    const peers = rankedGroups(candidates.groups(since), selection.rank)
      .filter(([event]) => !sameQuestion(event, item.selected))
    return { ...reply, peers }
  }

  // Apply permanent exclusions before ranking, equally for a late window and
  // a waiting group. Count a question only when its last valid source expires.
  private prune(item: PendingReply, now: number, revoked: (id: string) => boolean): boolean {
    if (!isChat(item)) {
      this.refreshPeers(item, revoked)
      if (revoked(item.selected.id)) this.settle(item.selected, 'revoked')
      else if (expires(item) <= now) this.recordDiscard(item, 'pending_expired')
      else return true
      return false
    }
    const { candidates } = item
    for (const group of candidates.groups()) {
      let expired = false
      for (const event of group) {
        const withdrawn = revoked(event.id)
        if (!withdrawn && !candidates.expired(event, now)) continue
        candidates.remove(event)
        this.metrics.traces.finish(event, withdrawn ? 'revoked' : 'pending_expired')
        if (!withdrawn) expired = true
      }
      if (expired && !group.some(event => candidates.has(event))) this.countDiscard('pending_expired', 1)
    }
    return candidates.events.length > 0
  }

  private pick(item: ChatReply, score: Selection['automatic']): ChatReply | null {
    const next = item.candidates.pick(item.id, score)
    if (next && next.selected !== item.selected) this.metrics.traces.note(next.selected, 'selected')
    return next
  }

  // Rank-only changes keep the waiting identity and its trace. A replacement
  // cannot inherit an operator pin or an id already visible to the operator.
  private update(item: ChatReply, next: ChatReply): ChatReply {
    if (next.selected === item.selected) {
      item.rank = next.rank
      return item
    }
    this.take(item)
    const replacement = { ...next, id: randomUUID() }
    this.insert(replacement)
    return replacement
  }

  refresh(now: number, activeUid?: string | null, operatorId?: string): Selection {
    return this.reconcile(now, activeUid, this.revoked, operatorId)
  }

  private reconcile(now: number, activeUid: string | null | undefined, revoked: (id: string) => boolean, operatorId?: string) {
    const selection = this.viewers.at(now, activeUid)
    for (const item of this.items.slice()) {
      if (!this.prune(item, now, revoked)) this.take(item)
      else if (isChat(item)) this.rerank(item, selection, operatorId)
    }
    this.sort()
    return selection
  }

  private rerank(item: ChatReply, selection: Selection, operatorId?: string): void {
    // An operator targets the displayed speaker. Only permanent removal
    // invalidates that target, even if a newly acquired reserve scores higher.
    if ((item === this.pinned || item.id === operatorId) && item.candidates.has(item.selected)) {
      item.rank = selection.rank(item.selected)
      return
    }
    const next = this.pick(item, selection.rank)
    if (next) this.update(item, next)
    else this.take(item)
  }

  revoke(ids: Set<string>, now: number, activeUid?: string | null) {
    const matches = (id: string) => ids.has(normalizeEventId(id))
    const removed = new Set(this.items.filter(item => matches(item.selected.id)).map(item => normalizeEventId(item.selected.id)))
    for (const { eventId, row } of this.recent) {
      if (!ids.has(eventId) || row.outcome === 'revoked') continue
      // An expiry callback may have won the race with the deletion frame.
      removed.add(eventId)
      this.metrics.traces.finish(row.id, 'revoked')
      row.outcome = 'revoked'
      row.text = row.nickname = ''
    }
    const selection = this.reconcile(now, activeUid, id => matches(id) || this.revoked(id))
    return { removed: removed.size, selection }
  }

  private automatic(item: PendingReply, selection: Selection): PendingReply | null {
    return !isChat(item) || this.pinned === item ? item : item.candidates.pick(item.id, selection.automatic)
  }

  // Project before sorting: a non-head group can supply a newer eligible
  // speaker. Unchosen projections never acquire an ID, a pin or a trace.
  next(selection: Selection): PendingReply | null {
    const ranked = this.items.map(item => ({ item, ready: this.automatic(item, selection) }))
      .sort((a, b) => this.compare(a.ready ?? a.item, b.ready ?? b.item))
    for (const { item, ready } of ranked) {
      if (!ready) {
        this.discard(item, 'recent_viewer')
        continue
      }
      let next = item
      if (isChat(item) && isChat(ready) && ready.selected !== item.selected) {
        this.metrics.traces.note(ready.selected, 'selected')
        next = this.update(item, ready)
      }
      this.metrics.traces.note(next.selected, 'dequeued')
      this.take(next)
      return next
    }
    return null
  }

  private insert(item: PendingReply): void {
    this.metrics.traces.link(item.selected, item.id)
    this.metrics.traces.note(item.selected, 'queued')
    if (this.paused) this.metrics.traces.note(item.selected, 'paused')
    this.items.push(item)
    this.sort()
  }

  private mergePaid(decision: PaidReply): PaidReply | null {
    // Iterate in FIFO order even if the operator has pinned a later group.
    const gifts = this.items.filter((item): item is PaidReply => !isChat(item) && item.selected.tags.includes('gift')).sort(comparePaid)
    for (const item of gifts) {
      const earlier = comparePaid(decision, item) < 0
      const age = decision.lastArrived - item.lastArrived
      const older = age < 0 || (age === 0 && earlier)
      const packed = this.inputs.pack(item.selected, decision.selected, older)
      if (!packed) continue
      if (earlier) item.firstOrder = decision.firstOrder
      item.selected = packed.merged
      item.firstArrived = Math.min(item.firstArrived, decision.firstArrived)
      if (!older) {
        item.arrived = decision.arrived
        item.lastArrived = packed.lastMerged ?? decision.lastArrived
        item.decidedAt = decision.decidedAt
        item.peers = decision.peers
      }
      this.metrics.count('queue.gift_merged')
      this.sort()
      if (!packed.remainder) return null
      decision = {
        ...decision, selected: packed.remainder, peers: [],
        firstArrived: packed.firstRemaining.received, firstOrder: packed.firstRemaining.order,
      }
    }
    this.inputs.seal(decision.selected)
    return decision
  }

  // A viewer may update their message and a question may move to a new
  // window. Resolve ownership for the whole batch before replacing speakers.
  private transfer(incoming: WorldEvent[], target: ChatReply | null, selection: Selection, winner?: WorldEvent): void {
    const updated = (event: WorldEvent) => incoming.some(next => sameViewer(event, next))
    const chats = this.items.filter(isChat)
    const owners = new Map(chats.filter(item => !updated(item.selected) &&
      !(winner && sameQuestion(item.selected, winner))).map(item => [item.selected.text, item]))
    for (const item of chats) {
      const { candidates } = item
      for (const event of candidates.events) {
        if (!updated(event)) {
          if (!target || owners.has(event.text) || !incoming.some(next => sameQuestion(event, next))) continue
          if (candidates.transfer(event, target.candidates)) continue
        }
        candidates.remove(event)
        this.metrics.traces.finish(event, 'pending_replaced')
        if (event === item.selected) this.countDiscard('pending_replaced', 1)
      }
    }
    if (target) for (const event of incoming) {
      const owner = owners.get(event.text)
      if (!owner || target.candidates.transfer(event, owner.candidates)) continue
      target.candidates.remove(event)
      this.metrics.traces.finish(event, 'compressed', owner.selected)
    }
    // A transferred reserve can outrank a surviving speaker in either
    // direction. Re-elect before competing for capacity or preemption.
    for (const item of chats) this.rerank(item, selection)
  }

  private mergeChat(item: ChatReply, selection: Selection): ChatReply | null {
    const chats = this.items.filter(isChat)
    if (!chats.length) return item
    const { candidates } = item
    const waiting = chats.flatMap(chat => chat.candidates.events)
    const protectedBy = (owner: ChatReply, event: WorldEvent) =>
      owner === this.pinned || owner.rank > selection.rank(event)
    const protectedQuestion = (event: WorldEvent) =>
      chats.some(chat => sameQuestion(chat.selected, event) && protectedBy(chat, event))
    const fresh = chats.some(chat => chat.rank >= 0)
    const size = candidates.groups().length
    // A protected viewer cannot be replaced. A different viewer asking the
    // protected question is still a reserve, even with no other speaker.
    for (const event of candidates.events) {
      if (!waiting.some(previous => strongerMessage(previous, event)) &&
          !chats.some(chat => sameViewer(chat.selected, event) && protectedBy(chat, event))) continue
      candidates.remove(event)
      this.metrics.traces.finish(event, 'pending_lower_priority')
    }
    const winner = candidates.pick(item.id, event => {
      const score = selection.rank(event)
      return protectedQuestion(event) || (fresh && score === recentViewerRank) ? null : score
    })
    if (winner) {
      this.transfer(candidates.events, item, selection, winner.selected)
      return this.pick(item, selection.rank)
    }

    const reserves = candidates.events.filter(protectedQuestion)
    if (reserves.length) this.transfer(reserves, item, selection)
    for (const event of candidates.events) this.metrics.traces.finish(event, 'pending_lower_priority')
    const discarded = size - new Set(reserves.map(event => event.text)).size
    if (discarded) this.countDiscard('pending_lower_priority', discarded)
    return null
  }

  private enqueue(item: PendingReply, selection: Selection): boolean {
    let admitted: PendingReply | null
    if (isChat(item)) {
      admitted = this.mergeChat(item, selection)
      if (!admitted) return false
    } else {
      this.transfer([item.selected], null, selection)
      admitted = this.mergePaid(item)
      if (!admitted) return true
    }
    this.insert(admitted)
    if (this.items.length <= replyLimits.pending && this.items.filter(isChat).length <= replyLimits.chats) return true
    const last = this.items[this.items.length - 1]
    this.discard(last, isChat(item) && last !== admitted ? 'pending_replaced' : 'pending_lower_priority')
    return last !== admitted || (!isChat(item) && item !== admitted)
  }

  private admitWindow(batch: PendingReply[], selection: Selection): PendingReply[] {
    const live: PendingReply[] = []
    for (const item of batch) {
      if (!isChat(item)) this.finishPeers(item.peers, item.selected)
      if (this.prune(item, selection.now, this.revoked))
        live.push(isChat(item) ? this.pick(item, selection.rank)! : item)
    }
    return live
  }

  // Preempt once for the whole admitted batch. An invalid primary cannot
  // mask an accepted sibling, including a partial gift merge at capacity.
  receive(batch: PendingReply[], mode: WindowMode, selection: Selection) {
    const live = this.admitWindow(batch, selection)
    if (mode === 'llm_auth' || mode === 'shutdown') {
      if (mode === 'llm_auth' && live.length) this.metrics.count('drop.llm_auth')
      for (const item of live) {
        if (mode === 'llm_auth') this.metrics.traces.note(item.selected, 'llm_auth')
        if (isChat(item)) this.finishPeers(item.candidates.groups(), item.selected)
        this.settle(item.selected, mode === 'llm_auth' ? 'failed' : 'cancelled')
      }
      return { ready: null, admitted: false }
    }

    const direct = mode === 'start' ? live.shift() : undefined
    const ready = direct ? this.automatic(direct, selection) : null
    if (direct && !ready) {
      this.metrics.count('drop.recent_viewer')
      if (isChat(direct)) this.finishPeers(direct.candidates.groups(), direct.selected)
      this.metrics.traces.finish(direct.selected, 'recent_viewer')
    }
    if (ready && ready.selected !== direct?.selected) this.metrics.traces.note(ready.selected, 'selected')
    let admitted = false
    for (const item of live) if (this.enqueue(item, selection)) admitted = true
    return { ready, admitted }
  }

  requeue(decision: Decision, selection: Selection): void {
    if (decision.kind !== 'paid') throw new Error('Only unplayed paid replies can retry')
    if (this.prune(decision, selection.now, this.revoked)) this.enqueue({ ...decision, id: randomUUID() }, selection)
  }
}
