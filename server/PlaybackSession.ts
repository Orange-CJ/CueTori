import type { AudioChunk, Sentence } from '../contracts/index'
import type { TurnTrace } from './turn/diagnostics'
import type { TTSPipeline } from './TTSPipeline'
import { errorMessage, notify, notifyTrace } from './types'

export interface PlaybackDevice {
  ready: boolean
  // Fixed devices need no generation. Replaceable devices fence old callbacks at the source.
  readonly generation?: number
  filler(id: string): boolean
  // Report starts only for submitted speech, never for filler. Report a lost stream
  // in the local monotonic clock before releasing its playback gate.
  bindPlayback?(played: (id: string, ts: number, index?: number) => void, lost: (id: string, at: number) => void): void
  cutoff(id: string): Promise<boolean | void>
  // A successful return confirms a write even if cancellation raced the await.
  // Signal partial writes immediately. Return false if no write was accepted.
  submit(chunk: AudioChunk, sentence: Sentence, signal: AbortSignal, onFirstWrite?: () => void): Promise<boolean | void>
  // A device that publishes end notifications must confirm the receipt first.
  end(id: string, onEnded: () => void): Promise<boolean | void>
}

// Attach the failure handler at dispatch, even when a provider tail delays the waiter.
async function stopDevice(device: PlaybackDevice, id: string): Promise<boolean> {
  try {
    if (await device.cutoff(id) !== false) return true
    console.error('device.cutoff', id, 'not acknowledged')
  } catch (error) {
    console.error('device.cutoff', id, errorMessage(error))
  }
  return false
}

// Filler and speech with the same ID share one device generation, whichever starts first.
export interface PlaybackStream { readonly id: string; generation?: number }

// Reserve the acknowledgement before abort listeners or the device can re-enter a stop.
export function prepareDeviceStop(device: PlaybackDevice, stream: PlaybackStream, onUnconfirmed?: () => void) {
  const { id, generation = device.generation } = stream
  let confirm!: (result: Promise<boolean>) => void
  const result = new Promise<boolean>(resolve => { confirm = resolve })
  if (onUnconfirmed) void result.then(ok => {
    if (!ok) notify('playback.unconfirmed_stop', onUnconfirmed)
  })
  return { result, send: () => confirm(device.generation === generation ? stopDevice(device, id) : Promise.resolve(false)) }
}

/** One device stream per turn. Captions, reply credits and preview ACKs belong to the caller. */
export class PlaybackSession {
  private stopping: Promise<boolean> | null = null
  private released = false
  readonly stream: PlaybackStream
  private playoutUntil = Infinity
  private readonly starts = new Map<number, number>()
  firstPcm: number | null = null
  firstAccepted: number | null = null
  firstPlayout: number | null = null
  ended = false

  constructor(
    stream: string | PlaybackStream,
    private readonly device: PlaybackDevice,
    private readonly previousStop: Promise<boolean> | null = null,
    private readonly onStopped?: () => void,
    private readonly traces?: TurnTrace,
    private readonly onUnconfirmedStop?: () => void,
  ) {
    this.stream = typeof stream === 'string' ? { id: stream } : stream
  }

  get id(): string { return this.stream.id }

  private get sameDevice(): boolean {
    return this.playoutUntil === Infinity && (this.stream.generation === undefined || this.stream.generation === this.device.generation)
  }

  // A delayed model tail or a subsequent stop cannot extend a disconnected stream.
  limitPlayout(at: number): void { this.playoutUntil = Math.min(this.playoutUntil, at) }

  get cutoffResult(): Promise<boolean> | null { return this.stopping ?? this.previousStop }
  get stopped(): boolean { return this.stopping !== null }

  // Device end can precede the model tail. Only release closes interruption notifications.
  get isReleased(): boolean { return this.released }
  get canCutoff(): boolean { return !this.released && !this.ended && !this.stopped }

  // Empty output also relinquishes the device, without fabricating an end acknowledgement.
  release(): void { this.released = true }

