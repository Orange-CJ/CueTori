import { createServer, type Server } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type RawData } from 'ws'
import type { WorldEvent } from '../contracts/index'
import type { Config } from './config'
import type { BliveChatHandoff } from './BliveChatHandoff'
import { defaultBlivechatPort, readBliveChatBridgeFile } from './config-source.mjs'
import type { Recorder } from './DanmakuClient'
import { bridgeTargetId, decodeFrame, digest } from './input/bilibili'
import type { Metrics } from './Metrics'
import { Channel, isRecord, notify, notifyCount } from './types'
import type { BliveChatIdentities } from './input/BliveChatIdentities'
import { blivechatSource } from '../contracts/chatIdentity'

export interface BliveChatBridgeConfig {
  port: number; token: string; room: string; strictHandoff?: boolean; localEvidence?: boolean
}

export function parseBliveChatBridgeConfig(
  raw: unknown,
  room: string,
  kernelPort: number,
  blivechatPort = defaultBlivechatPort
): BliveChatBridgeConfig {
  if (raw === null || typeof raw !== 'object') throw new Error('Invalid BliveChat bridge config')
  const { port, token, room: bridgeRoom, strictHandoff, localEvidence } = raw as Record<string, unknown>
  if (
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    port === kernelPort ||
    port === blivechatPort
  )
    throw new Error('BliveChat bridge needs a separate TCP port')
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/iu.test(token)) throw new Error('Invalid BliveChat bridge token')
  if (typeof bridgeRoom !== 'string' || !/^[1-9]\d{0,14}$/u.test(bridgeRoom) || bridgeRoom !== room)
    throw new Error('BliveChat bridge room must match config.room')
  if (strictHandoff !== undefined && typeof strictHandoff !== 'boolean') throw new Error('Invalid BliveChat strictHandoff')
  if (localEvidence !== undefined && (typeof localEvidence !== 'boolean' || (localEvidence && !strictHandoff)))
    throw new Error('BliveChat localEvidence requires a boolean and protected startup')
  return { port, token, room: bridgeRoom, ...(strictHandoff ? { strictHandoff } : {}),
    ...(localEvidence ? { localEvidence } : {}) }
}

export async function loadBliveChatBridgeConfig(
  path: string,
  room: string,
  kernelPort: number,
  blivechatPort = defaultBlivechatPort
): Promise<BliveChatBridgeConfig> {
  return parseBliveChatBridgeConfig(await readBliveChatBridgeFile(path), room, kernelPort, blivechatPort)
}

export class BliveChatInput {
  private readonly queue = new Channel<WorldEvent>(64)
  private ws: WebSocketServer | null = null
  private server: Server | null = null
  private binding: Promise<number> | null = null
  private closing: Promise<void> | null = null
  private stopped = false
  private readonly identities?: BliveChatIdentities
  private active = false
  private roomReady = false

  constructor(
    private readonly config: Config,
    private readonly metrics: Metrics,
    private readonly observer: (source: string, raw: Record<string, unknown>) => void,
    private readonly bridge: BliveChatBridgeConfig,
    private readonly recorder: Recorder | null,
    private readonly onRevoke: (ids: readonly string[]) => void = () => {},
    private readonly handoff?: BliveChatHandoff
  ) {
    if (Boolean(bridge.strictHandoff) !== Boolean(handoff)) throw new Error('BliveChat handoff not configured')
    if (Boolean(bridge.localEvidence) !== Boolean(handoff?.evidence)) throw new Error('BliveChat localEvidence mismatch')
    this.identities = handoff?.openRoom(bridge.room)
  }

  private observe(source: string, data: Record<string, unknown>): void {
    notify('blivechat.observe', () => this.observer(source, data))
  }

  private syncRoomFault(): void {
    if (!this.active || this.stopped) return
    if (this.roomReady) this.metrics.faults.delete('bili_down')
    else this.metrics.faults.add('bili_down')
  }

  listen(): Promise<number> {
    if (this.stopped) return Promise.reject(new Error('BliveChat input stopped'))
    return this.binding ??= this.bind()
  }

