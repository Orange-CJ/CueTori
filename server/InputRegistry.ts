import { initial, type WorldEvent } from '../contracts/index'
import type { TraceRecorder } from './TraceRecorder'
import { sameViewer } from './ReplyCandidates'
import { normalizeEventId } from './types'

const maxGiftMembers = 64
const giftPattern = /^送出 (.+) ×(\d+)$/u
type Arrival = { received: number; order: number }
type Member = Arrival & { event: WorldEvent }

// Identity survives filtering, queuing and retries. Combo details stay off WorldEvent.
export class InputRegistry {
  private readonly recent = new Map<string, true>()
  private readonly inFlight = new Map<string, Arrival>()
  private order = 0
  private readonly keys = new WeakMap<WorldEvent, readonly string[]>()
  private readonly provisional = new WeakMap<WorldEvent, readonly Member[]>()

  constructor(private readonly traces: TraceRecorder) {}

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

  private ids(event: WorldEvent) { return this.keys.get(event) ?? [normalizeEventId(event.id)] }

  release(event: WorldEvent): void {
    for (const id of this.ids(event)) if (this.inFlight.delete(id)) this.remember(id)
  }

  private arrival(id: string): Arrival {
    const arrival = this.inFlight.get(id)
    if (!arrival) throw new Error('Paid event was not admitted')
    return arrival
  }

  timing(event: WorldEvent) {
    const keys = this.ids(event)
    const first = this.arrival(keys[0])
    const last = this.arrival(keys[keys.length - 1])
    return { firstArrived: first.received, firstOrder: first.order, lastArrived: last.received }
  }

  private merge(prev: WorldEvent, next: WorldEvent): WorldEvent | null {
    if (!sameViewer(prev, next) || !prev.tags.includes('gift') || !next.tags.includes('gift')) return null
    const keys = [...this.ids(prev), ...this.ids(next)]
    if (keys.length > maxGiftMembers) return null
    const a = prev.text.match(giftPattern)
    const b = next.text.match(giftPattern)
    if (!a || !b || a[1] !== b[1]) return null
    const count = Number(a[2]) + Number(b[2])
    if (!Number.isSafeInteger(count) || count <= 0) return null
    const merged = { ...next, tags: [...new Set([...prev.tags, ...next.tags])], text: `送出 ${a[1]} ×${count}` }
    this.keys.set(merged, keys)
    return merged
  }

  combine(first: WorldEvent, event: WorldEvent): WorldEvent | null {
    const merged = this.merge(first, event)
    if (!merged) return null
    const member = (e: WorldEvent) => ({ event: e, ...this.arrival(normalizeEventId(e.id)) })
    this.provisional.set(merged, [...(this.provisional.get(first) ?? [member(first)]), member(event)])
    this.traces.adopt(first, merged)
    return merged
  }

  // Only an unattempted window combo may split across two waiting groups.
  seal(event: WorldEvent): void {
    const parts = this.provisional.get(event)
    if (!parts) return
    for (const part of parts.slice(1)) this.traces.merge(event, part.event, event)
    this.provisional.delete(event)
  }

  pack(queued: WorldEvent, incoming: WorldEvent, older: boolean) {
    const merged = older ? this.merge(incoming, queued) : this.merge(queued, incoming)
    if (merged) {
      this.seal(incoming)
      this.traces.merge(queued, incoming, merged)
      return { merged }
    }
    const room = maxGiftMembers - this.ids(queued).length
    const parts = this.provisional.get(incoming)
    if (older || !parts || room <= 0 || room >= parts.length) return null
    let filled = queued
    for (const part of parts.slice(0, room)) {
      const next = this.merge(filled, part.event)
      if (!next) return null
      filled = next
    }
    const rest = parts.slice(room)
    let remainder = rest[0].event
    for (const part of rest.slice(1)) remainder = this.merge(remainder, part.event)!
    if (rest.length > 1) this.provisional.set(remainder, rest)
    for (const part of parts.slice(0, room)) this.traces.merge(queued, part.event, filled)
    this.provisional.delete(incoming)
    this.traces.adopt(rest[0].event, remainder)
    this.traces.note(remainder, 'selected')
    return { merged: filled, remainder, firstRemaining: rest[0], lastMerged: parts[room - 1].received }
  }
}