  cutoff(cancel?: AbortController): Promise<boolean> {
    if (!this.canCutoff) {
      cancel?.abort()
      return this.cutoffResult ?? Promise.resolve(true)
    }
    this.limitPlayout(performance.now())
    // A command needs both acknowledgements. Only this ID owns its speech_end.
    const { result, send } = prepareDeviceStop(this.device, this.stream, this.onUnconfirmedStop)
    this.stopping = this.previousStop
      ? Promise.all([this.previousStop, result]).then(([previous, current]) => previous && current)
      : result
    cancel?.abort()
    send()
    notifyTrace(this.traces, this.id, 'cutoff')
    const { onStopped } = this
    if (onStopped) void result.then(ok => {
      if (ok) notify('playback.speech_end', onStopped)
    })
    return this.stopping
  }

  // Returns true only for this stream's first accepted start.
  played(ts: number, index?: number): boolean {
    if (!this.canCutoff || !this.sameDevice || (index !== undefined && this.starts.has(index))) return false
    const first = this.firstPlayout === null
    const now = performance.now()
    // Device timestamps include the DAC delay and the frame's offset in the output buffer.
    const at = now + (ts - Date.now())
    this.firstPlayout ??= at
    if (index !== undefined) this.starts.set(index, at)
    this.accepted(now)
    notifyTrace(this.traces, this.id, 'playout', { segmentIndex: index, delayMs: Math.max(0, at - now) })
    return first
  }

  // Only device receipts that reached their monotonic start time before a loss or stop.
  *startedSegments() {
    const until = Math.min(this.playoutUntil, performance.now())
    for (const entry of this.starts) if (entry[1] <= until) yield entry
  }

  confirmedText(pipeline: TTSPipeline): string {
    // A submit or a scheduled start does not prove the sentence finished. A later
    // sentence crossing the device clock confirms its predecessors, ended confirms the tail.
    if (this.ended) return pipeline.synthesizedBefore(Infinity)
    let before = 0
    for (const [index] of this.startedSegments()) before = Math.max(before, index)
    return pipeline.synthesizedBefore(before)
  }

  private accepted = (now?: number) => {
    if (this.firstAccepted !== null) return
    this.firstAccepted = now ?? performance.now()
    notifyTrace(this.traces, this.id, 'accepted')
  }

  async pump(
    pipeline: TTSPipeline,
    input: AsyncIterable<Sentence>,
    onFirstPcm?: (at: number) => void,
  ): Promise<boolean> {
    const interrupted = () => {
      pipeline.failure.throwIfAborted()
      return pipeline.playbackSignal.aborted || this.stopped
    }
    let previousStop = this.previousStop
    try {
      for await (const chunk of pipeline.run(input)) {
        if (previousStop) {
          const stopped = await previousStop
          previousStop = null
          if (!stopped) return false
        }
        if (interrupted()) break
        if (!chunk.samples.length) continue
        if (this.firstPcm === null) {
          this.stream.generation ??= this.device.generation
          this.firstPcm = performance.now()
          notifyTrace(this.traces, this.id, 'submit', { segmentIndex: chunk.sentence.index })
          onFirstPcm?.(this.firstPcm)
          if (interrupted()) break // A trace or timing observer can stop this turn synchronously.
        }
        if (!this.sameDevice) return false
        const accepted = await this.device.submit(chunk, chunk.sentence, pipeline.playbackSignal, this.accepted)
        if (accepted !== false) this.accepted()
        if (interrupted()) break
        if (accepted === false || !this.device.ready || !this.sameDevice) return false
      }
      return true
    } finally {
      // Even an empty or failed synthesis must not release the turn ahead of the previous stop.
      if (previousStop) await previousStop
    }
  }

  async finish(pipeline: TTSPipeline): Promise<boolean> {
    if (this.stopped || this.firstPcm === null || pipeline.playbackSignal.aborted) return false
    const confirm = () => {
      if (!this.canCutoff || !this.sameDevice || pipeline.playbackSignal.aborted) return
      this.ended = true
      notifyTrace(this.traces, this.id, 'ended')
    }
    if (this.sameDevice) {
      const ended = await this.device.end(this.id, confirm)
      // A device without notifications can return the receipt instead.
      if (ended !== false) confirm()
    }
    if (!this.ended && !this.stopped) {
      this.limitPlayout(performance.now())
      notifyTrace(this.traces, this.id, 'end_failed')
    }
    // Callers must check for a cutoff again in the same tick that publishes the result.
    return this.ended && !this.stopped && !pipeline.playbackSignal.aborted && !pipeline.hasSentenceFailure
  }
}
