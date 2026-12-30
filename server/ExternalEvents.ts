import { createHash, timingSafeEqual } from 'node:crypto'
import { pluginIdentifierPattern, pluginIdPattern } from '../contracts/chatIdentity'
import { maxExternalSources } from '../contracts/externalSources'
import { giftText, type WorldEvent } from '../contracts/index'
import type { Config } from './config'
import { clean, makeWorld } from './input/chat'
import { decodePluginChat, normalizePluginChat } from './input/published'
import { priority } from './ReplyCandidates'
import type { TurnRuntime } from './TurnRuntime'
import { isRecord } from './types'

type Policy = { room: string; grants: ReadonlySet<string>; paidUnits: ReadonlySet<string>; maxPriority: number }
type Credential = { token: Buffer; policy?: Policy }
const revokeGrant = 'message.revoke.own'
const grantsV2 = new Set(['chat.publish', 'gift.publish', revokeGrant])
const validUnit = (unit: unknown): unit is string => typeof unit === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/u.test(unit)

function parse(value: string | undefined, name: string, empty: unknown): unknown {
  if (!value?.trim()) return empty
  try { return JSON.parse(value) } catch { throw new Error('invalid ' + name + ' JSON') }
}

function bindings(value?: string) {
  const rows = parse(value, 'VTUBER_EVENT_SOURCES_V2', [])
  const policies = new Map<string, Policy>()
  if (!Array.isArray(rows) || rows.length > maxExternalSources) throw new Error('invalid VTUBER_EVENT_SOURCES_V2')
  for (const row of rows) {
    if (!isRecord(row) || Object.keys(row).length !== ('paidUnits' in row ? 5 : 4) ||
        typeof row.source !== 'string' || !pluginIdPattern.test(row.source) || policies.has(row.source) ||
        typeof row.room !== 'string' || !pluginIdentifierPattern.test(row.room) ||
        !Array.isArray(row.grants) || row.grants.length > grantsV2.size || row.grants.some(g => !grantsV2.has(g)) ||
        typeof row.maxPriority !== 'number' || !Number.isInteger(row.maxPriority) || row.maxPriority < 0 || row.maxPriority > 5)
      throw new Error('invalid V2 event source binding')
    const grants = new Set<string>(row.grants)
    const units = 'paidUnits' in row ? row.paidUnits : []
    if (grants.size !== row.grants.length || !Array.isArray(units) || units.length > 16 ||
        !units.every(validUnit) || (units.length && !grants.has('gift.publish')))
      throw new Error('invalid V2 event source grants or units')
    const paidUnits = new Set<string>(units)
    if (paidUnits.size !== units.length) throw new Error('duplicate V2 paid unit')
    policies.set(row.source, { room: row.room, grants, paidUnits, maxPriority: row.maxPriority })
  }
  return policies
}

// Resolve a single version per source at startup. A missing V2 binding must never fall back to V1.
export function externalTokens(v1?: string, v2?: string, sources?: string) {
  const tokens = new Map<string, Credential>()
  const policies = bindings(sources)
  function add(value: string | undefined, name: string, required?: Map<string, Policy>) {
    const config = parse(value, name, {})
    if (!isRecord(config) || tokens.size + Object.keys(config).length > maxExternalSources)
      throw new Error('invalid or too many sources in ' + name)
    for (const [source, key] of Object.entries(config)) {
      const policy = required?.get(source)
      if (required && !policy) throw new Error('unbound V2 event token')
      if (!pluginIdPattern.test(source) || tokens.has(source) || typeof key !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/u.test(key))
        throw new Error('invalid or duplicate event source or token')
      const token = Buffer.from(key)
      if ([...tokens.values()].some(other => other.token.equals(token))) throw new Error('non-unique event token')
      tokens.set(source, { token, policy })
      required?.delete(source)
    }
  }
  add(v1, 'VTUBER_EVENT_TOKENS')
  add(v2, 'VTUBER_EVENT_TOKENS_V2', policies)
  if (policies.size) throw new Error('missing V2 event token')
  return tokens
}

