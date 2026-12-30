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
    // A failed window preview only needs the next relevant clock boundary.
    const nextChange = (event: WorldEvent) => {
      if (event.uid === null || priority(event) !== 0) return Infinity
      const last = this.replied.get(event.uid) ?? -Infinity
      if (now < last + initial.viewerCooldownMs) return last + initial.viewerCooldownMs
      return now < last + initial.dedupMs ? last + initial.dedupMs : Infinity
    }
    return { now, rank, automatic, nextChange }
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
  candidates: ChatCandidates
  firstArrived: number
  windowOrder: number
  firstOrder: number
  lastArrived: number
}

export type PendingReply = ChatReply | PaidReply
export const isChat = (item: PendingReply): item is ChatReply => item.kind === 'chat'

// A launched reply carries only its final question groups. No mutable candidate set survives.
export type Decision = ((Omit<PaidReply, 'candidates'> & { peerWindow: PeerWindow }) | (Reply & { kind: 'chat' | 'idle' })) & { peers: WorldEvent[][] }

type Origin = { slot: number; windowOrder: number; received: number; windowAt: number; decidedAt: number }

type PeerWindow = Readonly<Pick<Origin, 'windowAt' | 'decidedAt' | 'windowOrder'>>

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

// A question owns one stable slot. A transfer changes only the slot, never the clocks.
// Peers are derived on consumption, including for pinned and manually chosen speakers.
export class ChatCandidates {
  private constructor(private readonly origins: Map<WorldEvent, Origin>) {}

  // Re-group the same input identities. A seat change must not restart
  // a peer's arrival, window or discussion clock.
  static regroup(groups: WorldEvent[][], sources: ChatCandidates[]) {
    const origins = new Map<WorldEvent, Origin>()
    for (const [slot, group] of groups.entries()) for (const e of group) {
      const source = sources.find(group => group.has(e))
      if (!source) throw new Error('Missing chat origin')
      origins.set(e, { ...source.origins.get(e)!, slot })
    }
    return new ChatCandidates(origins)
  }

  static from(slots: WorldEvent[][], arrivals: WeakMap<WorldEvent, { received: number }>, windowAt: number, decidedAt: number, windowOrder: number) {
    const origins = new Map<WorldEvent, Origin>()
    for (const [slot, events] of slots.entries()) for (const event of events)
      origins.set(event, { slot, received: arrivals.get(event)!.received, windowAt, decidedAt, windowOrder })
    return new ChatCandidates(origins)
  }

  get events() { return [...this.origins.keys()] }
  get nextExpiry() {
    let next = Infinity
    for (const { received } of this.origins.values()) next = Math.min(next, expiryAt(received, 0))
    return next
  }

  // A paid reply carries a single peer window. Its gift may be newer.
  peerWindow(fallback: PaidReply): PeerWindow {
    const first = this.origins.values().next().value
    return {
      windowAt: first?.windowAt ?? fallback.arrived, decidedAt: first?.decidedAt ?? fallback.decidedAt,
      windowOrder: first?.windowOrder ?? fallback.windowOrder,
    }
  }

  has(event: WorldEvent): boolean { return this.origins.has(event) }
  remove(event: WorldEvent): void { this.origins.delete(event) }
  expired(event: WorldEvent, now: number): boolean { return expiryAt(this.origins.get(event)!.received, 0) <= now }

  groups(since = -Infinity): WorldEvent[][] {
    const groups: WorldEvent[][] = []
    for (const [event, { slot, windowAt }] of this.origins)
      if (windowAt >= since) (groups[slot] ??= []).push(event)
    return groups.filter(group => group.length)
  }

  reply(selected: WorldEvent, rank: number, id: string): ChatReply {
    const { windowAt, received, decidedAt } = this.origins.get(selected)!
    return { kind: 'chat', id, selected, candidates: this, priority: priority(selected), rank, arrived: windowAt, received, decidedAt }
  }
}
