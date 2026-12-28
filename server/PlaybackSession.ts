import type { AudioChunk, Sentence } from '../contracts/index'
import type { TurnTrace } from './turn/diagnostics'
import type { TTSPipeline } from './TTSPipeline'
import { notify, notifyTrace } from './types'

export interface PlaybackDevice {
  ready: boolean
  pid: number
  filler(id: string): boolean
  bindPlayback?(played: (id: string, ts: number, index?: number) => void): void
  cutoff(id: string): Promise<boolean | void>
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
    console.error('device.cutoff', id, String(error))
  }
  return false
}

// Reserve the acknowledgement before abort listeners or the device can re-enter a stop.
export function prepareDeviceStop(device: PlaybackDevice, id: string) {
  let confirm!: (result: Promise<boolean>) => void
  const result = new Promise<boolean>(resolve => { confirm = resolve })
  return { result, send: () => confirm(stopDevice(device, id)) }
}

/** One device stream per turn. Captions, reply credits and preview ACKs belong to the caller. */
export class PlaybackSession {
  private stopping: Promise<boolean> | null = null
  private released = false
  private cutoffAt = Infinity
  private readonly starts = new Map<number, number>()
  firstPcm: number | null = null
  firstAccepted: number | null = null
  firstPlayout: number | null = null
  ended = false

  constructor(
    readonly id: string,
    private readonly device: PlaybackDevice,
    private readonly previousStop: Promise<boolean> | null = null,
    private readonly onStopped?: () => void,
    private readonly traces?: TurnTrace,
  ) {}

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
    this.cutoffAt = performance.now()
    // A command needs both acknowledgements. Only this ID owns its speech_end.
    const { result, send } = prepareDeviceStop(this.device, this.id)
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

  played(ts: number, index?: number): void {
    if (!this.canCutoff || (index !== undefined && this.starts.has(index))) return
    const now = performance.now()
    // Device timestamps include the DAC delay and the frame's offset in the output buffer.
    const at = now + (ts - Date.now())
    this.firstPlayout ??= at
    if (index !== undefined) this.starts.set(index, at)
    this.accepted(now)
    notifyTrace(this.traces, this.id, 'playout', { segmentIndex: index, delayMs: Math.max(0, at - now) })
  }

  confirmedText(pipeline: TTSPipeline): string {
    // A submit or a scheduled start does not prove the sentence finished. A later
    // sentence crossing the device clock confirms its predecessors, ended confirms the tail.
    if (this.ended) return pipeline.synthesizedBefore(Infinity)
    let before = 0
    const until = Math.min(this.cutoffAt, performance.now())
    for (const [index, at] of this.starts) if (at <= until) before = Math.max(before, index)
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
    let previousStop = this.previousStop
    try {
      for await (const chunk of pipeline.run(input)) {
        if (previousStop) {
          const stopped = await previousStop
          previousStop = null
          if (!stopped) return false
        }
        pipeline.failure.throwIfAborted()
        if (pipeline.playbackSignal.aborted || this.stopped) break
        if (!chunk.samples.length) continue
        if (this.firstPcm === null) {
          this.firstPcm = performance.now()
          notifyTrace(this.traces, this.id, 'submit', { segmentIndex: chunk.sentence.index })
          onFirstPcm?.(this.firstPcm)
        }
        const accepted = await this.device.submit(chunk, chunk.sentence, pipeline.playbackSignal, this.accepted)
        pipeline.failure.throwIfAborted()
        if (pipeline.playbackSignal.aborted || this.stopped) break
        if (accepted === false || !this.device.ready) return false
        this.accepted()
      }
      return true
    } finally {
      // Even an empty or failed synthesis must not release the turn ahead of the previous stop.
      if (previousStop) await previousStop
    }
  }

  async finish(pipeline: TTSPipeline): Promise<boolean> {
    if (this.stopped || this.firstPcm === null || pipeline.playbackSignal.aborted) return false
    const confirm = (ok: boolean) => {
      if (!this.canCutoff || pipeline.playbackSignal.aborted) return
      this.ended = ok
      notifyTrace(this.traces, this.id, ok ? 'ended' : 'end_failed')
    }
    const ended = await this.device.end(this.id, () => confirm(true))
    // Devices without notifications may only return the receipt.
    confirm(ended !== false)
    // Callers must check for a cutoff again in the same tick that publishes the result.
    return this.ended && !this.stopped && !pipeline.playbackSignal.aborted && !pipeline.hasSentenceFailure && this.device.ready
  }
}
