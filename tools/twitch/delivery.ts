import { Agent, request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import type { Chat, Settings } from './api'

export const capacity = 8
const lifetime = 2000

// One short FIFO per source. The head counts towards capacity until its last attempt finishes.
export class Delivery {
  private readonly agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 })
  private readonly queue: Chat[] = []
  private readonly stop = new AbortController()

  constructor(
    private readonly config: Settings,
    private readonly recent: Set<string>,
    private readonly report: (code: string) => void,
    private readonly authorized: () => boolean,
  ) {}

  accept(chat: Chat) {
    if (this.stop.signal.aborted) return
    const notice = 'n:' + chat.notice
    const message = 'm:' + chat.payload.messageId
    if (this.recent.has(notice) || this.recent.has(message)) return this.report('duplicate')
    if (this.queue.length >= capacity) return this.report('overflow')
    // Reserve both identities before the first write, including when the response will be lost.
    this.recent.add(notice)
    this.recent.add(message)
    while (this.recent.size > 2 * 1024) this.recent.delete(this.recent.values().next().value!)
    if (this.queue.push(chat) === 1) void this.drain()
  }

  private async drain() {
    const { signal } = this.stop
    while (this.queue.length && !signal.aborted) {
      const { ts, payload, received } = this.queue[0]
      const body = JSON.stringify({ schemaVersion: 1, source: this.config.source, type: 'chat', ts, payload })
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const left = Math.floor(received + lifetime - performance.now())
          if (!this.authorized() || left <= 0) { this.report('expired'); break }
          const status = await this.post(body, left)
          if (signal.aborted) return
          if (status === 202) { this.report('accepted'); break }
          this.report('local_' + status)
          if (attempt || (status !== 429 && status !== 503)) break
          if (received + lifetime - performance.now() <= 150) { this.report('expired'); break }
          await delay(150, undefined, { signal })
        }
      } catch {
        // The server may already have accepted the message. Never retry on a lost response.
        if (!signal.aborted) this.report('unknown')
      }
      this.queue.shift()
    }
  }

  private async post(body: string, remaining: number) {
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), remaining)
    try {
      return await new Promise<number>((resolve, reject) => {
        // An unexpected protocol upgrade can close the request without a response or error event.
        const closed = () => reject(Error('V1 closed without a response'))
        const req = request({
          agent: this.agent, hostname: '127.0.0.1', port: this.config.port, path: '/v1/events', method: 'POST',
          headers: { Authorization: 'Bearer ' + this.config.local, 'Content-Type': 'application/json' },
          signal: AbortSignal.any([this.stop.signal, timeout.signal]),
        }, response => {
          req.off('close', closed)
          response.once('error', reject)
          response.once('end', () => resolve(response.statusCode!))
          response.resume()
        })
        req.once('close', closed)
        req.once('error', error => {
          req.off('close', closed)
          reject(error)
        })
        req.end(body)
      })
    } finally {
      clearTimeout(timer)
    }
  }

  close() {
    this.stop.abort()
    this.queue.length = 0
    this.agent.destroy()
  }
}
