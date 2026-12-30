import { endianness } from 'node:os'
import { audioFormat, initial } from '../contracts/index'
import type { AudioChunk, EmotionTag, Sentence } from '../contracts/index'
import type { Config } from './config'
import type { Metrics } from './Metrics'
import { notify, notifyCount, notifyTrace, type Submit } from './types'
import { WorkerProcess } from './WorkerProcess'

const nativeLittleEndian = endianness() === 'LE'
const MAX_DEVICE_SUBMIT_SAMPLES = 4800
const MAX_DEVICE_CAPACITY = 11520

function exited(worker: WorkerProcess): boolean {
  return worker.child?.exitCode != null || worker.child?.signalCode != null
}

export class DeviceSink {
  private worker: WorkerProcess | null = null
  private finalizingWorker: WorkerProcess | null = null
  private credit = 0
  private capacity = 0
  private waiters: (() => void)[] = []
  private cutoffs = new Map<string, { promise: Promise<boolean>; resolve: (ok: boolean) => void }>()
  private ends = new Map<string, { resolve: (ok: boolean) => void; onEnded?: () => void; progressAt: number }>()
  private turnWorkers = new Map<string, WorkerProcess>()
  private submitted = new Map<string, number>()
  // null retains a consumed index while more PCM for that segment can still arrive.
  private sentenceEmotions = new Map<string, EmotionTag | null>()
  private startedTurns = new Set<string>()
  private turnLastEmotion = new Map<string, EmotionTag>()
  private revoked = new Set<string>()
  private stopped = false
  private restarting = false
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private closingWorkers = new Set<Promise<void>>()
  private failures = 0
  private launchCount = 0
  private lastCreditAt = 0
  private readonly stallMs: number
  private readonly readyMs: number
  private readyTimer: NodeJS.Timeout | undefined
  private readonly cutoffMs: number
  private readonly workerArgs: readonly string[] | null
  private readonly onWorkerReady?: (pid: number, launchCount: number) => void
  private onLost?: (id: string, at: number) => void
  private onPlayed?: (id: string, ts: number, index?: number) => void
  ready = false
  fillerReady = false
  onPlaybackChange?: () => void
  get playing(): boolean { return this.startedTurns.size > 0 }
  get generation(): number { return this.launchCount }
  get pid(): number {
    return this.worker?.child?.pid ?? 0
  }
  get bufferedMs(): number | null {
    // The worker grants its full capacity at startup and returns credits as samples leave the queue.
    return this.ready && this.capacity ? Math.round(1000 * (this.capacity - this.credit) / audioFormat.sampleRate) : null
  }
  private readonly emit: Submit
  private readonly observe: (event: Record<string, unknown>) => void
  constructor(
    private readonly config: Config,
    private readonly metrics: Metrics,
    emit: Submit,
    observe: (event: Record<string, unknown>) => void = () => {},
    private readonly renderTap: string | null = null,
    timeouts: {
      stallMs?: number
      readyMs?: number
      cutoffMs?: number
      workerArgs?: readonly string[]
      onWorkerReady?: (pid: number, launchCount: number) => void
    } = {}
  ) {
    // A failed stage publication must not be mistaken for a worker protocol error.
    this.emit = event => notify('device.' + event.type, () => emit(event))
    this.observe = event => notify('device.observe', () => observe(event))
    this.stallMs = timeouts.stallMs ?? 8000
    this.readyMs = timeouts.readyMs ?? 30_000
    this.cutoffMs = timeouts.cutoffMs ?? 2500
    this.workerArgs = timeouts.workerArgs ?? null
    this.onWorkerReady = timeouts.onWorkerReady
  }
  bindPlayback(played: (id: string, ts: number, index?: number) => void, lost?: (id: string, at: number) => void): void {
    this.onPlayed = played
    this.onLost = lost
  }
  start(): void {
    this.metrics.faults.add('device_down')
    const launch = ++this.launchCount
    const tapPath = this.renderTap === null ? null : launch === 1 ? this.renderTap : `${this.renderTap}-${launch}`
    const worker: WorkerProcess = new WorkerProcess(
      this.config.python,
      this.workerArgs
        ? [...this.workerArgs]
        : [
            'workers/device.py',
            JSON.stringify({
              device: this.config.device,
              fillers: this.config.fillerFiles,
              fadeMs: initial.fillerFadeMs,
              interruptFadeMs: initial.interruptFadeMs,
              renderTap: tapPath,
            }),
          ],
      (raw): Promise<void> => this.receive(worker, raw),
      reason => this.stall(worker, reason)
    )
    this.worker = worker
    worker.start()
    this.readyTimer = setTimeout(() => this.stall(worker, 'device ready timeout'), this.readyMs)
    this.readyTimer.unref()
  }
  private async receive(source: WorkerProcess, raw: unknown): Promise<void> {
    const e = raw as Record<string, unknown>
    if (source !== this.worker) {
      if (source === this.finalizingWorker && e?.type === 'tap_end') {
        this.finalizingWorker = null
        this.observe(e)
      }
      return
    }
    if (e === null || typeof e !== 'object' || typeof e.type !== 'string')
      throw new Error('invalid device frame')
    if (e.type === 'tap_end') return
    if (e.type === 'ended') {
      if (typeof e.id !== 'string' || typeof e.ts !== 'number' || !Number.isFinite(e.ts))
        throw new Error('invalid device end frame')
      const { id, ts } = e
      const end = this.ends.get(id)
      if (!end) return this.observe(e) // Duplicate or late, diagnostics only.
      this.submitted.delete(id)
      this.ends.delete(id)
      // An end already scheduled on the device clock can race a later cutoff.
      // Only cutoff_done or disconnect can release that playback gate.
      if (this.cutoffs.has(id)) {
        end.resolve(false)
        return this.observe(e)
      }
      this.turnWorkers.delete(id)
      end.resolve(true)
      if (end.onEnded) notify('device.ended', end.onEnded)
      this.clearTurnTracking(id)
      this.observe(e)
      this.emit({ type: 'speech_end', id, ts })
      return
    }
    if (e.type === 'played') {
      if (typeof e.id !== 'string' || typeof e.ts !== 'number' || !Number.isFinite(e.ts) ||
          typeof e.latencyMs !== 'number' || !Number.isFinite(e.latencyMs))
        throw new Error('invalid played frame')
      if (e.index !== undefined && (typeof e.index !== 'number' || !Number.isInteger(e.index) || e.index < 0))
        throw new Error('invalid played index')
      // A duplicate after ended or a frame for another worker cannot reopen the microphone gate.
      if (this.turnWorkers.get(e.id) !== source) return this.observe(e)
      const index = typeof e.index === 'number' ? e.index : undefined
      const key = `${e.id}#${index ?? 0}`
      const emotion = this.sentenceEmotions.get(key)
      if (emotion == null) return this.observe(e)
      this.sentenceEmotions.set(key, null)
      const end = this.ends.get(e.id)
      if (end !== undefined) end.progressAt = performance.now()
      // A short fade can start after cutoff was sent. Protect the microphone until the
      // acknowledgement, without crediting a revoked segment to the turn or stage.
      const revoked = this.revoked.has(e.id)
      if (revoked && !this.cutoffs.has(e.id)) return this.observe(e)
      const firstForTurn = !this.startedTurns.has(e.id)
      const wasPlaying = this.playing
      this.startedTurns.add(e.id)
      if (this.startedTurns.size > 128) this.startedTurns.delete(this.startedTurns.values().next().value!)
      const { id, ts } = e
      if (!revoked) notify('device.played', () => this.onPlayed?.(id, ts, index))
      if (!wasPlaying && this.playing) this.playbackChanged()
      this.observe(e)
      if (revoked || source !== this.worker || !this.startedTurns.has(e.id)) return
      const submitted = this.submitted.get(e.id)
      this.submitted.delete(e.id)
      if (firstForTurn && submitted !== undefined) {
        const latency = performance.now() - submitted + e.latencyMs
        notify('device.pcmToAudible', () => this.metrics.sample('pcmToAudible', latency))
      }
      const emotionChanged = emotion !== this.turnLastEmotion.get(e.id)
      if (!this.revoked.has(e.id) && (firstForTurn || emotionChanged)) {
        this.turnLastEmotion.set(e.id, emotion)
        if (this.turnLastEmotion.size > 128)
          this.turnLastEmotion.delete(this.turnLastEmotion.keys().next().value!)
        this.emit({
          type: 'playback_start',
          id: e.id,
          ts: e.ts,
          latencyMs: e.latencyMs,
          ...(index !== undefined ? { index } : {}),
          emotion,
        })
      }
      return
    }
    if (e.type === 'cutoff_done') {
      if (typeof e.id !== 'string') throw new Error('invalid device cutoff frame')
      const id = e.id
      const cutoff = this.cutoffs.get(id)
      if (!cutoff) return this.observe(e)
      this.queueProgress()
      this.cutoffs.delete(id)
      this.turnWorkers.delete(id)
      this.ends.get(id)?.resolve(false)
      this.ends.delete(id)
      cutoff.resolve(true)
      this.clearTurnTracking(id)
      notifyTrace(this.metrics.traces, id, 'cutoff_done')
      return this.observe(e)
    }
    if (e.type === 'error') {
      const at = performance.now()
      const delay = typeof e.ts === 'number' && Number.isFinite(e.ts) ? Math.max(0, Date.now() - e.ts) : 0
      this.stall(source, String(e.message ?? 'device error'), at - delay)
      return this.observe(e)
    }
    if (e.type === 'capacity') {
      // The first grant fixes this worker's capacity. Only consumed samples can be returned.
      const samples = e.samples
      if (typeof samples !== 'number' || !Number.isSafeInteger(samples) || samples < 0 ||
          this.credit + samples > (this.capacity || MAX_DEVICE_CAPACITY))
        throw new Error('invalid device credit')
      if (!samples) return this.observe(e)
      this.capacity ||= samples
      this.queueProgress()
      this.credit += samples
      this.waiters.splice(0).forEach(r => r())
      return this.observe(e)
    }
    this.observe(e.type === 'ready' ? { ...e, devicePid: this.pid, launchCount: this.launchCount } : e)
    if (source !== this.worker) return
    if (e.type === 'ready') {
      if (this.ready || exited(source)) return
      clearTimeout(this.readyTimer)
      this.ready = true
      this.failures = 0
      this.lastCreditAt = performance.now()
      this.fillerReady = e.fillers === true
      this.metrics.faults.delete('device_down')
      notify('device.ready', () => this.onWorkerReady?.(this.pid, this.launchCount))
    } else if (e.type === 'envelope') {
      if (
        typeof e.id !== 'string' ||
        (e.filler !== undefined && typeof e.filler !== 'boolean') ||
        !Array.isArray(e.frames) ||
        e.frames.some(x => typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1) ||
        typeof e.ts !== 'number' || !Number.isFinite(e.ts) ||
        typeof e.latencyMs !== 'number' || !Number.isFinite(e.latencyMs)
      )
        throw new Error('invalid device envelope')
      if (
        e.high !== undefined &&
        (!Array.isArray(e.high) ||
          e.high.length !== e.frames.length ||
          e.high.some(x => typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1))
      )
        throw new Error('invalid device envelope high')
      if (!this.revoked.has(e.id))
        this.emit({
          type: 'envelope',
          id: e.id,
          ...(e.filler ? { filler: true } : {}),
          frames: e.frames as number[],
          ...(Array.isArray(e.high) ? { high: e.high as number[] } : {}),
          ts: e.ts,
          hopMs: 20,
          latencyMs: e.latencyMs,
          frameTimes: (e.frames as number[]).map((_, i) => Number(e.ts) + i * 20),
        })
    } else if (e.type === 'underrun' && e.active === true) notifyCount(this.metrics, 'audio.underrun')
  }
  private queueProgress(): void {
    this.lastCreditAt = performance.now()
    for (const end of this.ends.values()) end.progressAt = this.lastCreditAt
  }
  private watchProgress(worker: WorkerProcess, progressAt: () => number, reason: string): () => void {
    const check = () => {
      const remaining = this.stallMs - (performance.now() - progressAt())
      if (remaining <= 0) this.stall(worker, reason)
      else timer = setTimeout(check, Math.ceil(remaining)).unref()
    }
    let timer = setTimeout(check, this.stallMs).unref()
    return () => clearTimeout(timer)
  }
  private resetState(at = performance.now()): void {
    this.ready = false
    this.fillerReady = false
    this.credit = 0
    this.capacity = 0
    this.waiters.splice(0).forEach(r => r())
    this.cutoffs.forEach(cutoff => cutoff.resolve(false))
    this.cutoffs.clear()
    this.ends.forEach(end => end.resolve(false))
    this.ends.clear()
    this.sentenceEmotions.clear()
    this.turnLastEmotion.clear()
    this.submitted.clear()
    if (this.playing) {
      for (const id of this.startedTurns) notify('device.lost', () => this.onLost?.(id, at))
      this.startedTurns.clear()
      this.playbackChanged()
    }
  }
  private playbackChanged(): void {
    notify('device.playback', () => this.onPlaybackChange?.())
  }
  private clearTurnTracking(id: string): void {
    this.turnLastEmotion.delete(id)
    const prefix = `${id}#`
    for (const key of this.sentenceEmotions.keys()) {
      if (key.startsWith(prefix)) this.sentenceEmotions.delete(key)
    }
    if (this.startedTurns.delete(id) && !this.playing) this.playbackChanged()
  }
  private detach(reason: string, at: number): void {
    clearTimeout(this.readyTimer)
    this.worker = null
    this.metrics.faults.add('device_down')
    this.resetState(at)
    console.error(JSON.stringify({ type: 'device.exit', reason }))
    notifyCount(this.metrics, 'device.exit')
  }
  private scheduleRestart(): void {
    if (this.stopped || this.restarting) return
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.restarting = true
    this.restartTimer = setTimeout(
      () => {
        this.restartTimer = null
        this.restarting = false
        if (!this.stopped && this.worker === null && this.closingWorkers.size === 0) this.start()
      },
      Math.min(initial.reconnectCapMs, initial.reconnectBaseMs * 2 ** this.failures++)
    )
    this.restartTimer.unref()
  }
  private stall(source: WorkerProcess | null, reason: string, at?: number): void {
    if (source !== null && source !== this.worker) return
    const current = this.worker
    if (current === null) return
    // Process exit (or a pending write failing on exit) can precede the last
    // error/ACK in stdout. WorkerProcess.close already bounds the pipe drain.
    if (at === undefined && exited(current)) {
      this.ready = false
      this.fillerReady = false
      const exitedAt = performance.now()
      void current.close()
      void current.stdoutDrained.then(() => this.stall(current, reason, exitedAt))
      return
    }
    this.detach(reason, at ?? performance.now())
    const closing = current.close().finally(() => {
      this.closingWorkers.delete(closing)
    })
    this.closingWorkers.add(closing)
    void closing.then(() => {
      this.scheduleRestart()
    })
  }
  // A replacement worker cannot play or acknowledge a previous worker's stream.
  private claimTurn(id: string, worker: WorkerProcess): boolean {
    const owner = this.turnWorkers.get(id)
    if (owner) return owner === worker
    this.turnWorkers.set(id, worker)
    if (this.turnWorkers.size > 128) this.turnWorkers.delete(this.turnWorkers.keys().next().value!)
    return true
  }
  filler(id: string): boolean {
    if (!this.ready || !this.fillerReady || this.worker === null) return false
    const worker = this.worker
    if (!this.claimTurn(id, worker)) return false
    void worker.send({ type: 'filler', id }).catch(error => this.stall(worker, String(error)))
    this.emit({ type: 'FILLER_TRIGGER', id, clip: 'preloaded' })
    return true
  }
  async submit(chunk: AudioChunk, sentence: Sentence, signal: AbortSignal, onFirstWrite?: () => void): Promise<boolean> {
    if (!this.ready || signal.aborted || this.worker === null || this.revoked.has(sentence.id)) return false
    if (chunk.samples.length === 0) return true
    const worker = this.worker
    if (!this.claimTurn(sentence.id, worker)) return false
    const wake = () => this.waiters.splice(0).forEach(r => r())
    signal.addEventListener('abort', wake, { once: true })
    let offset = 0
    try {
      while (offset < chunk.samples.length) {
        if (this.credit <= 0) {
          const waitStarted = performance.now()
          const unwatch = this.watchProgress(
            worker, () => Math.max(waitStarted, this.lastCreditAt), 'device credit stalled'
          )
          try {
            while (this.ready && this.worker === worker && !signal.aborted && !this.revoked.has(sentence.id) && this.credit <= 0)
              await new Promise<void>(r => this.waiters.push(r))
          } finally {
            unwatch()
          }
        }
        if (!this.ready || signal.aborted || this.worker !== worker || this.revoked.has(sentence.id)) return false
        const take = Math.min(chunk.samples.length - offset, this.credit, MAX_DEVICE_SUBMIT_SAMPLES)
        const slice =
          offset === 0 && take === chunk.samples.length
            ? chunk.samples
            : chunk.samples.subarray(offset, offset + take)
        this.credit -= take
        offset += take
        const first = !this.submitted.has(sentence.id) && !this.startedTurns.has(sentence.id)
        if (first) {
          this.submitted.set(sentence.id, performance.now())
          if (this.submitted.size > 128) this.submitted.delete(this.submitted.keys().next().value!)
        }
        const sentenceKey = `${sentence.id}#${sentence.index}`
        if (!this.sentenceEmotions.has(sentenceKey)) {
          this.sentenceEmotions.set(sentenceKey, sentence.emotion)
          // In the smallest legal chunks, each sample in the device queue owns a different index.
          if (this.sentenceEmotions.size > MAX_DEVICE_CAPACITY)
            this.sentenceEmotions.delete(this.sentenceEmotions.keys().next().value!)
        }
        const { buffer, byteOffset, byteLength } = slice
        const view = Buffer.from(buffer, byteOffset, byteLength)
        const data = nativeLittleEndian ? view : Buffer.from(view).swap32()
        const writeTimer = setTimeout(() => this.stall(worker, 'device write stalled'), this.stallMs).unref()
        try {
          const sent = worker.send({
            type: 'submit',
            id: sentence.id,
            index: sentence.index,
            data: data.toString('base64'),
            sampleCount: slice.length,
            sampleRate: audioFormat.sampleRate,
          })
          if (first) this.observe({ type: 'first_submit', id: sentence.id, index: sentence.index })
          await sent
        } catch (error) {
          this.stall(worker, String(error))
          return false
        } finally {
          clearTimeout(writeTimer)
        }
        if (offset === take) onFirstWrite?.()
        if (!this.ready || this.worker !== worker || signal.aborted || this.revoked.has(sentence.id)) return false
      }
      return this.ready && this.worker === worker && !signal.aborted && !this.revoked.has(sentence.id)
    } finally {
      signal.removeEventListener('abort', wake)
    }
  }
  // A receipt can precede the stdin write callback. Only the pending receipt
  // or a disconnect settles the command, including a write failure.
  private async sendControl(worker: WorkerProcess, type: 'cutoff' | 'end', id: string): Promise<void> {
    try {
      await worker.send({ type, id })
    } catch (error) {
      this.stall(worker, String(error))
    }
  }
  async cutoff(id: string): Promise<boolean> {
    const previous = this.cutoffs.get(id)
    if (previous) return previous.promise
    // Keep the playback gate active until the worker confirms cutoff or exits.
    this.revoked.add(id)
    this.waiters.splice(0).forEach(wake => wake())
    this.submitted.delete(id)
    if (this.revoked.size > 128) this.revoked.delete(this.revoked.values().next().value!)
    const owner = this.turnWorkers.get(id)
    if (!this.ready || this.worker === null || (owner && owner !== this.worker)) return false
    const worker = this.worker
    let resolve!: (ok: boolean) => void
    const promise = new Promise<boolean>(done => { resolve = done })
    const cutoff = { promise, resolve }
    this.cutoffs.set(id, cutoff)
    const timer = setTimeout(() => {
      if (this.cutoffs.get(id) === cutoff) this.stall(worker, 'device cutoff timeout')
    }, this.cutoffMs)
    timer.unref()
    try {
      void this.sendControl(worker, 'cutoff', id)
      return await cutoff.promise
    } finally {
      clearTimeout(timer)
    }
  }
  async end(id: string, onEnded?: () => void): Promise<boolean> {
    const owner = this.turnWorkers.get(id)
    if (!this.ready || this.worker === null || this.revoked.has(id)) return false
    if (owner !== undefined && owner !== this.worker) return false
    const worker = this.worker
    const previous = this.ends.get(id)
    if (previous !== undefined) previous.resolve(false)
    let resolve!: (ok: boolean) => void
    const done = new Promise<boolean>(r => { resolve = r })
    const pending = { resolve, onEnded, progressAt: performance.now() }
    this.ends.set(id, pending)
    const unwatch = this.watchProgress(worker, () => pending.progressAt, 'device end timeout')
    try {
      void this.sendControl(worker, 'end', id)
      return await done
    } finally {
      unwatch()
      if (this.ends.get(id) === pending) this.ends.delete(id)
    }
  }
  async close(): Promise<void> {
    clearTimeout(this.readyTimer)
    this.stopped = true
    this.restarting = false
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const current = this.worker
    this.worker = null
    this.resetState()
    if (current !== null) {
      this.finalizingWorker = current
      const closing = Promise.all([current.close(), current.stdoutDrained]).then(() => {
        this.finalizingWorker = null
        this.closingWorkers.delete(closing)
      })
      this.closingWorkers.add(closing)
    }
    await Promise.all([...this.closingWorkers])
  }
}
