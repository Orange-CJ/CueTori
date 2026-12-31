import { link, mkdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { blivechatSource } from '../../contracts/chatIdentity'
import type { WorldEvent } from '../../contracts/index'
import type { PaidFact } from '../turn/diagnostics'
import { normalizeEventId } from '../types'
import { digest } from './bilibili'

const limit = 1 << 20
const footer = (n: number, complete: boolean) => '],"n":' + n + ',"complete":' + Number(complete) + '}'

// A write-only observer for one protected run. No business object or per-id index survives append.
export class BliveChatEvidence {
  private readonly bytes = Buffer.alloc(limit)
  private used: number
  private count = 0
  private batch = 0
  private check = 0
  private incomplete = false
  private frozen = false

  private constructor(private readonly dir: string, private readonly session: string, private readonly prefix: string) {
    this.used = this.bytes.write('{"v":1,"session":' + JSON.stringify(session) + ',"rows":[')
  }

  static async open(runtime: string, session: string, room: string): Promise<BliveChatEvidence> {
    const dir = join(runtime, 'blivechat-evidence.' + session + '.local.d')
    await mkdir(dir, { mode: 0o700 })
    return new BliveChatEvidence(dir, session, blivechatSource + ':' + room + ':')
  }

  // A failed shutdown phase can still be followed by valid per-target confirmations.
  markIncomplete(): void {
    if (this.incomplete) return
    this.incomplete = true
    console.error('blivechat.evidence_incomplete')
  }

  private freezePrefix(): void {
    this.frozen = true
    this.markIncomplete()
  }

  private append(make: () => object): void {
    if (this.frozen) return
    try {
      const row = (this.count ? ',' : '') + JSON.stringify(make())
      if (this.used + Buffer.byteLength(row) + footer(this.count + 1, true).length > limit)
        return this.freezePrefix()
      this.used += this.bytes.write(row, this.used)
      this.count++
    } catch { this.freezePrefix() }
  }

  private key = (id: string) => digest(JSON.stringify([this.session, normalizeEventId(id)]))

  seen(event: WorldEvent, connection: number, path: 'buffer' | 'overflow' | 'tail'): void {
    const kind = event.tags[0]
    if (event.source !== blivechatSource || !event.id.startsWith(this.prefix) || kind === 'chat') return
    this.append(() => ({ type: 'seen', key: this.key(event.id), connection, kind, quantity: event.gift?.count, path }))
  }

  paidFact = (fact: PaidFact): void => {
    if (fact.source !== blivechatSource || this.frozen) return
    if (fact.type === 'input') {
      if (fact.key.startsWith(this.prefix)) this.append(() => ({ type: 'input', key: this.key(fact.key) }))
      return
    }
    if (!fact.keys.every(id => id.startsWith(this.prefix))) return
    this.append(() => {
      const keys = fact.keys.map(this.key)
      return fact.type === 'receipt'
        ? { type: fact.type, keys, id: fact.id, outcome: fact.outcome, quantity: fact.quantity }
        : { type: fact.type, keys, turn: fact.turn, retry: fact.retry, accepted: fact.accepted,
            started: fact.started, ended: fact.ended, cut: fact.cut }
    })
  }

  nextBatch(): number { return ++this.batch }

  register(batch: number, id: string, state: 'rejected' | 'existing' | 'pending' | 'new'): void {
    this.append(() => ({ type: 'register', batch, key: this.key(id), state }))
  }

  // A shared write can cover keys from several batches. Its check number is independent.
  confirm(ids: Set<string>, ok: boolean, unresolved?: Set<string>): void {
    const check = ++this.check
    for (const id of ids) this.append(() => ({ type: 'confirm', check, key: this.key(id),
      state: !ok ? 'failed' : unresolved?.has(id) ? 'unconfirmed' : 'saved' }))
  }

  // Only publish a flushed file, with no replacement. A late link without the seal notice
  // is provisional. Nothing here retries, changes the exit code or buys extra grace time.
  async seal(deadline: number): Promise<void> {
    this.frozen = true
    const remaining = Math.floor(deadline - performance.now())
    if (remaining <= 0) return this.markIncomplete()
    const stop = new AbortController()
    const timer = setTimeout(() => stop.abort(), remaining)
    const publish = async () => {
      const tmp = join(this.dir, 'record.local.tmp')
      this.used += this.bytes.write(footer(this.count, !this.incomplete), this.used)
      await writeFile(tmp, this.bytes.subarray(0, this.used),
        { flag: 'wx', mode: 0o600, flush: true, signal: stop.signal })
      if (performance.now() >= deadline || stop.signal.aborted) throw new Error('deadline')
      await link(tmp, join(this.dir, 'record.local.json'))
      // An in-flight link cannot be cancelled. Keep the temporary name on a late publication.
      if (performance.now() >= deadline || stop.signal.aborted) throw new Error('deadline')
      await unlink(tmp)
    }
    try {
      await Promise.race([publish(), new Promise<never>((_, reject) =>
        stop.signal.addEventListener('abort', () => reject(stop.signal.reason), { once: true }))])
      if (performance.now() >= deadline) return this.markIncomplete()
      console.log(JSON.stringify({ type: 'blivechat.evidence_sealed', complete: !this.incomplete }))
    } catch {
      console.error('blivechat.evidence_write_failed')
    } finally { clearTimeout(timer) }
  }
}
