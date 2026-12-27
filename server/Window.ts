import { createHash, randomUUID } from 'node:crypto'
import { budgetMs, initial, replyLimits } from '../contracts/index'
import type { WorldEvent } from '../contracts/index'
import type { Metrics } from './Metrics'
import { normalizeEventId } from './types'
const tagPriority = { chat: 0, free_gift: 0, keyword: 1, mention: 2, gift: 3, guard: 4, sc: 5 }
export const priority = (event: WorldEvent): number =>
  event.tags.reduce((rank, tag) => Math.max(rank, tagPriority[tag]), 0)

export const recentViewerRank = -1
// Free gifts use chat TTL and cooldowns, but never replace a chat, even a recent viewer's.
export const selectionRank = (event: WorldEvent, rank = priority(event)): number =>
  event.tags.includes('free_gift') ? recentViewerRank - 1 : rank

const GIFT_TEXT_PATTERN = /^送出 (.+) ×(\d+)$/u

export const sameViewer = (a: WorldEvent, b: WorldEvent) => a.uid !== null && a.uid === b.uid
export const strongerMessage = (previous: WorldEvent, incoming: WorldEvent) =>
  sameViewer(previous, incoming) && selectionRank(previous) > selectionRank(incoming)
export const sameQuestion = (a: WorldEvent, b: WorldEvent) => a.text === b.text && priority(a) < 3 && priority(b) < 3

// Bound each combo independently of the short-lived input cache.
export const maxGiftMembers = 64
export const expiryAt = (arrived: number, rank: number) => arrived + (rank >= 3 ? replyLimits.paidMs : replyLimits.chatMs)
type Arrival = { received: number; order: number }
type GiftMember = Arrival & { event: WorldEvent }
type PaidEvent = WorldEvent & { giftKeys?: readonly string[]; parts?: readonly GiftMember[] }
const paidKeys = (event: PaidEvent) => event.giftKeys ?? [normalizeEventId(event.id)]

export function mergeGiftEvent(prev: PaidEvent, next: PaidEvent): PaidEvent | null {
  if (!sameViewer(prev, next)) return null
  if (!prev.tags.includes('gift') || !next.tags.includes('gift')) return null
  const keys = [...paidKeys(prev), ...paidKeys(next)]
  if (keys.length > maxGiftMembers) return null
  const prevMatch = prev.text.match(GIFT_TEXT_PATTERN)
  const nextMatch = next.text.match(GIFT_TEXT_PATTERN)
  if (!prevMatch || !nextMatch || prevMatch[1] !== nextMatch[1]) return null
  const count = Number(prevMatch[2]) + Number(nextMatch[2])
  if (!Number.isSafeInteger(count) || count <= 0) return null
  return {
    ...next, giftKeys: keys,
    tags: [...new Set([...prev.tags, ...next.tags])],
    text: `送出 ${prevMatch[1]} ×${count}`,
  }
}

// A window combo is provisional. A partially filled waiting combo may take a
// prefix. Commit trace links only after the members have a final group.
export function sealGift(event: PaidEvent, metrics: Metrics): void {
  if (!event.parts) return
  for (const part of event.parts.slice(1)) metrics.traces.merge(event, part.event, event)
  delete event.parts
}

export function packGift(queued: PaidEvent, incoming: PaidEvent, older: boolean, metrics: Metrics) {
  const merged = older ? mergeGiftEvent(incoming, queued) : mergeGiftEvent(queued, incoming)
  if (merged) {
    sealGift(incoming, metrics)
    delete merged.parts
    metrics.traces.merge(queued, incoming, merged)
    return { merged }
  }
  // Retries have already been sealed. Never divide an attempted reply.
  const room = maxGiftMembers - paidKeys(queued).length
  const parts = incoming.parts
  if (older || !parts || room <= 0 || room >= parts.length) return null
  let filled = queued
  for (const part of parts.slice(0, room)) {
    const next = mergeGiftEvent(filled, part.event)
    if (!next) return null
    filled = next
  }
  const rest = parts.slice(room)
  let remainder: PaidEvent = rest[0].event
  for (const part of rest.slice(1)) remainder = mergeGiftEvent(remainder, part.event)!
  if (rest.length > 1) remainder.parts = rest
  for (const part of parts.slice(0, room)) metrics.traces.merge(queued, part.event, filled)
  metrics.traces.adopt(rest[0].event, remainder)
  metrics.traces.note(remainder, 'selected')
  return { merged: filled, remainder, firstRemaining: rest[0], lastMerged: parts[room - 1].received }
}

