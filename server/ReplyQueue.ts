import { randomUUID } from 'node:crypto'
import { initial, replyLimits, type PaidOutcome, type QueueAction, type ReplyItem, type ReplyStatus, type WorldEvent } from '../contracts/index'
import type { InputRegistry } from './InputRegistry'
import type { TurnDiagnostics } from './turn/diagnostics'
import { normalizeEventId, notify, notifyCount, notifyTrace, viewerKind } from './types'
import {
  ChatCandidates, type ViewerHistory, expiryAt, isChat, priority, chatRanking, sameQuestion, sameViewer,
  type Decision, type PaidReply, type PendingReply, type Selection,
} from './ReplyCandidates'
import { allocateChat, type ChatSlot } from './ChatAllocation'
import type { WindowBatch } from './Window'

type DiscardReason = 'pending_replaced' | 'pending_lower_priority' | 'pending_expired' | 'operator' | 'llm_auth' | 'recent_viewer' | 'shutdown'
type DiscardOutcome = Exclude<DiscardReason, 'operator' | 'shutdown'> | 'cancelled'
type WindowMode = 'start' | 'wait' | 'shutdown' | 'llm_auth'

type Command = Extract<QueueAction, { id: string }>
type Update = { op: 'revoke'; ids: Set<string> } | { op: 'retry'; decision: Decision }
export type QueueChange = Command | Update

