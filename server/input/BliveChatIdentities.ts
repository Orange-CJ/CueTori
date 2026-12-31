import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { blivechatSource } from '../../contracts/chatIdentity'
import type { ReplyItem, WorldEvent } from '../../contracts/index'
import type { PersistedMemory } from '../ContextManager'
import { writeJsonAtomic } from '../config'
import { isRecord, viewerKind } from '../types'
import { bridgeIdPattern, digest } from './bilibili'

// A protected room retains every member, even after the kernel merges or forgets it.
export const identityLimit = 65_536
const filename = 'blivechat-identities.local.json'
type Identity = {
  kind: ReplyItem['kind'] | 'unknown'
  fingerprint?: string
  deleted?: true
  conflict?: true
  ambiguous?: true
}
export type IdentityIssue = { id: string; incoming: Identity } & (
  { reason: 'conflict'; previous: Identity } | { reason: 'invalid_frame'; previous?: Identity } | { reason: 'capacity' }
)

function matches(row: Identity, kind: Identity['kind']): boolean {
  return !row.conflict && !row.ambiguous && row.kind === kind
}

// The decoder has already validated the event. Read only the amounts that are
// lost when projecting a bridge message into the public WorldEvent.
function describe(event: WorldEvent, raw: Record<string, unknown>): Identity {
  const amount = (n: unknown) => typeof n === 'number' && Number.isFinite(n) ? n : null
  const gift = event.gift
  const fields = gift
    ? [gift.id ?? null, gift.id ? null : gift.name, gift.count, amount(raw.totalCoin), amount(raw.totalFreeCoin)]
    : event.membership ? [event.membership.name]
    : event.paidMessage ? [event.paidMessage.text, amount(raw.price)]
    : [event.text]
  return { kind: viewerKind(event), fingerprint: digest(JSON.stringify([event.uid, ...fields])) }
}

export class BliveChatIdentities {
  private readonly entries = new Map<string, Identity>()
  private readonly prefix: string

  constructor(
    private readonly room: string,
    private readonly directory: string,
    memory: PersistedMemory,
    private readonly stop: (issues: IdentityIssue[]) => void,
  ) {
    this.prefix = blivechatSource + ':' + room + ':'
    this.restore()
    // A saved withdrawal is evidence of intent, never a live prompt reference.
    for (const id of memory.revokedEventIds ?? []) {
      if (!this.owns(id)) continue
      const row = this.entries.get(id) ?? { kind: 'sc' }
      if (row.kind !== 'sc') row.conflict = true
      row.deleted = true
      this.retain(id, row)
    }

    // Collect references first. A missing type on a separate reply must not be
    // hidden by an SC encountered earlier in history or in a pending batch.
    type Reference = Identity['kind'] | 'summary' | 'profile'
    const live = new Map<string, Set<Reference>>()
    const note = (id: string, ref: Reference) => {
      if (!this.owns(id)) return
      const refs = live.get(id) ?? new Set<Reference>()
      refs.add(ref)
      live.set(id, refs)
    }
    for (const { eventId, kind } of [...(memory.history ?? []), ...(memory.pendingSummary ?? [])])
      if (eventId) note(eventId, kind && kind !== 'idle' ? kind : 'unknown')
    for (const id of memory.summarizedEventIds ?? []) note(id, 'summary')
    for (const profile of Object.values(memory.profiles))
      for (const id of profile.traitEventIds ?? []) if (id) note(id, 'profile')

    const issues: IdentityIssue[] = []
    for (const [id, refs] of live) {
      const previous = this.entries.get(id)
      const kinds = [...refs].filter(r => r !== 'summary' && r !== 'profile' && r !== 'unknown').sort()
      const first: Identity = { kind: kinds[0] ?? 'unknown' }
      const known = previous && previous.kind !== 'unknown' ? previous : first
      const mismatch = kinds.find(kind => kind !== known.kind)
      if (previous?.conflict || previous?.deleted || mismatch) {
        issues.push({ reason: 'conflict', id, previous: mismatch ? known : previous ?? first,
          incoming: { kind: mismatch ?? first.kind } })
        continue
      }

      // A summary can be the sole remaining reference to a known SC. A reply
      // still in history/pending has not entered that summary. Viewer traits
      // are not proof of an SC either. Keep ambiguity across later compaction.
      if (known.kind === 'sc' && (previous?.kind === 'unknown' || refs.has('unknown') ||
          refs.has('profile') || (refs.has('sc') && refs.has('summary')))) known.ambiguous = true
      this.retain(id, known)
    }
    if (issues.length) {
      this.stop(issues)
      throw Error('BliveChat identity conflict in retained memory')
    }
  }