// A folded peer retains the original events, including the representative's trace identity.
export type WindowCandidate = WorldEvent & { group?: readonly WorldEvent[] }
const members = (event: WindowCandidate) => event.group ?? [event]
const candidate = (group: readonly WorldEvent[]): WindowCandidate =>
  group.length === 1 ? group[0] : { ...group[0], group }

// Before launch the Map preserves the original order, independent of the last winner.
// Each key is the original trace object. The representative and peers are projections.
export type Choices = Map<WorldEvent, { slot: number; received: number; windowAt: number; decidedAt: number }>
type Score = (event: WorldEvent) => number | null

export function filterPeers(decision: Decision, keep: (event: WorldEvent) => boolean): void {
  decision.others = decision.others.flatMap(peer => {
    const kept = members(peer).filter(keep)
    return kept.length ? [candidate(kept)] : []
  })
}

export function prunePeers(decision: Decision, isRevoked: (id: string) => boolean, metrics: Metrics): void {
  filterPeers(decision, event => {
    if (!isRevoked(event.id)) return true
    metrics.traces.finish(event, 'revoked')
    return false
  })
}

function questionGroups(choices: Choices) {
  const groups: WorldEvent[][] = []
  for (const [event, { slot }] of choices) (groups[slot] ??= []).push(event)
  return groups.filter(group => group.length)
}

export function finishPeers(decision: Decision, metrics: Metrics, rank: Score = selectionRank, discussionStartedAt = -Infinity): void {
  const { traces } = metrics
  const { choices } = decision
  // Manual, pinned and discarded entries may never pass through auto-selection.
  // Materialize their final peers from the same live set, including transfers.
  if (choices) {
    const groups = questionGroups(choices)
    const otherGroups = groups.filter(group => !sameQuestion(group[0], decision.selected))
    decision.others = rankedGroups(otherGroups, rank).map(candidate)
    for (const other of choices.keys())
      if (other !== decision.selected && sameQuestion(other, decision.selected)) traces.finish(other, 'compressed', decision.selected)
  }
  for (const peer of decision.others) {
    const [first, ...rest] = members(peer)
    if (priority(first) < 3) traces.finish(first, 'peer', decision.selected)
    for (const other of rest) traces.finish(other, 'compressed', first)
  }
  if (choices) {
    filterPeers(decision, event => choices.get(event)!.windowAt >= discussionStartedAt)
    delete decision.choices
  }
}

function rankedGroups(groups: readonly (readonly WorldEvent[])[], rank: Score) {
  const compare = (a: WorldEvent, b: WorldEvent) => (rank(b) ?? Number.MIN_SAFE_INTEGER) - (rank(a) ?? Number.MIN_SAFE_INTEGER)
  return groups.map(group => [...group].sort(compare)).sort(([a], [b]) => compare(a, b))
}

// A null score excludes a speaker, not their question. Permanent removals are
// made in the candidate set before ranking. Stable ties use the original slots.
export function chooseChat(choices: Choices, rank: Score) {
  const [winner, ...others] = rankedGroups(questionGroups(choices), rank)
  if (!winner) return null
  const selected = winner[0]
  const score = rank(selected)
  if (score === null) return null
  const { windowAt, decidedAt } = choices.get(selected)!
  return { selected, choices, others: others.map(candidate), priority: priority(selected), rank: score, arrived: windowAt, decidedAt }
}

