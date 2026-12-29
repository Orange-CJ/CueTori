import { createHash, timingSafeEqual } from 'node:crypto'
import { pluginIdentifierPattern, pluginIdPattern } from '../contracts/chatIdentity'
import { maxExternalSources } from '../contracts/externalSources'
import type { WorldEvent } from '../contracts/index'
import type { Config } from './config'
import { decodePluginChat, normalizePluginChat } from './input/published'
import { priority } from './ReplyCandidates'
import { isRecord } from './types'

type Policy = { room: string; chat: boolean; maxPriority: number }
type Credential = { token: Buffer; policy?: Policy }

function parse(value: string | undefined, name: string, empty: unknown): unknown {
  if (!value?.trim()) return empty
  try { return JSON.parse(value) } catch { throw new Error('invalid ' + name + ' JSON') }
}

function bindings(value?: string) {
  const rows = parse(value, 'VTUBER_EVENT_SOURCES_V2', [])
  const policies = new Map<string, Policy>()
  if (!Array.isArray(rows) || rows.length > maxExternalSources) throw new Error('invalid VTUBER_EVENT_SOURCES_V2')
  for (const row of rows) {
    if (!isRecord(row) || Object.keys(row).length !== 4 ||
        typeof row.source !== 'string' || !pluginIdPattern.test(row.source) || policies.has(row.source) ||
        typeof row.room !== 'string' || !pluginIdentifierPattern.test(row.room) ||
        !Array.isArray(row.grants) || row.grants.length > 1 || row.grants.some(g => g !== 'chat.publish') ||
        typeof row.maxPriority !== 'number' || !Number.isInteger(row.maxPriority) || row.maxPriority < 0 || row.maxPriority > 5)
      throw new Error('invalid V2 event source binding')
    policies.set(row.source, { room: row.room, chat: row.grants.length === 1, maxPriority: row.maxPriority })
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

// Leave room for other inputs in the shared filter RPCs and window, across both HTTP versions.
const burst = { total: 16, perSource: 8, perViewer: 2, holdMs: 100 }

export class ExternalEvents {
  private readonly recent = new Set<{ source: string; viewerId: string }>()

  constructor(
    private readonly tokens: ReadonlyMap<string, Credential>,
    private readonly config: Pick<Config, 'mentions' | 'keywords'>,
    private readonly accept: (event: WorldEvent) => void,
  ) {}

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

  submit(source: string, body: string): 202 | 400 | 403 | 422 | 429 {
    const credential = this.tokens.get(source)
    if (!credential) return 403
    const { policy } = credential
    let raw: unknown
    try { raw = JSON.parse(body) } catch { return 400 }
    if (!isRecord(raw) || raw.schemaVersion !== (policy ? 2 : 1) || !Number.isSafeInteger(raw.ts) || Number(raw.ts) <= 0 ||
        typeof raw.source !== 'string' || typeof raw.type !== 'string' ||
        !isRecord(raw.payload) || Object.keys(raw).length !== (policy ? 7 : 5)) return 400
    if (policy && (!pluginIdPattern.test(raw.source) ||
        typeof raw.roomId !== 'string' || !pluginIdentifierPattern.test(raw.roomId) ||
        typeof raw.eventId !== 'string' || !pluginIdentifierPattern.test(raw.eventId))) return 400
    if (source !== raw.source || (policy && raw.roomId !== policy.room)) return 403
    if (raw.type !== 'chat') return 422
    if (policy && !policy.chat) return 403
    if (Object.keys(raw.payload).length !== (policy ? 3 : 4)) return 400
    const chat = decodePluginChat(policy ? { ...raw.payload, messageId: raw.eventId } : raw.payload)
    if (!chat) return 400
    const event = normalizePluginChat(chat, source, Number(raw.ts), this.config, 'external')
    if (!event) return 400
    if (policy) {
      if (priority(event) > policy.maxPriority) return 403
      const key = JSON.stringify([policy.room, 'message', chat.messageId])
      event.id = event.source + ':v2:' + createHash('sha256').update(key).digest('hex')
    }
    if (this.recent.size >= burst.total) return 429
    let bySource = 0, byViewer = 0
    for (const slot of this.recent) {
      if (slot.source !== source) continue
      bySource++
      if (slot.viewerId === chat.viewerId) byViewer++
    }
    if (bySource >= burst.perSource || byViewer >= burst.perViewer) return 429

    const slot = { source, viewerId: chat.viewerId }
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