  private owns(id: string): boolean {
    return id.startsWith(this.prefix) && bridgeIdPattern.test(id.slice(this.prefix.length))
  }

  private retain(id: string, row: Identity): void {
    if (this.entries.size >= identityLimit && !this.entries.has(id)) throw Error('BliveChat identity capacity exceeded')
    this.entries.set(id, row)
  }

  private restore(): void {
    const file = join(this.directory, filename)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat) return
    const invalid = Error('Invalid BliveChat identity inventory')
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw invalid
    let data: unknown
    try { data = JSON.parse(readFileSync(file, 'utf8')) } catch { throw invalid }
    if (!isRecord(data) || data.room !== this.room || !Array.isArray(data.members) ||
        data.members.length > identityLimit) throw invalid
    for (const row of data.members) {
      if (!isRecord(row)) throw invalid
      const { id, kind, fingerprint, deleted, conflict, ambiguous } = row
      if (typeof id !== 'string' || !this.owns(id) || this.entries.has(id) ||
          (kind !== 'chat' && kind !== 'sc' && kind !== 'gift' && kind !== 'guard' && kind !== 'unknown') ||
          (fingerprint !== undefined && (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(fingerprint))) ||
          (deleted !== undefined && deleted !== true) || (conflict !== undefined && conflict !== true) ||
          (ambiguous !== undefined && (ambiguous !== true || kind !== 'sc')) ||
          (kind === 'unknown' && fingerprint !== undefined) || (deleted && kind !== 'sc' && !conflict)) throw invalid
      this.entries.set(id, { kind, fingerprint, deleted, conflict, ambiguous })
    }
  }

  async close(): Promise<void> {
    if (!this.entries.size) return
    const members = Array.from(this.entries, ([id, row]) => ({ id, ...row }))
    await writeJsonAtomic(this.directory, filename, 'blivechat-identities', { room: this.room, members },
      'blivechat.identities_cleanup')
    this.entries.clear()
  }

  private add(id: string, incoming: Identity, issues: IdentityIssue[]): boolean {
    if (this.entries.size >= identityLimit) {
      issues.push({ reason: 'capacity', id, incoming })
      return false
    }
    this.entries.set(id, incoming)
    return true
  }

  admit(event: WorldEvent, raw: Record<string, unknown>) {
    const incoming = describe(event, raw)
    const previous = this.entries.get(event.id)
    if (!previous) {
      const issues: IdentityIssue[] = []
      if (this.add(event.id, incoming, issues)) return 'accept'
      this.stop(issues)
    } else {
      if (matches(previous, incoming.kind)) {
        // A delete can precede the SC, and outlive the kernel's bounded tombstone.
        if (previous.deleted) previous.fingerprint ??= incoming.fingerprint
        if (previous.fingerprint === incoming.fingerprint) return previous.deleted ? 'deleted' : 'duplicate'
      }
      previous.conflict = true
      this.stop([{ reason: 'conflict', id: event.id, previous, incoming }])
    }
    return 'conflict'
  }

  // Keep the first identity. Even a first sighting that failed to decode must
  // block a same-batch delete before the stop callback can re-enter.
  quarantine(rawId: string, kind: 'gift' | 'guard' | 'sc'): void {
    const id = this.prefix + rawId
    const previous = this.entries.get(id)
    const incoming: Identity = { kind, conflict: true }
    const issues: IdentityIssue[] = []
    if (previous) previous.conflict = true
    if (previous || this.add(id, incoming, issues))
      issues.push({ reason: 'invalid_frame', id, previous, incoming })
    this.stop(issues)
  }

  deletions(ids: readonly string[]): string[] {
    const issues: IdentityIssue[] = [], allowed: string[] = []
    for (const id of new Set(ids)) {
      const previous = this.entries.get(id)
      const incoming: Identity = { kind: 'sc', deleted: true }
      if (!previous) {
        if (this.add(id, incoming, issues)) allowed.push(id)
      } else {
        previous.deleted = true
        if (matches(previous, 'sc')) allowed.push(id)
        else {
          previous.conflict = true
          issues.push({ reason: 'conflict', id, previous, incoming })
        }
      }
    }
    if (issues.length) this.stop(issues)
    return allowed
  }
}