export interface Decision {
  id: string
  selected: WorldEvent
  choices?: Choices
  others: WindowCandidate[]
  /** The start of the peer window determines discussion membership and latency. */
  arrived: number
  /** Paid FIFO and expiry use the first and last actual member arrivals. */
  firstArrived?: number
  firstOrder?: number
  lastArrived?: number
  decidedAt?: number
  priority: number
  rank?: number
  proactive?: boolean
  idleTopic?: string
}
type Removal = 'cancelled' | 'revoked' | 'filtered' | 'expired'
interface PendingInput {
  abort: AbortController
  original: WorldEvent
  arrived: number
  result?: WorldEvent | null
}
/** 输入已通过清洗边界；此类独占窗口、去重和旁路资格。 */
export class Window {
  private ids = new Map<string, true>()
  private readonly paidInFlight = new Map<string, Arrival>()
  private nextPaidOrder = 0
  private readonly received = new WeakMap<WorldEvent, number>()
  private replied = new Map<string, number>()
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
    private readonly decide: (d: Decision) => void,
    private readonly filler: (id: string) => boolean,
    private readonly isEventRevoked: (id: string) => boolean = () => false,
    private readonly beforeEvent?: (event: WorldEvent, signal: AbortSignal) => Promise<WorldEvent | null> | undefined,
  ) {}
  onActivity(listener: () => boolean | void, onFiltersEmpty?: () => void, onRemoved?: Window['onRemoved']): void {
    this.activityListener = listener
    this.filtersEmpty = onFiltersEmpty
    this.onRemoved = onRemoved
  }
  get hasCandidates(): boolean {
    return this.candidates.length > 0 || this.filtering.length > 0
  }
  private rememberId(id: string): void {
    this.ids.delete(id)
    this.ids.set(id, true)
    if (this.ids.size > initial.dedupLimit) this.ids.delete(this.ids.keys().next().value!)
  }
  // Retries stay inside the pipeline. Only terminal outcomes give the keys back to the short cache.
  releasePaid(event: WorldEvent): void {
    for (const id of paidKeys(event)) if (this.paidInFlight.delete(id)) this.rememberId(id)
  }
  paidTiming(event: WorldEvent) {
    const keys = paidKeys(event)
    const first = this.paidInFlight.get(keys[0])
    const last = this.paidInFlight.get(keys[keys.length - 1])
    if (!first || !last) throw new Error('Paid event was not admitted')
    return { firstArrived: first.received, firstOrder: first.order, lastArrived: last.received }
  }
  accept(event: WorldEvent): void {
    if (event.tags.includes('sc') && this.isEventRevoked(event.id)) {
      this.metrics.traces.receive(event, priority(event) >= 3, 'revoked')
      this.metrics.count('drop.revoked')
      return
    }
    const id = normalizeEventId(event.id)
    if (this.ids.has(id) || this.paidInFlight.has(id)) {
      this.rememberId(id)
      this.metrics.traces.receive(event, false, 'duplicate')
      this.metrics.count('drop.duplicate_id')
      return
    }
    this.rememberId(id)
    const paid = priority(event) >= 3
    const arrived = performance.now()
    if (paid) this.paidInFlight.set(id, { received: arrived, order: this.nextPaidOrder++ })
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
    sealGift(event, this.metrics)
    if (reason === 'cancelled') this.metrics.traces.note(event, 'clear')
    this.metrics.traces.finish(event, reason)
    if (priority(event) >= 3) this.releasePaid(event)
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
        const merged = mergeGiftEvent(slot[0], event)
        if (!merged) continue
        const first: PaidEvent = slot[0]
        const member = (e: WorldEvent) => ({ event: e, ...this.paidInFlight.get(normalizeEventId(e.id))! })
        merged.parts = [...(first.parts ?? [member(first)]), member(event)]
        this.metrics.traces.adopt(first, merged)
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
    for (const id of idSet) this.rememberId(id)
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
  // An active viewer already owns a turn when competing for queue space.
  // This is a soft ranking input only. Settlement alone writes the cooldown.
  effectivePriority(event: WorldEvent, now = performance.now(), activeUid?: string | null): number {
    const base = selectionRank(event)
    if (
      base === 0 &&
      event.uid !== null &&
      (event.uid === activeUid || now - (this.replied.get(event.uid) ?? -Infinity) < initial.dedupMs)
    ) {
      return recentViewerRank
    }
    return base
  }
  flush(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    if (!this.candidates.length) return
    const now = performance.now()
    const slots = this.candidates
    this.candidates = []
    const rank = (event: WorldEvent) => this.effectivePriority(event, now)
    let decision: Decision
    if (slots.some(([event]) => priority(event) >= 3)) {
      const [[selected], ...others] = rankedGroups(slots, rank)
      decision = {
        id: this.id, selected, others: others.map(candidate), arrived: this.arrived,
        ...this.paidTiming(selected), decidedAt: now, priority: priority(selected), rank: rank(selected),
      }
    } else {
      const choices: Choices = new Map()
      for (const [slot, events] of slots.entries()) for (const event of events)
        choices.set(event, { slot, received: this.received.get(event)!, windowAt: this.arrived, decidedAt: now })
      decision = { id: this.id, ...chooseChat(choices, rank)! }
    }
    this.metrics.traces.note(decision.selected, 'selected')
    for (const other of decision.others) if (priority(other) >= 3) this.metrics.traces.note(other, 'selected')
    this.metrics.sample('arrivalToDecision', now - this.arrived)
    if (decision.priority >= 3) finishPeers(decision, this.metrics)
    this.decide(decision)
  }
  isCoolingDown(uid: string | null, now = performance.now()): boolean {
    return uid !== null && now - (this.replied.get(uid) ?? -Infinity) < initial.viewerCooldownMs
  }
  markReplied(event: WorldEvent): void {
    if (event.uid === null) return
    this.replied.delete(event.uid)
    this.replied.set(event.uid, performance.now())
    if (this.replied.size > initial.profileLimit) this.replied.delete(this.replied.keys().next().value!)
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
