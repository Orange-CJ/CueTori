import { initial, replyLimits, type WorldEvent } from '../contracts/index'
import { chatRanking, recentViewerRank, selectionRank, strongerMessage, type Selection } from './ReplyCandidates'

type Event = WorldEvent
type Source = string | Event
const source = (event: Event): Source => event.uid ?? event
const limit = initial.windowSize

export interface ChatSlot {
  selected: Event
  events: readonly Event[]
}

export interface ChatSnapshot {
  slots: readonly ChatSlot[]
  incoming: readonly Event[]
  order: (event: Event) => number
  selection: Selection
  capacity: number
  pinned?: Event
  manual?: Event
  paidPeers?: boolean
  paidSources?: readonly Event[]
  automatic?: boolean
}

export interface Placement {
  selected: Event
  groups: Event[][]
}

interface Question {
  text: string
  home?: ChatSlot
  owner?: ChatSlot
  old: Event[]
  votes: Event[]
  members: Event[]
}

const groupBy = <K>(events: readonly Event[], key: (event: Event) => K) => {
  const groups = new Map<K, Event[]>()
  for (const event of events) {
    const k = key(event)
    const group = groups.get(k)
    if (group) group.push(event)
    else groups.set(k, [event])
  }
  return groups
}

export function retainSources(events: readonly Event[], pin: Event | undefined, rank: Selection['rank'],
  compare: (a: Event, b: Event) => number, protect: boolean): Event[] {
  const sorted = events.toSorted(compare)
  if (sorted.length <= limit) return sorted
  const keep = new Set<Event>()
  if (pin && sorted.includes(pin)) keep.add(pin)
  if (protect && sorted.some(e => rank(e) === recentViewerRank) && !(keep.size && rank(pin!) >= 0)) {
    const support = sorted.find(e => rank(e) >= 0)
    if (support) keep.add(support)
  }
  for (const event of sorted) {
    if (keep.size === limit) break
    keep.add(event)
  }
  return sorted.filter(e => keep.has(e))
}

// Follow at most three incumbent speakers. A chain entering a cycle
// does not give its first speaker a right to an independent position.
function closedExchange(slots: readonly ChatSlot[], questions: Map<string, ChatSlot>,
  votes: Map<Source, Event>, pin?: Event) {
  const moves = new Map<ChatSlot, Event>()
  for (const start of slots) {
    const path = new Map<ChatSlot, Event>()
    let at: ChatSlot | undefined = start
    while (at && !path.has(at) && at.selected !== pin) {
      const speaker: Event = at.selected
      const vote = votes.get(source(speaker))
      if (!at.events.includes(speaker) || !vote || vote.text === speaker.text || selectionRank(speaker) !== 0 || selectionRank(vote) !== 0) break
      path.set(at, vote)
      at = questions.get(vote.text)
    }
    if (at !== start || path.size < 2) continue
    for (const vote of path.values()) moves.set(questions.get(vote.text)!, vote)
    break
  }
  return moves
}

// Settle intent before seating. Only already committed, independent supporters
// can prove that this subject cannot fit. A later defeat never exposes a draft.
function decideIntents(snapshot: ChatSnapshot, owners: Map<Source, Event>, compare: (a: Event, b: Event) => number) {
  const { incoming, pinned, manual, selection } = snapshot
  const intents = new Map<Source, Event>()
  const covered = new Map<Event, Event>()
  const gifts = new Map<Event, Event>()
  const witnesses = new Map<string, Event[]>()
  if (!snapshot.paidPeers && pinned && owners.get(source(pinned)) === pinned) witnesses.set(pinned.text, [pinned])
  for (const e of incoming.toSorted(compare)) {
    const id = source(e)
    const prior = owners.get(id)
    if (prior && (prior === pinned || prior === manual || strongerMessage(prior, e))) continue
    const vote = intents.get(id)
    if (vote) {
      if (vote.text === e.text && selectionRank(e) < recentViewerRank && !gifts.has(vote)) gifts.set(vote, e)
      covered.set(e, vote)
      continue
    }
    const fixed = witnesses.get(e.text) ?? []
    if (fixed.length === limit) {
      covered.set(e, fixed[0])
      continue
    }
    intents.set(id, e)
    if (!prior && selection.rank(e) >= 0) {
      fixed.push(e)
      witnesses.set(e.text, fixed)
    }
  }
  return { intents, covered, gifts }
}

type Position = {
  slot?: ChatSlot
  selected: Event
  main: Question
  groups: Map<string, Event[]>
}