  private async bind(): Promise<number> {
    const ws = new WebSocketServer({ noServer: true, maxPayload: 8192 })
    const server = createServer((_req, res) => { res.writeHead(404).end() })
    this.ws = ws
    this.server = server
    const expected = Buffer.from(`Bearer ${this.bridge.token}`)
    let serial = 0
    server.on('upgrade', (req, wire, head) => {
      const reject = (status: string) => {
        wire.once('error', () => wire.destroy())
        wire.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`)
      }
      const credential = Buffer.from(req.headers.authorization ?? '')
      if (req.url !== '/events' || credential.length !== expected.length || !timingSafeEqual(credential, expected)) {
        return reject('403 Forbidden')
      }
      if (this.handoff?.signal.aborted) return reject('503 Service Unavailable')
      if (ws.clients.size > 0) return reject('409 Conflict')
      ws.handleUpgrade(req, wire, head, client => {
        const connection = ++serial
        const evidence = this.handoff?.evidence
        this.roomReady = false
        let closing: 'deletes' | 'closed' | undefined
        let closeTimer: ReturnType<typeof setTimeout> | null = null
        // A disconnected client cannot retire its successor or a pre-bound input.
        const gap = (id?: string) => {
          if (connection !== serial) return
          this.roomReady = false
          if (this.active && !this.stopped && !this.handoff?.signal.aborted)
            this.handoff?.fail('input_gap', id ? [id] : [])
        }
        const rejectClient = (code: number, id?: string) => {
          // On overload the socket may still deliver the rest of an authenticated batch.
          closing = code === 1013 ? 'deletes' : 'closed'
          if (closeTimer !== null) return
          gap(id)
          this.syncRoomFault()
          client.close(code)
          closeTimer = setTimeout(() => client.terminate(), 1000)
          closeTimer.unref()
        }
        this.observe('blivechat', { type: 'connected', connection })
        client.on('error', () => {
          closing = 'closed'
          gap()
          client.terminate()
        })
        client.on('close', () => {
          closing = 'closed'
          if (closeTimer !== null) {
            clearTimeout(closeTimer)
            closeTimer = null
          }
          if (connection !== serial) return
          gap()
          this.syncRoomFault()
          this.observe('blivechat', { type: 'disconnected', connection })
        })
        client.on('message', (bytes: RawData, isBinary: boolean) => {
          if (connection !== serial || closing === 'closed' || this.stopped) return
          if (isBinary) { rejectClient(1003); return }
          let frame: Record<string, unknown>
          try { frame = JSON.parse(bytes.toString()) } catch { rejectClient(1007); return }
          if (frame === null || typeof frame !== 'object' || frame.room !== this.bridge.room) return
          if (frame.type === 'room_ready' || frame.type === 'room_closed' || frame.type === 'room_gap') {
            const ready = frame.type === 'room_ready'
            // Even the first explicit init after a business frame may belong to a new session.
            if (closing || this.handoff?.signal.aborted) {
              if (this.handoff || !ready) closing = 'closed'
              return
            }
            if (!ready || this.roomReady) gap()
            this.roomReady = ready && !this.handoff?.signal.aborted
            this.syncRoomFault()
            const type = ready && !this.roomReady ? 'room_gap' : frame.type
            this.observe('blivechat', { type, connection, room: this.bridge.room })
            return
          }
          // listen() reserves the port before the old source finishes draining.
          if (!this.active || (!this.roomReady && closing !== 'deletes') || frame.type !== 'event') return
          const receivedAt = Date.now()
          const raw = frame.raw
          const { revoked, event } = decodeFrame(raw, receivedAt, blivechatSource, this.bridge.room, this.config)
          let recording = raw
          if (this.identities && isRecord(raw)) {
            if (raw.kind === 'sc_del') {
              if (!Array.isArray(raw.ids) || !raw.ids.length || raw.ids.length !== revoked.length)
                this.handoff!.fail('invalid_delete')
              const allowed = this.identities.deletions(revoked)
              if (!allowed.length) return
              // Stop on any conflict before the one call that can release a waiting window.
              this.handoff!.revoke(allowed)
              // The ordinary replay reader must never see the excluded targets.
              const prefix = blivechatSource + ':' + this.bridge.room + ':'
              recording = { kind: 'sc_del', ids: allowed.map(id => id.slice(prefix.length)) }
            } else if (event) {
              const result = this.identities.admit(event, raw)
              if (result !== 'accept') {
                notifyCount(this.metrics, 'input.blivechat_' + result)
                return
              }
            } else if (raw.kind === 'gift' || raw.kind === 'guard' || raw.kind === 'sc') {
              const id = bridgeTargetId(raw.id)
              if (id) this.identities.quarantine(id, raw.kind)
              else this.handoff!.fail('input_gap')
              return
            }
          }
          if ((closing || this.handoff?.signal.aborted) && !revoked.length) {
            // The tail of a 1013 batch was observed but never queued or recorded.
            if (closing === 'deletes' && event) this.handoff?.fail('input_gap', [event.id])
            if (event && evidence) notify('blivechat.tail', () => evidence.seen(event, connection, 'tail'))
            return
          }
          if (event && this.queue.length === this.queue.maxCapacity) {
            rejectClient(1013, event.id)
            if (evidence) notify('blivechat.overflow', () => evidence.seen(event, connection, 'overflow'))
            notifyCount(this.metrics, 'input.blivechat_backpressure')
            return
          }
          if (this.recorder && recording !== undefined) notify('blivechat.record', () =>
            this.recorder!.record(recording, receivedAt, blivechatSource, this.bridge.room))
          if (revoked.length) {
            if (!this.handoff) this.onRevoke(revoked)
            this.observe('blivechat', this.handoff
              ? { type: 'delete_received', connection, count: revoked.length }
              : { type: 'revoked', connection, ids: revoked })
            return
          }
          if (event === null) { notifyCount(this.metrics, 'input.filtered'); return }
          if (this.handoff?.signal.aborted) return
          void this.queue.push(event)
          if (evidence) notify('blivechat.buffer', () => evidence.seen(event, connection, 'buffer'))
          this.observe('blivechat', { type: 'received', connection, id: event.id,
            viewer: digest(event.uid!), tags: [...event.tags], kind: event.tags[0] })
        })
      })
    })
    try {
      await new Promise<void>((done, fail) => {
        const onError = (error: Error) => fail(error)
        server.once('error', onError)
        server.listen(this.bridge.port, '127.0.0.1', () => {
          server.off('error', onError)
          server.on('error', error => {
            this.metrics.count('input.blivechat_listener_error')
            console.error('blivechat.listener', error)
          })
          done()
        })
      })
      if (this.stopped) throw new Error('BliveChat input stopped')
      const port = (server.address() as AddressInfo).port
      this.observe('blivechat', { type: 'listening', port })
      return port
    } catch (error) {
      this.stopped = true
      this.queue.close()
      await this.release()
      throw error
    }
  }

  close(): Promise<void> {
    this.stopped = true
    this.queue.close()
    // A failed bind releases its own resources and reports the failure to listen().
    return this.closing ??= this.binding
      ? this.binding.then(() => this.release(), () => undefined)
      : Promise.resolve()
  }

  private async release(): Promise<void> {
    const ws = this.ws
    const server = this.server
    this.ws = null
    this.server = null
    if (ws !== null) {
      for (const client of ws.clients) client.terminate()
      ws.close()
    }
    if (server !== null && server.listening) {
      server.closeAllConnections?.()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
    if (this.active && this.identities) {
      try { await this.identities.close() } catch { this.handoff!.fail('identity_save') }
    }
  }

  async *events(signal: AbortSignal): AsyncGenerator<WorldEvent> {
    await this.listen()
    this.active = !signal.aborted
    this.syncRoomFault()
    const stop = () => {
      this.stopped = true
      this.queue.close()
    }
    signal.addEventListener('abort', stop, { once: true })
    try {
      if (signal.aborted) stop()
      yield* this.queue
    } finally {
      signal.removeEventListener('abort', stop)
      await this.close()
    }
  }
}
