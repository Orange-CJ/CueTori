import { createReadStream, createWriteStream, type WriteStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { initial } from '../contracts/index'
import { decodeFrame, isRecordingSource, normalizeRevocations } from './input/bilibili'
import { WorkerProcess } from './WorkerProcess'
import { Channel } from './types'
import type { Config } from './config'
import type { Metrics } from './Metrics'
import type { WorldEvent } from '../contracts/index'

// Match workers/bili.py. Keep SCs and their deletions in one FIFO.
const RECORDING_LIMIT = 1024
const RECORDING_REVOKE_RESERVE = 64

/** 有界录制写队列；不 await 磁盘阻塞直播输入。 */
export class Recorder {
  private stream: WriteStream
  private queue: string[] = []
  private writing = false
  private failed = false
  private closing: Promise<void> | null = null
  private started = performance.now()
  constructor(
    path: string,
    private readonly metrics: Metrics
  ) {
    this.stream = createWriteStream(path, { flags: 'wx' })
    this.stream.on('error', error => {
      this.failed = true
      this.queue = []
      metrics.faults.add('recording_io')
      console.error('recording_io', String(error))
    })
  }
  record(raw: unknown, ts: number, source: string, room: string): void {
    if (this.failed || this.closing !== null) return
    const queued = this.queue.length
    if (queued >= RECORDING_LIMIT && (
      queued >= RECORDING_LIMIT + RECORDING_REVOKE_RESERVE ||
      normalizeRevocations(raw, source, room).length === 0
    )) {
      this.metrics.count('recording.dropped')
      this.metrics.faults.add('recording_io')
      return
    }
    this.queue.push(
      JSON.stringify({ schemaVersion: 1, offsetMs: performance.now() - this.started, ts, source, room, raw }) + '\n'
    )
    if (!this.writing) void this.drain()
  }
  private async drain(): Promise<void> {
    this.writing = true
    try {
      while (this.queue.length && !this.failed)
        if (!this.stream.write(this.queue.shift()!)) await once(this.stream, 'drain')
    } catch (error) {
      this.failed = true
      this.metrics.faults.add('recording_io')
      console.error('recording_io', String(error))
    } finally {
      this.writing = false
    }
  }
  close(): Promise<void> {
    return this.closing ??= (async () => {
      while (this.writing) await delay(10)
      const stream = this.stream
      if (this.failed || stream.writableFinished || stream.destroyed) return
      await new Promise<void>(resolve => {
        stream.once('close', resolve)
        stream.end()
      })
    })()
  }
}
export class DanmakuClient {
  constructor(
    private readonly config: Config,
    private readonly metrics: Metrics,
    private readonly recorder: Recorder | null,
    private readonly workerArgs: readonly string[] | null = null,
    private readonly backoffBaseMs: number = initial.reconnectBaseMs,
    private readonly onRevoke: (ids: readonly string[]) => void = () => {}
  ) {}
  async *events(signal: AbortSignal): AsyncGenerator<WorldEvent> {
    let failures = 0
    while (!signal.aborted) {
      const queue = new Channel<WorldEvent>(64)
      let exited = false
      this.metrics.faults.add('bili_down')
      const worker = new WorkerProcess(
        this.config.python,
        this.workerArgs ? [...this.workerArgs] : ['workers/bili.py', this.config.room],
        async raw => {
          const e = raw as Record<string, unknown>
          if (e === null || typeof e !== 'object') {
            this.metrics.count('input.invalid')
            return
          }
          if (signal.aborted && e.type !== 'raw') return
          if (e.type === 'heartbeatReply') {
            failures = 0
            if (!exited) this.metrics.faults.delete('bili_down')
            this.metrics.count('bili.heartbeatReply')
          } else if (e.type === 'authenticated') this.metrics.count('bili.authenticated')
          else if (e.type === 'disconnected') this.metrics.faults.add('bili_down')
          else if (e.type === 'dropped') {
            const previous = this.metrics.counters.get('bili.dropped') ?? 0
            if (typeof e.count === 'number' && Number.isSafeInteger(e.count) && e.count > 0 &&
                Number.isSafeInteger(previous + e.count))
              this.metrics.count('bili.dropped', e.count)
            else this.metrics.count('input.invalid')
          } else if (e.type === 'raw' && typeof e.ts === 'number' && Number.isFinite(e.ts)) {
            const { revoked, event } = decodeFrame(e.raw, e.ts, 'bilibili', this.config.room, this.config)
            // Python drains already accepted frames on EOF. Only revocations survive input shutdown.
            if (signal.aborted && revoked.length === 0) return
            this.recorder?.record(e.raw, e.ts, 'bilibili', this.config.room)
            if (revoked.length > 0) {
              this.onRevoke(revoked)
              return
            }
            if (event !== null) await queue.push(event)
            else this.metrics.count('input.filtered')
          }
        },
        reason => {
          exited = true
          if (!signal.aborted) {
            this.metrics.faults.add('bili_down')
            console.error('bili.exit', reason)
          }
          void worker.close()
        },
        { BILI_COOKIE: process.env.BILI_COOKIE ?? '' },
        { stdoutBackpressured: () => queue.hasWaitingWriter }
      )
      worker.start()
      // Exit can precede the last stdout frames. Surface any drain error in finally below.
      const closeQueue = () => queue.close()
      void worker.stdoutDrained.then(closeQueue, closeQueue)
      const stop = () => {
        queue.close()
        void worker.close()
      }
      signal.addEventListener('abort', stop, { once: true })
      try {
        yield* queue
      } finally {
        signal.removeEventListener('abort', stop)
        queue.close()
        await worker.close()
        await worker.stdoutDrained
      }
      if (signal.aborted) break
      const waitMs = Math.min(initial.reconnectCapMs, this.backoffBaseMs * 2 ** Math.min(failures++, 6))
      try {
        await delay(waitMs, undefined, { signal })
      } catch {
        break
      }
    }
  }
}
export class ReplayInput {
  constructor(
    private readonly path: string,
    private readonly speed: number,
    private readonly config: Config,
    private readonly onRevoke: (ids: readonly string[]) => void = () => {}
  ) {}
  async *events(signal: AbortSignal): AsyncGenerator<WorldEvent> {
    const input = createReadStream(this.path, 'utf8')
    const lines = createInterface({ input, crlfDelay: Infinity })
    const started = performance.now()
    try {
      for await (const line of lines) {
        const row = JSON.parse(line)
        if (
          row.schemaVersion !== 1 ||
          !Number.isFinite(row.offsetMs) ||
          row.offsetMs < 0 ||
          !Number.isFinite(row.ts) ||
          !isRecordingSource(row.source) ||
          (row.room !== undefined && (typeof row.room !== 'string' || !/^[1-9]\d{0,14}$/u.test(row.room)))
        )
          throw new Error('invalid recording')
        const room = row.room ?? this.config.room
        const target = started + row.offsetMs / this.speed
        if (!Number.isFinite(target)) throw new Error('invalid replay timestamp')
        // Node turns delays exceeding a signed int32 into 1 ms.
        let wait = target - performance.now()
        while (wait > 0) {
          await delay(Math.min(wait, 0x7fffffff), undefined, { signal })
          wait = target - performance.now()
        }
        if (signal.aborted) return
        const { revoked, event } = decodeFrame(row.raw, row.ts, row.source, room, this.config)
        if (revoked.length > 0) {
          this.onRevoke(revoked)
          continue
        }
        if (event !== null) yield event
      }
    } finally {
      lines.close()
      input.destroy()
    }
  }
}