// Node 22+ exposes the original numeric token. Keep invalid fields present until after authorization.
function giftNumber(key: string, value: unknown, context?: { source?: string }) {
  if ((key === 'quantity' || key === 'amount') && typeof value === 'number' &&
      !/^[0-9]+$/u.test(context?.source ?? '')) return null
  return value
}

function decodeGift(payload: Record<string, unknown>, policy: Policy) {
  const { viewerId, nickname, giftId, giftName, quantity, value, messageId } = payload
  if (Object.keys(payload).length !== 5 + Number('value' in payload) + Number('messageId' in payload) ||
      typeof viewerId !== 'string' || !pluginIdentifierPattern.test(viewerId) ||
      typeof nickname !== 'string' || nickname.length > 128 ||
      typeof giftId !== 'string' || !pluginIdentifierPattern.test(giftId) ||
      typeof giftName !== 'string' || giftName.length > 256 ||
      typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity <= 0 ||
      (messageId !== undefined && (typeof messageId !== 'string' || !pluginIdentifierPattern.test(messageId)))) return null
  const name = clean(giftName, 80)
  if (!name) return null
  let paid = false
  if (value !== undefined) {
    if (!isRecord(value) || Object.keys(value).length !== 2 || !validUnit(value.unit) ||
        typeof value.amount !== 'number' || !Number.isSafeInteger(value.amount) || value.amount < 0) return null
    paid = value.amount > 0 && policy.paidUnits.has(value.unit)
  }
  return { viewerId, nickname, paid, gift: { room: policy.room, id: giftId, name, count: quantity } }
}

// A grant requires a writer. Only the coordinator can actually withdraw a message.
export function externalRevocations(turn: Pick<TurnRuntime, 'context' | 'revokeEvents'>) {
  const { context } = turn
  if (!context.hasWriter) return
  return {
    status: (key: string) => context.revocationStatus(key),
    revoke(key: string) {
      // Reserve the last available slot for a built-in SC. Saved history is evictable.
      const { revokedLimit, revokedCount } = context.getCounts()
      let free = revokedLimit - revokedCount
      if (free < 2) {
        for (const id of context.exportState().revokedEventIds ?? [])
          if (context.revocationStatus(id) === 'saved' && ++free >= 2) break
      }
      return free >= 2 && !turn.revokeEvents([key], 'message').rejected.has(key)
    },
  }
}

const pendingPerSource = 50
// Leave room for other inputs in the shared filter RPCs and window, across both HTTP versions.
const burst = { total: 16, perSource: 8, perViewer: 2, holdMs: 100 }

export class ExternalEvents {
  private readonly recent = new Set<Pick<WorldEvent, 'source' | 'uid'>>()
  private readonly targets = new Map<string, Set<string>>()

  constructor(
    private readonly tokens: ReadonlyMap<string, Credential>,
    private readonly config: Pick<Config, 'mentions' | 'keywords'>,
    private readonly accept: (event: WorldEvent) => void,
    private readonly revocations?: ReturnType<typeof externalRevocations>,
  ) {
    if (!revocations && [...tokens.values()].some(c => c.policy?.grants.has(revokeGrant)))
      throw new Error('V2 message revocation requires memory persistence')
  }

  get hasPendingRevocations() {
    for (const keys of this.targets.values())
      for (const key of keys) if (this.revocations!.status(key) === 'pending') return true
    return false
  }

  get sources() { return this.tokens.keys() }

  private *forVersion(version: 1 | 2) {
    for (const [source, { token, policy }] of this.tokens) {
      if (version === (policy ? 2 : 1)) yield { source, token }
    }
  }

  enabled(version: 1 | 2) {
    return !this.forVersion(version).next().done
  }

  authenticate(authorization: string | undefined, version: 1 | 2): string | null {
    const match = /^Bearer ([A-Za-z0-9_-]{32,128})$/iu.exec(authorization ?? '')
    if (!match) return null
    const provided = Buffer.from(match[1])
    for (const { source, token } of this.forVersion(version)) {
      if (token.length === provided.length && timingSafeEqual(token, provided)) return source
    }
    return null
  }

  allowRewrite(event: WorldEvent) {
    if (!event.source.startsWith('external:')) return
    const policy = this.tokens.get(event.source.slice('external:'.length))?.policy
    if (policy) return (tags: WorldEvent['tags']) => priority({ ...event, tags }) <= policy.maxPriority
  }

