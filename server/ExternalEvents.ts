import { timingSafeEqual } from 'node:crypto'
import { maxExternalSources } from '../contracts/externalSources'
import type { WorldEvent } from '../contracts/index'
import { pluginIdPattern } from '../contracts/plugin'
import type { Config } from './config'
import { decodePluginChat, normalizePluginChat } from './input/published'

const record = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

// The ingress credential is independent of the operator session and belongs to one source only.
export function externalTokens(value: string | undefined): Map<string, Buffer> {
  const tokens = new Map<string, Buffer>()
  if (!value?.trim()) return tokens
  let config: unknown
  try { config = JSON.parse(value) } catch { throw new Error('invalid VTUBER_EVENT_TOKENS JSON') }
  if (!record(config) || Object.keys(config).length > maxExternalSources) throw new Error('invalid VTUBER_EVENT_TOKENS')
  for (const [source, token] of Object.entries(config)) {
    if (!pluginIdPattern.test(source) || typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/u.test(token) ||
        [...tokens.values()].some(other => other.equals(Buffer.from(token))))
      throw new Error('invalid source or non-unique event token')
    tokens.set(source, Buffer.from(token))
  }
  return tokens
}

// Leave room for other inputs in the shared filter RPCs and window, across all V1 sources.
const burst = { total: 16, perSource: 8, perViewer: 2, holdMs: 100 }

export class ExternalEvents {
  private readonly recent = new Set<{ source: string; viewerId: string }>()

  constructor(
    private readonly tokens: ReadonlyMap<string, Buffer>,
    private readonly config: Pick<Config, 'mentions' | 'keywords'>,
    private readonly accept: (event: WorldEvent) => void,
  ) {}

  get sources() { return this.tokens.keys() }

  authenticate(authorization?: string): string | null {
    const match = /^Bearer ([A-Za-z0-9_-]{32,128})$/iu.exec(authorization ?? '')
    if (!match) return null
    const provided = Buffer.from(match[1])
    for (const [source, token] of this.tokens) {
      if (token.length === provided.length && timingSafeEqual(token, provided)) return source
    }
    return null
  }

  submit(source: string, body: string): 202 | 400 | 403 | 422 | 429 {
    let raw: unknown
    try { raw = JSON.parse(body) } catch { return 400 }
    if (!record(raw) || raw.schemaVersion !== 1 || !Number.isSafeInteger(raw.ts) || Number(raw.ts) <= 0 ||
        typeof raw.source !== 'string' || typeof raw.type !== 'string' ||
        !record(raw.payload) || Object.keys(raw).length !== 5) return 400
    if (source !== raw.source) return 403
    if (raw.type !== 'chat') return 422
    const chat = decodePluginChat(raw.payload)
    if (!chat || Object.keys(raw.payload).length !== 4) return 400
    const event = normalizePluginChat(chat, source, Number(raw.ts), this.config, 'external')
    if (!event) return 400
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
