import { initial, replyLimits, type WorldEvent } from '../contracts/index'

const tagPriority = { chat: 0, free_gift: 0, keyword: 1, mention: 2, gift: 3, guard: 4, sc: 5 }
export const priority = (event: WorldEvent): number =>
  event.tags.reduce((rank, tag) => Math.max(rank, tagPriority[tag]), 0)
export const recentViewerRank = -1
export const selectionRank = (event: WorldEvent): number =>
  event.tags.includes('free_gift') ? recentViewerRank - 1 : priority(event)
export const sameViewer = (a: WorldEvent, b: WorldEvent) => a.uid !== null && a.uid === b.uid
export const strongerMessage = (previous: WorldEvent, incoming: WorldEvent) =>
  sameViewer(previous, incoming) && selectionRank(previous) > selectionRank(incoming)
export const sameQuestion = (a: WorldEvent, b: WorldEvent) => a.text === b.text && priority(a) < 3 && priority(b) < 3
export const expiryAt = (arrived: number, rank: number) => arrived + (rank >= 3 ? replyLimits.paidMs : replyLimits.chatMs)

type Score = (event: WorldEvent) => number | null
export type Selection = ReturnType<ViewerHistory['at']>

export class ViewerHistory {
  private readonly replied = new Map<string, number>()

  markReplied(event: WorldEvent, now: number): void {
    if (event.uid === null) return
    this.replied.delete(event.uid)
    this.replied.set(event.uid, now)
    if (this.replied.size > initial.profileLimit) this.replied.delete(this.replied.keys().next().value!)
  }

  cooling(uid: string | null, now: number): boolean {
    return uid !== null && now - (this.replied.get(uid) ?? -Infinity) < initial.viewerCooldownMs
  }

  // Occupying a turn affects competition for space. Only settlement starts a cooldown.
  at(now: number, activeUid?: string | null) {
    const rank = (event: WorldEvent) => {
      const base = selectionRank(event)
      const uid = event.uid
      return base === 0 && uid !== null &&
        (uid === activeUid || now - (this.replied.get(uid) ?? -Infinity) < initial.dedupMs) ? recentViewerRank : base
    }
    const automatic: Score = event => priority(event) === 0 && this.cooling(event.uid, now) ? null : rank(event)
    return { now, rank, automatic }
  }
}

interface Reply {
  id: string
  selected: WorldEvent
  arrived: number
  decidedAt: number
  priority: number
  rank: number
}

export interface ChatReply extends Reply {
  kind: 'chat'
  candidates: ChatCandidates
  received: number
}

export interface PaidReply extends Reply {
  kind: 'paid'
  peers: WorldEvent[][]
  firstArrived: number
  firstOrder: number
  lastArrived: number
}

export type PendingReply = ChatReply | PaidReply
export const isChat = (item: PendingReply): item is ChatReply => item.kind === 'chat'

// A launched reply carries only its final question groups. No mutable candidate set survives.
export type Decision = PaidReply | (Reply & { kind: 'chat' | 'idle'; peers: WorldEvent[][] })

type Origin = { slot: number; received: number; windowAt: number; decidedAt: number }

// A newer person wins a tie within one question. Between questions the
// first source to reach the winning rank sets the order.
export function chatRanking(rank: (event: WorldEvent) => number, order: (event: WorldEvent) => number) {
  const bySpeaker = (a: WorldEvent, b: WorldEvent) => rank(b) - rank(a) || order(b) - order(a)
  const firstAt = (events: WorldEvent[], level: number) => {
    let first = Infinity
    for (const event of events) if (rank(event) === level) first = Math.min(first, order(event))
    return first
  }
  const compareGroups = (a: WorldEvent[], b: WorldEvent[]) => {
    const level = Math.max(...a.map(rank))
    return Math.max(...b.map(rank)) - level || firstAt(a, level) - firstAt(b, level)
  }
  return { bySpeaker, firstAt, compareGroups }
}

export function rankedGroups(groups: readonly WorldEvent[][], rank: Score) {
  const compare = (a: WorldEvent, b: WorldEvent) => (rank(b) ?? Number.MIN_SAFE_INTEGER) - (rank(a) ?? Number.MIN_SAFE_INTEGER)
  return groups.map(group => group.toSorted(compare)).sort(([a], [b]) => compare(a, b))
}

// A question owns one stable slot. A transfer changes only the slot, never the clocks.
// Peers are derived on consumption, including for pinned and manually chosen speakers.
export class ChatCandidates {
  private readonly origins = new Map<WorldEvent, Origin>()

  constructor(slots: WorldEvent[][], received: WeakMap<WorldEvent, number>, windowAt: number, decidedAt: number) {
    for (const [slot, events] of slots.entries()) for (const event of events)
      this.origins.set(event, { slot, received: received.get(event)!, windowAt, decidedAt })
  }

  get events() { return [...this.origins.keys()] }
  get nextExpiry() {
    let next = Infinity
    for (const { received } of this.origins.values()) next = Math.min(next, expiryAt(received, 0))
    return next
  }

  has(event: WorldEvent): boolean { return this.origins.has(event) }
  remove(event: WorldEvent): void { this.origins.delete(event) }
  expired(event: WorldEvent, now: number): boolean { return expiryAt(this.origins.get(event)!.received, 0) <= now }

  transfer(event: WorldEvent, target: ChatCandidates): boolean {
    const peers = target.events
    const group = peers.filter(peer => sameQuestion(event, peer))
    if (!group.length || group.length >= initial.windowSize || peers.some(peer => sameViewer(peer, event))) return false
    target.origins.set(event, { ...this.origins.get(event)!, slot: target.origins.get(group[0])!.slot })
    this.remove(event)
    return true
  }

  groups(since = -Infinity): WorldEvent[][] {
    const groups: WorldEvent[][] = []
    for (const [event, { slot, windowAt }] of this.origins)
      if (windowAt >= since) (groups[slot] ??= []).push(event)
    return groups.filter(group => group.length)
  }

  pick(id: string, score: Score): ChatReply | null {
    const selected = rankedGroups(this.groups(), score)[0]?.[0]
    if (!selected) return null
    const rank = score(selected)
    if (rank === null) return null
    const { windowAt, received, decidedAt } = this.origins.get(selected)!
    return { kind: 'chat', id, selected, candidates: this, priority: priority(selected), rank, arrived: windowAt, received, decidedAt }
  }
}
