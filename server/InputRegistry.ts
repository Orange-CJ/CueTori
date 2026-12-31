import { giftText, initial, type WorldEvent } from '../contracts/index'
import type { TurnTrace } from './turn/diagnostics'
import { ChatCandidates, sameViewer } from './ReplyCandidates'
import { normalizeEventId, notify } from './types'

const maxGiftMembers = 64
type Arrival = { received: number; order: number }
type Member = Arrival & { event: WorldEvent }

// Identity survives filtering, queuing and retries. Combo details stay off WorldEvent.
export class InputRegistry {
  private readonly recent = new Map<string, true>()
  private readonly inFlight = new Map<string, Arrival>()
  private readonly chatReceived = new WeakMap<WorldEvent, Arrival>()
  private order = 0
  private readonly keys = new WeakMap<WorldEvent, readonly string[]>()
  private readonly provisional = new WeakMap<WorldEvent, readonly Member[]>()

  constructor(private readonly traces: TurnTrace) {}

  adoptTrace(original: WorldEvent, replacement: WorldEvent): void {
    notify('input.adopt', () => this.traces.adopt([[original, replacement]]))
  }

  remember(id: string): void {
    this.recent.delete(id)
    this.recent.set(id, true)
    if (this.recent.size > initial.dedupLimit) this.recent.delete(this.recent.keys().next().value!)
  }

  accept(event: WorldEvent, paid: boolean, received: number): boolean {
    const id = normalizeEventId(event.id)
    const duplicate = this.recent.has(id) || this.inFlight.has(id)
    this.remember(id)
    if (!duplicate && paid) this.inFlight.set(id, { received, order: this.order++ })
    return !duplicate
  }

  // Filtered chat objects retain their original arrival across a paid retry.
  recordChat(event: WorldEvent, received: number): void {
    this.chatReceived.set(event, { received, order: this.order++ })
  }

  readonly chatOrder = (event: WorldEvent) => this.chatReceived.get(event)!.order

  candidates(groups: WorldEvent[][], windowAt: number, decidedAt: number, windowOrder: number): ChatCandidates {
    return ChatCandidates.from(groups, this.chatReceived, windowAt, decidedAt, windowOrder)
  }

  private ids(event: WorldEvent) { return this.keys.get(event) ?? [normalizeEventId(event.id)] }

  memberIds(event: WorldEvent): readonly string[] { return [...this.ids(event)] }

  release(event: WorldEvent): void {
    for (const id of this.ids(event)) if (this.inFlight.delete(id)) this.remember(id)
  }

  private arrival(id: string): Arrival {
    const arrival = this.inFlight.get(id)
    if (!arrival) throw new Error('Paid event was not admitted')
    return arrival
  }

  paidBound(groups: readonly WorldEvent[]) {
    return groups.reduce((n, event) => n + this.ids(event).length, 0)
  }

  timing(event: WorldEvent) {
    const keys = this.ids(event)
    const first = this.arrival(keys[0])
    const last = this.arrival(keys[keys.length - 1])
    return { firstArrived: first.received, firstOrder: first.order, lastArrived: last.received }
  }

  private merge(prev: WorldEvent, next: WorldEvent, keys: readonly string[]): WorldEvent | null {
    if (!sameViewer(prev, next) || !prev.tags.includes('gift') || !next.tags.includes('gift')) return null
    if (keys.length > maxGiftMembers) return null
    const a = prev.gift, b = next.gift
    if (!a || !b || prev.source !== next.source || a.room !== b.room || a.id !== b.id) return null
    // Older packets may lack a product ID on both sides. Never guess a missing ID.
    if (a.id === undefined && (!a.name || a.name !== b.name)) return null
    const count = a.count + b.count
    if (!Number.isSafeInteger(count)) return null
    const gift = { ...b, count }
    return { ...next, gift, tags: [...new Set([...prev.tags, ...next.tags])], text: giftText(gift) }
  }

  combine(first: WorldEvent, event: WorldEvent): WorldEvent | null {
    const keys = [...this.ids(first), ...this.ids(event)]
    const merged = this.merge(first, event, keys)
    if (!merged) return null
    this.keys.set(merged, keys)
    const member = (e: WorldEvent) => ({ event: e, ...this.arrival(normalizeEventId(e.id)) })
    this.provisional.set(merged, [...(this.provisional.get(first) ?? [member(first)]), member(event)])
    return merged
  }

  // Only an unattempted window combo may split across two waiting groups.
  seal(event: WorldEvent, reports: (() => void)[]): void {
    const parts = this.provisional.get(event)
    if (!parts) return
    this.provisional.delete(event)
    reports.push(() => {
      for (const part of parts.slice(1)) notify('input.merge', () => this.traces.merge(event, part.event))
    })
  }

  // Split only unattempted inputs. The temporary composites and their
  // member identities stay private to this allocation until commit.
  packing() {
    const keys = new Map<WorldEvent, readonly string[]>()
    const groups = new Map<WorldEvent, readonly Member[]>()
    const effects: (() => void)[] = []
    const aliases: [WorldEvent, WorldEvent][] = []
    const reports: (() => void)[] = []
    const ids = (e: WorldEvent) => keys.get(e) ?? this.ids(e)
    const merge = (a: WorldEvent, b: WorldEvent) => {
      const members = [...ids(a), ...ids(b)]
      const result = this.merge(a, b, members)
      if (result) keys.set(result, members)
      return result
    }
    // A receiver may itself be an unsealed remainder from an earlier split
    // in this batch. Resolve its original members before replacing its root.
    const absorb = (queued: WorldEvent, incoming: WorldEvent, merged: WorldEvent) => {
      this.seal(queued, reports)
      this.seal(incoming, reports)
      aliases.push([queued, merged])
      reports.push(() => this.traces.merge(queued, incoming))
    }
    const pack = (queued: WorldEvent, incoming: WorldEvent, older: boolean) => {
      const merged = older ? merge(incoming, queued) : merge(queued, incoming)
      if (merged) {
        effects.push(() => absorb(queued, incoming, merged))
        return { merged }
      }
      const room = maxGiftMembers - ids(queued).length
      const parts = groups.get(incoming) ?? this.provisional.get(incoming)
      if (older || !parts || room <= 0 || room >= parts.length) return null
      let filled = queued
      for (const part of parts.slice(0, room)) {
        const next = merge(filled, part.event)
        if (!next) return null
        filled = next
      }
      const rest = parts.slice(room)
      let remainder = rest[0].event
      for (const part of rest.slice(1)) remainder = merge(remainder, part.event)!
      if (rest.length > 1) groups.set(remainder, rest)
      effects.push(() => {
        for (const part of parts.slice(0, room)) absorb(queued, part.event, filled)
        this.provisional.delete(incoming)
        aliases.push([rest[0].event, remainder])
      })
      return { merged: filled, remainder, firstRemaining: rest[0], lastMerged: parts[room - 1].received }
    }
    return { pack, commit: () => {
      for (const [event, members] of keys) this.keys.set(event, members)
      for (const [event, members] of groups) this.provisional.set(event, members)
      for (const effect of effects) effect()
      // The first merge can synchronously settle every receiver, including split remainders.
      if (aliases.length) reports.unshift(() => this.traces.adopt(aliases))
      return reports
    } }
  }
}