export function allocateChat(snapshot: ChatSnapshot) {
  const { slots, pinned, manual, order, selection, capacity, automatic, paidPeers } = snapshot
  const { rank } = selection
  const score = (e: Event) => automatic && e !== pinned ? selection.automatic(e) ?? -Infinity : rank(e)
  const bySource = (a: Event, b: Event) => selectionRank(b) - selectionRank(a) || order(b) - order(a)
  const { bySpeaker, firstAt } = chatRanking(score, order)
  const peerOrder = chatRanking(rank, order)
  const old = new Map<Source, Event>()
  for (const slot of slots) for (const e of slot.events) old.set(source(e), e)
  const owners = new Map(old)
  for (const e of snapshot.paidSources ?? []) owners.set(source(e), e)
  const { intents, covered, gifts } = decideIntents(snapshot, owners, bySource)
  const primary = slots.flatMap(({ selected }) => {
    const id = source(selected)
    const vote = intents.get(id)
    return old.get(id) === selected && vote ? [vote] : []
  }).sort(bySource)
  const retain = (events: Event[], protect: boolean) => retainSources(events, pinned, rank, bySource, protect)
  let projections = 0

  function project(votes: Map<Source, Event>, contested: boolean, exchange: Map<ChatSlot, Event>) {
    projections++
    const questions = new Map<string, Question>()
    const question = (text: string): Question => {
      let q = questions.get(text)
      if (!q) {
        q = { text, old: [], votes: [], members: [] }
        questions.set(text, q)
      }
      return q
    }
    const attached: Event[][] = []
    const moving = new Set(primary.filter(e => votes.has(source(e))).map(source))
    if (paidPeers) {
      for (const group of groupBy([...votes.values()], e => e.text).values())
        attached.push(retain(group, false).sort(peerOrder.bySpeaker))
      attached.sort(peerOrder.compareGroups)
      attached.splice(limit - 1)
      for (const e of attached.flat()) moving.add(source(e))
    }
    // Only the requested incumbent moves are unconditional. Everyone else
    // keeps their original source until their destination actually takes them.
    for (const slot of slots) {
      if (slot.events.some(e => e.text === slot.selected.text)) question(slot.selected.text).owner = slot
      for (const e of slot.events) {
        const id = source(e)
        if (moving.has(id)) continue
        const q = question(e.text)
        q.old.push(e)
        q.home = slot
      }
    }
    if (!paidPeers) for (const e of votes.values()) question(e.text).votes.push(e)
    const rejected = new Set<Event>()
    const independent = (e: Event) => score(e) !== -Infinity && (!contested || rank(e) !== recentViewerRank)
    const reusable = new Map<Source, ChatSlot>()
    for (const slot of slots) {
      const uid = source(slot.selected)
      const move = votes.get(uid)
      if (paidPeers || !move || !moving.has(uid) || selectionRank(slot.selected) !== 0 || selectionRank(move) !== 0) continue
      if (slot.events.some(e => !moving.has(source(e)) && independent(e))) continue
      const target = question(move.text)
      if (!target.owner || target.owner === slot) reusable.set(uid, slot)
    }
    const allowed = (e: Event, incumbent?: Event) => independent(e) ||
      (score(e) !== -Infinity && (e === incumbent || reusable.has(source(e))))
    const protectedBy = (q: Question) => q.owner && q.members.includes(q.owner.selected) &&
      (q.owner.selected === pinned || q.owner.selected === manual)
    const best = (members: Event[], incumbent?: Event) => {
      let winner: Event | undefined
      for (const e of members) {
        if (!allowed(e, incumbent)) continue
        if (!winner || score(e) > score(winner) || (score(e) === score(winner) &&
          (e === incumbent || (winner !== incumbent && order(e) > order(winner))))) winner = e
      }
      return winner
    }
    const canFollow = (e: Event, selected: Event) =>
      e === selected || !contested || rank(e) !== recentViewerRank || rank(selected) >= 0
    // Keep both origins of a free gift and a demoted chat until the role
    // is known. Never qualify a follower by borrowing a different seat.
    const alternative = (e: Event) => {
      const gift = gifts.get(e)
      if (gift) return gift
      const prior = old.get(source(e))
      return prior?.text === e.text && selectionRank(prior) < recentViewerRank ? prior : undefined
    }
    const followers = (events: Event[], selected: Event) => {
      const eligible: Event[] = []
      for (const e of events) {
        if (canFollow(e, selected)) eligible.push(e)
        else {
          const gift = alternative(e)
          if (gift) eligible.push(gift)
          else rejected.add(e)
        }
      }
      return eligible
    }
    const raw = (q: Question) => q.old.filter(e => paidPeers || votes.get(source(e))?.text !== q.text).concat(q.votes)
    for (const q of questions.values()) {
      const all = raw(q)
      const anchor = q.owner?.selected
      const lead = anchor && (anchor === pinned || anchor === manual) && q.old.includes(anchor)
        ? anchor : best(all, anchor)
      const options = lead ? followers(all, lead) : all.map(e => !allowed(e) ? alternative(e) ?? e : e)
      q.members = retain(options, contested)
    }
    // An incumbent can still hold its own seat when it could not win a new one.
    const originalLead = (q: Question, members: Event[]) =>
      best(members.filter(e => q.old.includes(e)), q.owner?.selected)
    const fill = new Set<Question>()
    for (const slot of slots) {
      const move = votes.get(source(slot.selected))
      if (paidPeers || !move || move.text === slot.selected.text || !slot.events.includes(slot.selected)) continue
      const target = question(move.text)
      if (target.owner && target.members.includes(move) && originalLead(target, target.members))
        fill.add(question(slot.selected.text))
    }
    // The owner's move grants the seat its right to a same-topic replacement.
    // Replacing a temporary speaker does not undo that move.
    const successor = (q: Question, members: Event[], continuing = false) => {
      const prior = originalLead(q, members)
      if (!prior && !continuing && !fill.has(q)) return
      const lead = best(members, q.owner?.selected)
      return prior && lead && score(prior) === score(lead) ? prior : lead
    }
    const topics: { q: Question; lead: Event; first: number }[] = []
    if (!paidPeers) for (const q of questions.values()) {
      if (!q.votes.length || protectedBy(q) || fill.has(q) || (q.owner && exchange.has(q.owner))) continue
      const lead = best(q.members)
      if (!lead) continue
      // A soft follow-up cannot draw a peer away from a qualified host.
      // If that host is itself demoted, the peer can supply the new lead.
      const canTransfer = !q.owner && q.home && rank(q.home.selected) < 0
      const eligible = q.members.filter(e => !q.old.includes(e) &&
        (allowed(e) || (canTransfer && canFollow(e, lead))))
      if (!eligible.length || (q.owner && q.old.some(e => q.members.includes(e) &&
          allowed(e, q.owner?.selected) && eligible.every(v => score(v) < score(e))))) continue
      const first = firstAt(eligible, score(lead))
      topics.push({ q, lead, first: first === Infinity ? Math.min(...eligible.map(order)) : first })
    }
    topics.sort((a, b) => score(b.lead) - score(a.lead) || a.first - b.first)

    const compareSeats = (a: Event, b: Event) => Number(b === pinned) - Number(a === pinned) || bySpeaker(a, b)
    const chairs = new Map<ChatSlot | undefined, Question>()
    const speaker = new Map<Question, Event>()
    for (const slot of slots) {
      const q = question(slot.selected.text)
      const swap = exchange.get(slot)
      const incumbent = slot.selected
      // A full same-text refresh can squeeze the old representative
      // without vacating the seat. A real departure needs old support.
      const staying = old.get(source(incumbent)) === incumbent &&
        (!moving.has(source(incumbent)) || (!paidPeers && votes.get(source(incumbent))?.text === q.text))
      let lead = protectedBy(q) ? incumbent : successor(q, q.members, staying || !!swap)
      if (swap && (!q.members.includes(swap) || !independent(swap))) return
      if (swap && lead && score(lead) === score(swap)) lead = swap
      if (!lead || q.owner !== slot) continue
      speaker.set(q, lead)
      chairs.set(slot, q)
    }
    // A reserve moving to the winning topic may leave a stronger successor.
    // Compare against that successor before granting the move. Only the
    // candidate's own prior seat can change in this comparison.
    const destination = (q: Question, lead: Event) => q.owner ?? reusable.get(source(lead))
    const winner = capacity > 0 ? topics.find(({ q, lead }) => {
      const target = destination(q, lead)
      const id = source(lead)
      let ahead = 0
      for (const [slot, other] of chairs) {
        if (slot === target) continue
        const current = speaker.get(other)!
        const rival = source(current) === id
          ? successor(other, other.members.filter(e => source(e) !== id))
          : current
        if (rival && compareSeats(rival, lead) < 0) ahead++
      }
      return ahead < capacity
    }) : undefined
    if (winner) {
      chairs.set(destination(winner.q, winner.lead), winner.q)
      speaker.set(winner.q, winner.lead)
    }

    // A reserve elected on a new topic cannot backfill the old one too.
    const transfers = new Set([...chairs.values()].map(q => speaker.get(q)!).filter(e => e !== old.get(source(e))).map(source))
    for (const [slot, q] of chairs) {
      const e = speaker.get(q)!
      if (e !== old.get(source(e)) || !transfers.has(source(e))) continue
      const remaining = q.members.filter(v => !transfers.has(source(v)))
      const next = successor(q, remaining)
      if (next) speaker.set(q, next)
      else chairs.delete(slot)
    }

    // Promote an original peer only after the previous primary is gone.
    // An automatic cooldown on one seat must not discard it as a side
    // effect of launching another seat.
    const positions: Position[] = []
    const cooling: Position[] = []
    const primaryTopics = new Set(chairs.values())
    const hasSupport = (q: Question) => q.old.some(e => q.members.includes(e) && !transfers.has(source(e)))
    const nominated = new Map([...chairs].map(([slot, q]) => [source(speaker.get(q)!), slot]))
    for (const slot of [...slots, undefined]) {
      let main = chairs.get(slot)
      if (slot && (!main || (!main.members.includes(slot.selected) && score(speaker.get(main)!) < 0))) {
        const candidates = slot.events.flatMap(e => {
          const q = questions.get(e.text)
          return q?.home === slot && q.owner !== slot && q.old[0] === e && !primaryTopics.has(q) && hasSupport(q) ? q.members : []
        })
        const next = best(candidates.filter(e => !nominated.has(source(e)) || nominated.get(source(e)) === slot))
        if (next && (!main || score(next) > score(speaker.get(main)!))) {
          main = question(next.text)
          speaker.set(main, next)
        }
      }
      if (main) positions.push({ slot, selected: speaker.get(main)!, main, groups: new Map() })
      else if (automatic && slot) {
        // When expiry and resume coincide the old speaker can already be
        // gone. Keep a legal waiting successor until this slot is called.
        const standby = slot.events.filter(e => score(e) === -Infinity &&
          !moving.has(source(e)) && !nominated.has(source(e)) && !primaryTopics.has(question(e.text)) &&
          (e === slot.selected || !contested || rank(e) !== recentViewerRank))
        const selected = standby.includes(slot.selected) ? slot.selected
          : standby.sort((a, b) => Number(b.text === slot.selected.text) - Number(a.text === slot.selected.text) ||
            peerOrder.bySpeaker(a, b))[0]
        if (selected) cooling.push({ slot, selected, main: question(selected.text), groups: new Map() })
      }
    }
    positions.sort((a, b) => compareSeats(a.selected, b.selected))
    const seats = positions.slice(0, capacity)
    if (seats.some(s => score(s.selected) >= 0) !== contested) return
    if ([...exchange.values()].some(e => !seats.some(row => row.selected === e))) return
    const receiver = winner && seats.find(s => s.selected === winner.lead)
    if (seats.length) seats.push(...cooling.slice(0, capacity - seats.length))

    // Install independent positions, then existing peer groups. A transfer
    // touches only its old group and the exact receiver, never a second plan.
    const moved = new Set<Source>()
    const resident = new Map<Source, { seat: Position; event: Event }>()
    const leads = new Map(seats.map(s => [source(s.selected), s.selected]))
    const available = (e: Event) => {
      const lead = leads.get(source(e))
      return !lead || lead === e || lead === alternative(e)
    }
    // Keep the eligible overflow for this exact receiver. A later vacancy
    // can take another source, but cannot reopen a move from a different topic.
    const overflow = new Map<string, Event[]>()
    const admitGroup = (choices: Event[], selected: Event, protect: boolean) => {
      const eligible = followers(choices, selected)
      const rows = retain(eligible, protect)
      if (eligible.length > limit) {
        const text = rows[0].text
        const reserves = eligible.filter(e => {
          const prior = old.get(source(e))
          return (!prior || prior.text === text) && !rows.includes(e)
        })
        overflow.set(text, reserves.sort(bySource).reverse())
      }
      return rows
    }
    const install = (seat: Position, rows: Event[]) => {
      seat.groups.set(rows[0].text, rows)
      for (const e of rows) {
        const id = source(e)
        if (old.get(id) === e) resident.set(id, { seat, event: e })
        else moved.add(id)
      }
    }
    for (const seat of seats) {
      const events = admitGroup(raw(seat.main).filter(available), seat.selected, contested)
      if (!events.includes(seat.selected)) return
      install(seat, events)
    }
    const peers: { target: Position; rows: Event[]; home: boolean }[] = []
    for (const q of questions.values()) {
      if (seats.some(s => s.main === q)) continue
      const home = q.home && seats.find(s => s.slot === q.home)
      const target = home ?? receiver
      if (!target) continue
      const displaced = (q.home && hasSupport(q)) || fill.has(q)
      const events = home ? raw(q) : q.votes.filter(e => !displaced || !old.has(source(e)))
      const choices = events.filter(e => {
        return available(e) && (old.get(source(e)) !== e || !moved.has(source(e)))
      })
      const rows = admitGroup(choices, target.selected, false)
      if (rows.length) peers.push({ target, rows, home: !!home })
    }
    peers.sort((a, b) => Number(b.home) - Number(a.home) || peerOrder.compareGroups(a.rows, b.rows))
    // Seed all surviving old groups before considering any new topic.
    // A same-topic arrival has first claim on its existing position.
    for (const { target, rows, home } of peers)
      if (home && target.groups.size < limit) install(target, rows)
    const release = (id: Source) => {
      const prior = resident.get(id)
      if (!prior) return
      const { seat, event } = prior
      const remaining = seat.groups.get(event.text)!.filter(other => other !== event)
      resident.delete(id)
      // Refill before deciding whether this topic actually freed a slot.
      // Every overflow entry is consumed at most once.
      const reserves = overflow.get(event.text)
      while (reserves?.length) {
        const next = reserves.pop()!
        if (moved.has(source(next))) continue
        remaining.push(next)
        break
      }
      if (remaining.length) install(seat, remaining)
      else seat.groups.delete(event.text)
    }
    for (const id of moved) release(id)
    for (const { target, rows, home } of peers) {
      if (home) continue
      if (target.groups.size === limit && !rows.some(e => {
        const prior = resident.get(source(e))
        return prior?.seat === target && target.groups.get(prior.event.text)?.length === 1
      })) continue
      for (const e of rows) release(source(e))
      install(target, rows)
    }
    const placements: Placement[] = []
    for (const { groups, selected } of seats) {
      const [main, ...rest] = groups.values()
      if (!main.includes(selected) || rest.length >= limit) return
      main.sort((a, b) => Number(b === selected) - Number(a === selected) || peerOrder.bySpeaker(a, b))
      for (const group of rest) group.sort(peerOrder.bySpeaker)
      placements.push({ selected, groups: [main, ...rest.sort(peerOrder.compareGroups)] })
    }
    const present = new Set([...placements.flatMap(p => p.groups), ...attached].flat())
    for (const vote of primary) if (votes.has(source(vote)) && !present.has(vote) && !present.has(gifts.get(vote)!)) return
    return { seats: placements, present, attached, rejected }
  }

  // Most significant bit = the highest priority incumbent. All other
  // intentions are fixed. No hidden retries inside a projection.
  if (primary.length > replyLimits.chats) throw new Error('Too many independent chat seats')
  const ownersByText = new Map(slots.map(s => [s.selected.text, s]))
  function decide() {
    for (let mask = (1 << primary.length) - 1; mask >= 0; mask--) {
      const votes = new Map(intents)
      for (let i = 0; i < primary.length; i++)
        if (!(mask & (1 << (primary.length - i - 1)))) votes.delete(source(primary[i]))
      const cycle = paidPeers ? new Map<ChatSlot, Event>() : closedExchange(slots, ownersByText, votes, pinned)
      for (const contested of [true, false]) {
        if (cycle.size) {
          const swap = project(votes, contested, cycle)
          if (swap) return swap
        }
        const result = project(votes, contested, new Map())
        if (result) return result
      }
    }
    throw new Error('No consistent chat allocation')
  }

  const { seats, attached, present, rejected } = decide()
  const full = new Map([...seats.flatMap(s => s.groups), ...attached]
    .filter(group => group.length === limit).map(group => [group[0].text, group[0]]))
  const compressed = new Map(covered)
  for (const e of [...old.values(), ...intents.values()]) {
    if (present.has(e)) continue
    const same = full.get(e.text)
    const gift = gifts.get(e)
    if (gift && present.has(gift)) {
      compressed.delete(gift)
      compressed.set(e, gift)
    } else if (same) compressed.set(e, same)
  }
  for (const e of present) rejected.delete(e)
  for (const e of compressed.keys()) rejected.delete(e)
  return { seats, attached, present, compressed, rejected, projections }
}