  submit(source: string, body: string): 202 | 400 | 403 | 422 | 429 | 503 | 'pending' | 'saved' {
    const credential = this.tokens.get(source)
    if (!credential) return 403
    const { policy } = credential
    let raw: unknown
    try { raw = JSON.parse(body, policy ? giftNumber : undefined) } catch { return 400 }
    if (!isRecord(raw) || raw.schemaVersion !== (policy ? 2 : 1) || !Number.isSafeInteger(raw.ts) || Number(raw.ts) <= 0 ||
        typeof raw.source !== 'string' || typeof raw.type !== 'string' ||
        !isRecord(raw.payload) || Object.keys(raw).length !== (policy ? 7 : 5)) return 400
    if (policy && (!pluginIdPattern.test(raw.source) ||
        typeof raw.roomId !== 'string' || !pluginIdentifierPattern.test(raw.roomId) ||
        typeof raw.eventId !== 'string' || !pluginIdentifierPattern.test(raw.eventId))) return 400
    if (source !== raw.source || (policy && raw.roomId !== policy.room)) return 403
    const { payload, type } = raw
    const origin = 'external:' + source
    const eventKey = (kind: 'message' | 'gift', id = raw.eventId) => {
      const key = JSON.stringify([policy!.room, kind, id])
      return origin + ':v2:' + createHash('sha256').update(key).digest('hex')
    }
    if (policy && type === 'message_delete') {
      if (!policy.grants.has(revokeGrant)) return 403
      const id = payload.targetMessageId
      if (Object.keys(payload).length !== 1 || typeof id !== 'string' || !pluginIdentifierPattern.test(id)) return 400
      return this.withdraw(source, eventKey('message', id))
    }
    if (type !== 'chat' && !(policy && type === 'gift')) return 422
    if (policy && !policy.grants.has(type + '.publish')) return 403
    let event: WorldEvent | null
    if (policy && type === 'gift') {
      const input = decodeGift(payload, policy)
      if (!input) return 400
      const { gift, viewerId, nickname, paid } = input
      event = makeWorld(paid ? 'gift' : 'free_gift', giftText(gift), nickname, origin + ':' + viewerId,
        eventKey('gift'), Number(raw.ts), origin, this.config, { gift })
    } else {
      if (Object.keys(payload).length !== (policy ? 3 : 4)) return 400
      const chat = decodePluginChat(policy ? { ...payload, messageId: raw.eventId } : payload)
      if (!chat) return 400
      event = normalizePluginChat(chat, source, Number(raw.ts), this.config, 'external')
      if (policy && event) event.id = eventKey('message')
    }
    if (!event || !event.nickname) return 400
    if (policy && priority(event) > policy.maxPriority) return 403
    return this.admit(event)
  }

  private withdraw(source: string, key: string) {
    const { status, revoke } = this.revocations!
    const existing = status(key)
    if (existing) return existing

    // Index keys only. Polling must not refresh retention, reschedule a save or consume burst slots.
    const targets = this.targets.get(source) ?? new Set<string>()
    if (targets.size >= pendingPerSource) {
      for (const id of targets) if (status(id) !== 'pending') targets.delete(id)
      if (targets.size >= pendingPerSource) return 429
    }
    // Reserve before the writer or an observer can synchronously submit another request.
    this.targets.set(source, targets.add(key))
    if (revoke(key)) return 202
    targets.delete(key)
    return 503
  }

  private admit(event: WorldEvent): 202 | 429 {
    if (this.recent.size >= burst.total) return 429
    let bySource = 0, byViewer = 0
    for (const slot of this.recent) {
      if (slot.source !== event.source) continue
      bySource++
      if (slot.uid === event.uid) byViewer++
    }
    if (bySource >= burst.perSource || byViewer >= burst.perViewer) return 429

    const slot = { source: event.source, uid: event.uid }
    this.recent.add(slot)
    try {
      this.accept(event)
    } finally {
      // Reserve through reentry. Arm after dispatch so delayed filter timeouts get to run first.
      setTimeout(() => this.recent.delete(slot), burst.holdMs).unref()
    }
    return 202
  }
}