export interface QueueHandoff {
  current: boolean
  take: (() => { decision: Decision; onClaim: () => void }) | null
}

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
    private readonly metrics: TurnDiagnostics,
    private readonly inputs: Pick<InputRegistry, 'seal' | 'release' | 'packing' | 'candidates' | 'chatOrder' | 'memberIds'>,
    private readonly viewers: Pick<ViewerHistory, 'at'>,
    private readonly revoked: (id: string) => boolean,
  ) {}

  get head(): PendingReply | null { return this.items[0] ?? null }
  get count(): number { return this.items.length }
  get nextExpiry(): number {
    return Math.min(...this.items.map(item => Math.min(item.candidates.nextExpiry, expires(item))))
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

  private linkTrace(event: WorldEvent, id: string): void {
    notify('queue.link', () => this.metrics.traces.link(event, id))
  }

  private finishTrace(...args: Parameters<TurnDiagnostics['traces']['finish']>): void {
    notify('queue.finish', () => this.metrics.traces.finish(...args))
  }

  settle({ selected, peers }: Pick<Decision, 'selected' | 'peers'>, outcome: PaidOutcome, alreadyRevoked = false): void {
    if (priority(selected) >= 3) this.inputs.release(selected)
    if (!alreadyRevoked) this.recordOutcome(selected, outcome)
    // A paid retry can still lose, replace or expire its peers. Only a final turn owns their outcome.
    for (const [lead, ...others] of peers) {
      this.finishTrace(lead, 'peer', selected)
      for (const event of others) this.finishTrace(event, 'compressed', lead)
    }
  }

  // A live revocation is visible immediately, even while the device is still stopping.
  recordOutcome(event: WorldEvent, outcome: PaidOutcome): void {
    if (priority(event) >= 3) this.recordReceipt(event, outcome)
    this.finishTrace(event, outcome)
  }

  recordReceipt(event: WorldEvent, outcome: PaidOutcome, reports?: (() => void)[]) {
    const row = { ...describe(event, randomUUID()), outcome, at: Date.now() }
    if (outcome === 'revoked') row.nickname = row.text = ''
    this.recent.unshift({ eventId: normalizeEventId(event.id), row })
    if (this.recent.length > replyLimits.history) this.recent.pop()
    // The row may be redacted by a later deletion before this batch publishes.
    const fact = this.metrics.paidFact && {
      type: 'receipt' as const, source: event.source, keys: this.inputs.memberIds(event),
      id: row.id, outcome, quantity: event.gift?.count,
    }
    const link = () => {
      this.linkTrace(event, row.id)
      if (fact) notify('queue.paid', () => this.metrics.paidFact?.(fact))
      // An earlier report may have redacted the receipt before its alias existed.
      if (row.outcome !== outcome) this.finishTrace(event, row.outcome)
    }
    if (reports) reports.push(link)
    else link()
    return row
  }

  find(id: string): PendingReply | undefined { return this.items.find(item => item.id === id) }

  setPaused(paused: boolean): void {
    if (paused === this.paused) return
    this.paused = paused
    for (const item of this.items) notifyTrace(this.metrics.traces, item.selected, paused ? 'paused' : 'resumed')
  }

  pin(item: PendingReply, enabled: boolean): void {
    this.advance(this.viewers.at(performance.now()), false, { op: enabled ? 'pin' : 'unpin', id: item.id })
  }

  private countDiscard(reason: DiscardReason, questions: number): void {
    if (reason !== 'shutdown') notifyCount(this.metrics, 'drop.' + reason)
    notifyCount(this.metrics, 'queue.discarded_inputs', questions)
  }

  // Settle every input, but charge only questions absent from the final projection.
  private discardCandidates(
    events: Iterable<WorldEvent>, reason: DiscardReason, accounted: Set<string>, whole?: PendingReply['kind'],
  ) {
    const outcome: DiscardOutcome = reason === 'operator' || reason === 'shutdown' ? 'cancelled' : reason
    let lost = whole === 'paid' ? 1 : 0
    const expired = new Set<string>()
    for (const event of events) {
      this.finishTrace(event, outcome)
      if (reason === 'pending_expired') expired.add(event.text)
      if (accounted.has(event.text)) continue
      accounted.add(event.text)
      lost++
    }
    // Cancelling a whole turn counts even if another turn still carries the question.
    if (expired.size && !whole) {
      notifyCount(this.metrics, 'drop.pending_expired', expired.size)
      notifyCount(this.metrics, 'queue.discarded_inputs', lost)
    } else if (whole || lost || reason === 'pending_replaced') this.countDiscard(reason, lost)
  }

  private discardPaid({ selected }: PaidReply, reason: DiscardReason | 'revoked', reports: (() => void)[]): void {
    const outcome = reason === 'revoked' ? 'revoked' : reason === 'pending_expired' ? 'expired'
      : reason === 'operator' || reason === 'shutdown' ? 'cancelled' : reason === 'llm_auth' ? 'failed' : 'overflow'
    this.inputs.seal(selected, reports)
    this.inputs.release(selected)
    const row = this.recordReceipt(selected, outcome, reports)
    reports.push(() => {
      // A previous notification in this batch may already have redacted this receipt.
      if (row.outcome !== outcome) return
      if (reason !== 'shutdown' && reason !== 'revoked') notifyTrace(this.metrics.traces, selected, reason)
      this.finishTrace(selected, outcome)
    })
  }

  clear(reason: 'operator' | 'llm_auth'): void {
    if (this.items.length) this.plan(this.viewers.at(performance.now()), reason).commit()
  }

  refreshPeers(item: Decision, revoked = this.revoked): WorldEvent[] {
    const removed: WorldEvent[] = []
    item.peers = item.peers.map(group => group.filter(event => {
      if (!revoked(event.id)) return true
      removed.push(event)
      return false
    })).filter(group => group.length)
    for (const event of removed) this.finishTrace(event, 'revoked')
    return item.peers.map(([event]) => event)
  }

  // Only the launch snapshot crosses into the live reply. A paid primary never extends a chat deadline.
  private prepareLaunch(item: PendingReply, selection: Selection, since: number, reports: (() => void)[]): Decision {
    const { bySpeaker, compareGroups } = chatRanking(selection.rank, this.inputs.chatOrder)
    const peers = item.candidates.groups(since).map(group => group.toSorted(bySpeaker)).sort(compareGroups)
      .filter(([event]) => !sameQuestion(event, item.selected))
    const attached = new Set(peers.flat())
    reports.push(() => {
      for (const event of item.candidates.events) {
        if (event === item.selected || attached.has(event)) continue
        if (sameQuestion(event, item.selected)) this.finishTrace(event, 'compressed', item.selected)
        else this.finishTrace(event, 'cancelled')
      }
    })
    if (!isChat(item)) {
      const { candidates, ...reply } = item
      return { ...reply, peers, peerWindow: candidates.peerWindow(item) }
    }
    const { candidates, received, ...reply } = item
    return { ...reply, peers }
  }

  // Resolve the complete paid batch before removing any ordinary votes.
  // Existing objects remain untouched even when one combo splits twice.
  private planPaid(waiting: PaidReply[], arrivals: PaidReply[], capacity: number, pinned: PendingReply | null) {
    const packing = this.inputs.packing()
    const held = waiting.slice()
    const rejected: PaidReply[] = []
    // Preserve the order of contributions, then count only surviving receivers.
    const contributions = new Set<PaidReply>()
    let merges = 0
    const compare = (a: PaidReply, b: PaidReply) =>
      Number(b.id === pinned?.id) - Number(a.id === pinned?.id) || b.rank - a.rank || comparePaid(a, b)
    for (const incoming of arrivals.toSorted(compare)) {
      let part: PaidReply | undefined = incoming
      if (incoming.selected.tags.includes('gift')) for (const item of held.toSorted(comparePaid)) {
        if (!item.selected.tags.includes('gift')) continue
        const earlier = comparePaid(part, item) < 0
        const older = part.lastArrived < item.lastArrived || (part.lastArrived === item.lastArrived && earlier)
        const packed = packing.pack(item.selected, part.selected, older)
        if (!packed) continue
        merges++
        contributions.add(item)
        if (earlier) item.firstOrder = part.firstOrder
        item.firstArrived = Math.min(item.firstArrived, part.firstArrived)
        item.selected = packed.merged
        if (!older) {
          item.arrived = part.arrived
          item.decidedAt = part.decidedAt
          item.windowOrder = part.windowOrder
          item.lastArrived = packed.lastMerged ?? part.lastArrived
        }
        if (!packed.remainder) {
          part = undefined
          break
        }
        part = {
          ...part, selected: packed.remainder,
          firstArrived: packed.firstRemaining.received, firstOrder: packed.firstRemaining.order,
        }
      }
      if (!part) continue
      held.push(part)
      held.sort(compare)
      const lost = held.length > capacity ? held.pop() : undefined
      if (lost) rejected.push(lost)
      contributions.add(part)
    }
    held.sort(compare)
    const targets = [...contributions].filter(item => held.includes(item))
    return { held, rejected, targets, carrier: targets[0], commit: () => {
      const reports = packing.commit()
      for (const item of targets) this.inputs.seal(item.selected, reports)
      if (merges) reports.push(() => this.metrics.count('queue.gift_merged', merges))
      return reports
    } }
  }

  prepare(batch: WindowBatch, mode: WindowMode, selection: Selection, revoked?: Set<string>, since = -Infinity) {
    return this.plan(selection, mode, batch, revoked && { op: 'revoke', ids: revoked }, since)
  }

  private plan(selection: Selection, mode: WindowMode | 'next' | 'operator', batch?: WindowBatch,
    change?: Update | { op: Command['op']; target: PendingReply }, since = -Infinity) {
    const { now } = selection
    const retry = change?.op === 'retry'
    const ids = change?.op === 'revoke' ? change.ids : undefined
    const revoked = (id: string) => ids?.has(normalizeEventId(id)) || this.revoked(id)
    const command = change && 'target' in change ? change : undefined
    const target = command?.target
    const skipped = command?.op === 'skip' ? target : undefined
    let pinned = this.pinned
    if (command?.op === 'pin') pinned = command.target
    if (target === pinned && command?.op === 'unpin') pinned = null
    const blocked = mode === 'llm_auth' || mode === 'shutdown' ? mode : undefined
    const ended = new Map<WorldEvent, DiscardReason | 'revoked' | 'cancelled' | 'whole'>()
    const live = (group: ChatCandidates) => group.events.filter(e => {
      if (revoked(e.id)) ended.set(e, 'revoked')
      else if (group.expired(e, now)) ended.set(e, 'pending_expired')
      else return true
      return false
    })
    const paidEnds = new Map<PaidReply, DiscardReason | 'revoked'>()
    const validPaid = (p: PaidReply) => {
      if (revoked(p.selected.id)) paidEnds.set(p, 'revoked')
      else if (expires(p) <= now) paidEnds.set(p, 'pending_expired')
      else return true
      return false
    }
    const previous = this.items
    const originals = previous.map(p => p.candidates)
    if (batch) originals.push(batch.candidates)
    const waiting: PaidReply[] = []
    const slots: ChatSlot[] = []
    const dismissed: { item: PendingReply; events: WorldEvent[] }[] = []
    for (const item of previous) {
      const peers = live(item.candidates)
      if (!isChat(item) && !validPaid(item)) {
        const reason = paidEnds.get(item) === 'revoked' ? 'cancelled' : 'pending_expired'
        for (const event of peers) ended.set(event, reason)
        continue
      }
      // Exclude whole seats before replacements compete. Revoked and
      // expired members keep their own outcomes even on skip or clear.
      if (item === skipped || mode === 'operator' || mode === 'llm_auth') {
        for (const e of peers) ended.set(e, 'whole')
        if (peers.length || !isChat(item)) dismissed.push({ item, events: peers })
        continue
      }
      if (isChat(item)) {
        slots.push({ selected: item.selected, events: peers })
        continue
      }
      waiting.push({ ...item, candidates: ChatCandidates.regroup(item.candidates.groups()
        .map(g => g.filter(e => peers.includes(e))).filter(g => g.length), originals) })
    }
    const direct = mode === 'start' && !waiting.length && !slots.some(slot => slot.events.length)
    const arrivals = (batch?.paid ?? []).filter(validPaid)
    if (blocked) for (const item of arrivals) paidEnds.set(item, blocked)
    const paid = this.planPaid(waiting, blocked ? [] : arrivals, replyLimits.pending + Number(direct), pinned)
    for (const item of paid.rejected) paidEnds.set(item, item.id ? 'pending_replaced' : 'pending_lower_priority')

    // Multiple paid replies can share a UID. Link superseded chat to the
    // first admitted one, using the same order that determines the carrier.
    const payers = retry ? [] : paid.targets
    const payerOf = (event: WorldEvent) => payers.find(p => sameViewer(event, p.selected))?.selected
    for (const slot of slots) slot.events = slot.events.filter(e => !payerOf(e))
    for (const item of paid.held) for (const event of item.candidates.events)
      if (payerOf(event)) item.candidates.remove(event)
    const carrier = paid.carrier
    const paidSources = paid.held.flatMap(item => item.candidates.events)
    const incoming = batch ? live(batch.candidates) : []
    const superseded = new Map<WorldEvent, WorldEvent>()
    // Retry can recover the original peer window, never overwrite a newer
    // one or claim an identity already present in the queue.
    const retryAt = retry ? batch!.windowOrder : undefined
    const retainWindow = retryAt !== undefined && (!carrier || (carrier.candidates.events.length > 0 &&
      carrier.candidates.peerWindow(carrier).windowOrder >= retryAt))
    const taken = retryAt === undefined ? undefined : new Set([
      ...slots.flatMap(slot => slot.events), ...paidSources,
      ...waiting.filter(p => p.windowOrder >= retryAt).map(p => p.selected),
    ].map(e => e.uid))
    const eligible = incoming.filter(e => {
      if (blocked) { ended.set(e, blocked); return false }
      const payer = payerOf(e)
      if (payer) { superseded.set(e, payer); return false }
      if (retainWindow || (e.uid !== null && taken?.has(e.uid))) {
        ended.set(e, 'pending_lower_priority')
        return false
      }
      return true
    })
    const manual = command?.op === 'reply' ? target : undefined
    const starting = mode === 'start' || (mode === 'next' && !manual)
    const automatic = starting && !paid.held.length
    const allocation = allocateChat({
      slots, incoming: eligible, order: this.inputs.chatOrder, selection, automatic,
      paidPeers: !!carrier, paidSources, pinned: pinned?.selected,
      manual: !starting && !skipped ? target?.selected : undefined,
      capacity: Math.min(replyLimits.chats, replyLimits.pending - paid.held.length + Number(direct)),
    })
    const newChats = allocation.seats.map(({ selected, groups }) => {
      const prior = previous.find(item => item.selected === selected)
      return ChatCandidates.regroup(groups, originals).reply(selected, selection.rank(selected), prior?.id ?? '')
    })
    // A new peer window replaces the previous group only if it has a survivor.
    const replacing = new Set(eligible.filter(e => e.uid && allocation.present.has(e)).map(e => e.uid))
    for (const item of paid.held) {
      if (item === carrier && allocation.attached.length) item.candidates = ChatCandidates.regroup(allocation.attached, originals)
      else for (const e of item.candidates.events) if (replacing.has(e.uid)) item.candidates.remove(e)
    }
    const final: PendingReply[] = [...paid.held, ...newChats]
    const kept = new Set(final.flatMap(p => p.candidates.events))
    const accepted = incoming.filter(e => kept.has(e))
    const effective = Math.max(arrivals.length >= initial.windowSize ? arrivals.length : 0,
      paid.targets.length + new Set(accepted.map(e => e.text)).size)
    const admitted = paid.targets.length > 0 || newChats.some(item => !item.id)

    const ready = manual ? final.find(p => p.id === manual.id) ?? null
      : starting ? final[0] ?? null : null
    let nextChange = this.nextExpiry
    if (batch) for (const group of originals) for (const e of group.events)
      nextChange = Math.min(nextChange, selection.nextChange(e))

    // Only this closure may allocate visible IDs, transfer trace ownership or
    // record a terminal outcome. A discarded early-close trial has no effects.
    return { effective, direct, nextChange, commit: () => {
      // A command can succeed without changing the next window's inputs.
      // Compare before reusing the existing waiting objects, including peer-only removals.
      const changed = ready !== null || pinned !== this.pinned || accepted.length > 0 ||
        final.length !== previous.length || final.some((item, i) => {
          const prior = previous[i]
          return item.selected !== prior.selected || item.rank !== prior.rank ||
            prior.candidates.events.some(e => !item.candidates.has(e))
        })
      const removed = ids ? previous.filter(item => ids.has(normalizeEventId(item.selected.id))).length : 0
      const queued: PendingReply[] = []
      const fresh: PendingReply[] = []
      for (const item of final) {
        const prior = item.id && previous.find(row => row.id === item.id)
        if (prior) Object.assign(prior, item)
        else {
          item.id = direct && item === ready ? batch!.id : randomUUID()
          fresh.push(item)
        }
        if (!direct || item !== ready) queued.push(prior || item)
      }
      this.items = queued
      this.pinned = pinned && queued.includes(pinned) ? pinned : null
      // Install all receipts and release their keys before the first diagnostic can re-enter.
      const reports = paid.commit()
      const dismissal = mode === 'llm_auth' ? mode : 'operator'
      // The packing reports establish merged identities before linking queue IDs.
      reports.push(() => {
        for (const item of fresh) this.linkTrace(item.selected, item.id)
      })
      const publish = () => {
        for (const report of reports) notify('queue.report', report)
        reports.length = 0
      }
      reports.push(() => {
        if (command) notifyTrace(this.metrics.traces, command.target.selected, command.op)
        for (const item of fresh) {
          if (this.items !== queued) break
          if (!retry || isChat(item)) notifyTrace(this.metrics.traces, item.selected, 'selected')
          if (item === ready || this.items !== queued) continue
          notifyTrace(this.metrics.traces, item.selected, 'queued')
          if (this.paused) notifyTrace(this.metrics.traces, item.selected, 'paused')
        }
      })
      reports.push(() => {
        const accounted = new Set([...kept].map(e => e.text))
        const pending = new Map<DiscardReason, WorldEvent[]>()
        const incomingSet = new Set(incoming)
        for (const group of originals) for (const e of group.events) {
          if (kept.has(e)) continue
          const reason = ended.get(e)
          if (reason === 'whole') continue
          const owner = superseded.get(e) ?? allocation.compressed.get(e)
          if (reason === 'revoked' || reason === 'cancelled') this.finishTrace(e, reason)
          else if (owner && !reason) this.finishTrace(e, 'compressed', owner)
          else {
            const drop = reason ?? (automatic && selection.automatic(e) === null ? 'recent_viewer'
              : incomingSet.has(e) || allocation.rejected.has(e) ? 'pending_lower_priority' : 'pending_replaced')
            const events = pending.get(drop)
            if (events) events.push(e)
            else pending.set(drop, [e])
          }
        }
        for (const { item, events } of dismissed) {
          if (mode === 'operator') notifyTrace(this.metrics.traces, item.selected, 'clear')
          this.discardCandidates(events, dismissal, accounted, item.kind)
        }
        for (const reason of paidEnds.values())
          if (reason !== 'revoked') this.countDiscard(reason, 1)
        for (const [reason, events] of pending) this.discardCandidates(events, reason, accounted)
      })

      for (const { item } of dismissed) if (!isChat(item)) this.discardPaid(item, dismissal, reports)
      for (const [item, reason] of paidEnds) this.discardPaid(item, reason, reports)

      // A waiting winner remains addressable while reports run. Only the direct
      // winner needs the live slot before its first notification.
      if (!direct || !ready) publish()
      const take = ready && (() => {
        if (!direct) {
          queued.splice(final.indexOf(ready), 1)
          if (this.pinned?.id === ready.id) this.pinned = null
        }
        if (!manual && !fresh.includes(ready)) reports.push(() => notifyTrace(this.metrics.traces, ready.selected, 'dequeued'))
        return { decision: this.prepareLaunch(ready, selection, since, reports), onClaim: publish }
      })
      // A nested commit owns the launch even if it retained the same IDs.
      return { take, current: this.items === queued, admitted, removed, changed, applied: true as const }
    } }
  }

  revokeReceipts(ids: Set<string>): number {
    const removed = new Set<string>()
    const redacted: string[] = []
    for (const { eventId, row } of this.recent) {
      if (!ids.has(eventId) || row.outcome === 'revoked') continue
      // An expiry callback may have won the race with the deletion frame.
      removed.add(eventId)
      row.outcome = 'revoked'
      row.text = row.nickname = ''
      redacted.push(row.id)
    }
    for (const id of redacted) this.finishTrace(id, 'revoked')
    return removed.size
  }

  // The command and the launch gate describe one projection. Do not
  // commit a waiting winner before automatic cooldowns are known.
  advance(selection: Selection, start: boolean, change?: QueueChange, since = -Infinity) {
    const mode = start ? 'next' : 'wait'
    if (change && 'id' in change) {
      // A stale ID cannot trigger a replacement. Leave the original wake-up intact.
      const target = this.find(change.id)
      if (!target || expires(target) <= selection.now || this.revoked(target.selected.id))
        return { removed: 0, changed: false, applied: false as const }
      return this.plan(selection, mode, undefined, { op: change.op, target }, since).commit()
    }
    const batch = change?.op === 'retry' ? this.retryBatch(change.decision) : undefined
    return this.plan(selection, mode, batch, change, since).commit()
  }

  refresh(now: number, activeUid?: string | null): Selection {
    const selection = this.viewers.at(now, activeUid)
    if (this.items.length) this.advance(selection, false)
    return selection
  }

  revoke(ids: Set<string>, now: number, activeUid?: string | null) {
    return this.revokeReceipts(ids) + this.advance(this.viewers.at(now, activeUid), false, { op: 'revoke', ids }).removed
  }

  next(selection: Selection, since = -Infinity): Decision | null {
    const result = this.advance(selection, true, undefined, since)
    if (!result.applied || !result.current || !result.take) return null
    const { decision, onClaim } = result.take()
    onClaim()
    return decision
  }

  requeue(decision: Decision, selection: Selection): void {
    this.advance(selection, false, { op: 'retry', decision })
  }

  private retryBatch(decision: Decision): WindowBatch {
    if (decision.kind !== 'paid') throw new Error('Only unplayed paid replies can retry')
    const { peers, peerWindow, ...reply } = decision
    return {
      ...reply, decidedAt: peerWindow.decidedAt, windowOrder: peerWindow.windowOrder,
      candidates: this.inputs.candidates(peers, peerWindow.windowAt, peerWindow.decidedAt, peerWindow.windowOrder),
      paid: [{ ...reply, id: '', candidates: this.inputs.candidates([], reply.arrived, reply.decidedAt, reply.windowOrder) }],
    }
  }
}
