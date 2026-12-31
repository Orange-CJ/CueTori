import { setTimeout as delay } from 'node:timers/promises'
import type { PersistedMemory } from './ContextManager'
import type { Metrics } from './Metrics'
import { errorMessage, notify } from './types'

const saveDelayMs = 500
const autoDelaysMs = [saveDelayMs, 500, 1000, 2000, 4000]

export class MemoryWriter {
  private revision = 0
  private saved = 0
  private pending: { snapshot: PersistedMemory; onSaved?: () => void } | null = null
  private active: { revision: number; done: Promise<boolean> } | null = null
  private queued: Promise<boolean> | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private failures = 0
  private closing = false
  private lastSavedAt: number | null = null

  /**
   * save may enqueue a successor, but must not await or return this writer's
   * force(), flush() or drain(). They can depend on the current save finishing.
   */
  constructor(private readonly save: (state: PersistedMemory) => Promise<void>, private readonly metrics: Metrics) {}

  get status() {
    return { lastSavedAt: this.lastSavedAt, pending: this.pending !== null, failures: this.failures }
  }

  schedule = (snapshot: PersistedMemory, onSaved?: () => void): void => {
    this.revision++
    this.pending = { snapshot, onSaved }
    this.scheduleTimer()
  }

  private scheduleTimer(): void {
    if (this.closing || this.timer || this.active || this.queued || !this.pending) return
    const delayMs = autoDelaysMs[Math.min(this.failures, autoDelaysMs.length - 1)]
    this.timer = setTimeout(() => void this.write(), delayMs)
  }

  // Capture before a synchronous change. Its notifications may start the write
  // and schedule a newer snapshot before the caller can ask for the result.
  prepareFlush(): () => Promise<boolean> {
    const before = this.revision
    return () => this.active && this.active.revision > before ? this.active.done : this.flush()
  }

  // An ACK belongs to the first write covering this command, even if another snapshot arrives.
  flush = (): Promise<boolean> => {
    if (this.saved === this.revision) return Promise.resolve(true)
    if (this.active?.revision === this.revision) return this.active.done
    return this.force()
  }

  // Repeated revoke events must still retry a failed in-flight save, even without a new snapshot.
  force(): Promise<boolean> {
    if (this.queued) return this.queued
    if (!this.active) return this.write()
    const startNext = () => {
      this.queued = null
      return this.write()
    }
    // Wait for settlement only. Each caller gets the result of its own write.
    this.queued = this.active.done.then(startNext, startNext)
    return this.queued
  }

  private write(): Promise<boolean> {
    this.clearTimer()
    if (!this.pending) return Promise.resolve(true)
    const revision = this.revision
    // Attribute the result only to turns actually present in this write, even if
    // a newer snapshot was scheduled while the atomic replacement was in flight.
    const { snapshot, onSaved } = this.pending
    const report = (saved: boolean) => {
      for (const pairs of [snapshot.history, snapshot.pendingSummary])
        for (const pair of pairs ?? []) notify('memory.trace', () => this.metrics.traces.memoryResult(pair.id, saved))
    }
    let resolveWrite!: (operation: Promise<void>) => void
    const write = new Promise<void>(resolve => { resolveWrite = resolve })
    const done = write.then(
      () => {
        this.saved = revision
        this.lastSavedAt = Date.now()
        if (this.revision === revision) this.pending = null
        this.failures = 0
        // IO has succeeded. Only the snapshot's callback can confirm individual targets.
        if (onSaved) notify('memory.confirm', onSaved)
        notify('memory.clearFault', () => this.metrics.clearFaultSource('config_io', 'memory_save'))
        notify('memory.clearFault', () => this.metrics.clearFaultSource('config_io', 'memory_load'))
        report(true)
        return true
      },
      error => {
        this.failures++
        notify('memory.setFault', () => this.metrics.setFaultSource('config_io', 'memory_save'))
        console.error('memory.save', errorMessage(error))
        report(false)
        return false
      }
    ).finally(() => {
      this.active = null
      // Stop retrying an unchanged snapshot, but always give a newer revision a first attempt.
      if (this.revision !== revision || this.failures < autoDelaysMs.length) this.scheduleTimer()
    })
    // Claim this revision before storage can synchronously schedule or force its successor.
    this.active = { revision, done }
    try { resolveWrite(this.save(snapshot)) } catch (error) { resolveWrite(Promise.reject(error)) }
    return done
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  beginShutdown(): void {
    this.closing = true
    this.clearTimer()
  }

  // After input closes, drain any last snapshot, with one delayed retry on persistent IO failure.
  async drain(): Promise<boolean> {
    let retried = false
    for (;;) {
      const target = this.revision
      await this.force()
      // A revoke arriving during either attempt can already have started its own follow-up.
      while (this.queued || this.active) await (this.queued ?? this.active?.done)
      if (this.saved === this.revision) return true
      if (this.revision !== target) continue
      if (retried) return false
      retried = true
      await delay(saveDelayMs)
    }
  }
}
