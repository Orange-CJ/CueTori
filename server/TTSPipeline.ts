import { addAbortListener } from 'node:events'
import type { TurnTrace } from './turn/diagnostics'
import { audioFormat, type AudioChunk, type EmotionTag, type Sentence } from '../contracts/index'
import { Channel, notifyTrace, SpeechJob, type SegmentPolicy, type SentenceEngine, type Submit } from './types'
import type { ContentSafetyFilter } from './ContentSafety'
import {
  DEFAULT_EMOTION_GAIN_DB,
  DEFAULT_TARGET_RMS_DBFS,
  measureTailSpeechRms,
  normalizeAudioChunks,
  normalizeAudioChunksCausal,
  PauseSmoother,
  type LoudnessOptions,
} from './LoudnessNormalizer'

// Allow one 100 ms device submission and one 20 ms callback before the preceding PCM runs out.
const FOLLOW_UP_LEAD_MS = 120

export interface PlaybackConfig {
  ttsPlaybackMode: 'stream' | 'sentence' | 'adaptive'
  ttsBufferMarginMs: number
  ttsLoudnessNormalize?: boolean
  ttsTargetRmsDbfs?: number
  ttsEmotionGainDb?: Record<EmotionTag, number>
}

export class TTSPipeline {
  synthesisStartedAt: number | null = null
  firstRawPcmAt: number | null = null
  private sentenceFailure?: 'skip' | 'stop'
  private speechTail = ''
  private readonly synthesized = new Map<number, string>()
  private readonly fatal = new AbortController()
  readonly failure = this.fatal.signal
  readonly playbackSignal: AbortSignal
  // A failed input flush must also stop any in-flight synthesis, even before the first PCM.
  readonly fail = (error: unknown) => {
    if (!this.signal.aborted) this.fatal.abort(error)
  }

  private readonly voice?: string
  private readonly firstBufferSec: number
  constructor(
    private readonly engine: SentenceEngine,
    private readonly signal: AbortSignal,
    private readonly emit: Submit,
    private readonly playback: PlaybackConfig,
    private readonly observe: (event: Record<string, unknown>) => void = () => {},
    private readonly options: {
      voice?: string
      firstBufferSec?: number
      safety?: { filter: ContentSafetyFilter; onBlock: () => void }
      traces?: TurnTrace
    } = {},
  ) {
    this.voice = options.voice ?? engine.voice
    this.firstBufferSec = options.firstBufferSec ?? engine.firstBufferSec ?? 0
    // Stop producers and device waits on failure without cancelling the caption stream.
    this.playbackSignal = AbortSignal.any([signal, this.failure])
  }
  get hasSentenceFailure(): boolean {
    return this.sentenceFailure !== undefined
  }
  // These are the final, re-segmented sentence indices sent to the device.
  synthesizedBefore(index: number): string {
    let text = ''
    for (const [i, sentence] of this.synthesized) if (i < index) text += sentence
    // A skipped opener or a secondary split may leave whitespace at the edges.
    return text.trim()
  }
  private resolveInitialOpenSec(estimatedFirstSec: number): number {
    const steadySec = this.firstBufferSec
    if (steadySec <= 0) return 0
    const marginSec = this.playback.ttsBufferMarginMs / 1000
    const fastTarget = Math.min(
      steadySec,
      Math.max(0.16, this.engine.initialFirstBufferSec ?? Math.min(0.5, steadySec))
    )
    const rtf = this.engine.productionRtf * 1.05
    if (rtf <= 1.0) return fastTarget + marginSec
    // Keep the full estimated production deficit for slow workers. steadySec
    // caps pre-roll, it is not a lower bound on a short opener's duration.
    const deficitSec = (rtf - 1) * estimatedFirstSec
    return Math.min(steadySec, Math.max(fastTarget, deficitSec)) + marginSec
  }
  private loudnessOptions(
    emotion: EmotionTag,
    maxWindowSec: number,
    maxWindowChunks = 48,
    initialWindowSec?: number
  ): LoudnessOptions {
    const emotionOffset = this.playback.ttsEmotionGainDb?.[emotion] ?? DEFAULT_EMOTION_GAIN_DB[emotion]
    return {
      enabled: this.playback.ttsLoudnessNormalize ?? true,
      targetDbfs: this.playback.ttsTargetRmsDbfs ?? DEFAULT_TARGET_RMS_DBFS,
      gainOffsetDb: emotionOffset + (this.engine.gainDb?.(emotion, this.voice) ?? 0),
      ...(this.playback.ttsPlaybackMode === 'adaptive' ? { minGainDb: -18, tameAccents: true } : {}),
      maxWindowSec,
      maxWindowChunks,
      ...(initialWindowSec !== undefined ? { initialWindowSec } : {}),
    }
  }
  private firstLoudnessReleaseSec(): number {
    return Math.max(0.24, Math.min(0.8, this.engine.initialFirstBufferSec ?? 0.5))
  }
  private async *synthesize(sentence: Sentence, signal: AbortSignal): AsyncGenerator<AudioChunk> {
    let failed = false
    let samples = 0
    // Check the final merged/split text before the engine can start any work.
    // A job with zero PCM leaves the previous audible tail adjacent to the next job.
    let nextTail = this.speechTail
    const { safety, traces } = this.options
    const job = SpeechJob.prepare(this.engine, sentence, this.voice, spoken => {
      if (!safety) return true
      const checked = safety.filter.splitSafePrefix(this.speechTail + spoken, false)
      if (checked.matched !== null) {
        safety.onBlock()
        return false
      }
      nextTail = checked.hold
      return true
    })
    if (!job) {
      // A caller may report a block without aborting the turn.
      this.sentenceFailure = 'stop'
      return
    }
    if (signal.aborted) return
    this.synthesisStartedAt ??= performance.now()
    notifyTrace(traces, job.id, 'synthesis', { segmentIndex: job.index })
    if (signal.aborted) return
    for await (const chunk of this.engine.synthesize(job, signal, () => { failed = true }, this.fail)) {
      if (chunk.samples.length && !samples) {
        this.firstRawPcmAt ??= performance.now()
        notifyTrace(traces, sentence.id, 'raw_pcm', { segmentIndex: sentence.index })
      }
      samples += chunk.samples.length
      yield chunk
    }
    if (signal.aborted) return
    if (failed || samples === 0) {
      // With partial audio the audible prefix is unknown. Do not guess the next
      // filter boundary. Zero PCM keeps the last successful tail intact.
      this.sentenceFailure = samples > 0 && safety?.filter.active ? 'stop' : 'skip'
      notifyTrace(traces, sentence.id, 'synthesis_failed', { segmentIndex: sentence.index })
      return
    }
    this.speechTail = nextTail
    this.synthesized.set(sentence.index, sentence.text)
  }
  private async *adaptive(sentence: Sentence): AsyncGenerator<AudioChunk> {
    if (this.signal.aborted) return
    // A sentence has a finite text-derived budget. Collect independently of device credit
    // so the pre-start speed estimate measures synthesis rather than playback backpressure.
    const chars = Array.from(sentence.text).filter(char => /[\p{L}\p{N}]/u.test(char)).length
    const estimatedSec = Math.max(1, chars * 0.24)
    const budgetSec = Math.max(4, estimatedSec * 2)
    const queue = new Channel<AudioChunk>(Math.ceil(budgetSec * 50))
    const local = new AbortController()
    const cancel = () => {
      local.abort()
      queue.close()
      release()
    }
    let release!: () => void
    const ready = new Promise<void>(resolve => {
      release = resolve
    })
    let generatedSec = 0,
      firstAt = 0,
      opened = false
    const cancellation = addAbortListener(this.playbackSignal, cancel)
    const producer = (async () => {
      try {
        for await (const chunk of this.synthesize(sentence, local.signal)) {
          if (local.signal.aborted) break
          const now = performance.now()
          if (firstAt === 0) firstAt = now
          generatedSec += chunk.samples.length / audioFormat.sampleRate
          if (!opened && queue.length >= queue.maxCapacity) {
            opened = true
            this.observe({
              type: 'buffer_open',
              id: sentence.id,
              generatedSec,
              estimatedSec,
              reason: 'queue-full',
              marginMs: this.playback.ttsBufferMarginMs,
            })
            release()
          }
          await queue.push(chunk)
          const firstGroupSec = this.engine.firstGroupSec ?? 0.16
          const minOpenSec =
            sentence.index === 0
              ? Math.min(0.8, Math.max(0.24, this.engine.initialFirstBufferSec ?? 0.45))
              : 0.8
          if (!opened && generatedSec >= minOpenSec && generatedSec > firstGroupSec + 0.02) {
            const currentRtf = (now - firstAt) / 1000 / (generatedSec - firstGroupSec)
            const rtf = Math.max(1, this.engine.productionRtf * 1.05, currentRtf * 1.05)
            const remainingSec = Math.max(0, estimatedSec - generatedSec)
            const requiredSec =
              Math.max(minOpenSec, (rtf - 1) * remainingSec) + this.playback.ttsBufferMarginMs / 1000
            if (generatedSec >= requiredSec || generatedSec >= budgetSec - 0.02) {
              opened = true
              this.observe({
                type: 'buffer_open',
                id: sentence.id,
                generatedSec,
                estimatedSec,
                currentRtf,
                historyRtf: this.engine.productionRtf,
                rtf,
                requiredSec,
                marginMs: this.playback.ttsBufferMarginMs,
              })
              release()
            }
          }
        }
      } catch (error) {
        if (!local.signal.aborted) this.fail(error)
      } finally {
        queue.close()
        release()
      }
    })()
    try {
      await ready
      const { signal, failure } = this
      const drainQueue = async function* (): AsyncGenerator<AudioChunk> {
        for await (const chunk of queue) {
          if (signal.aborted) return
          failure.throwIfAborted()
          yield chunk
        }
      }
      const initialReleaseSec = sentence.index === 0 ? this.firstLoudnessReleaseSec() : undefined
      for await (const chunk of normalizeAudioChunks(
        drainQueue(),
        this.loudnessOptions(sentence.emotion, 1.2, 48, initialReleaseSec)
      )) {
        if (this.signal.aborted) return
        this.failure.throwIfAborted()
        yield chunk
      }
      await producer
      this.failure.throwIfAborted()
    } finally {
      local.abort()
      queue.close()
      await producer
      cancellation[Symbol.dispose]()
    }
  }
  private async *segmented(
    sentences: AsyncIterable<Sentence>, policy: SegmentPolicy
  ): AsyncGenerator<AudioChunk & { sentence: Sentence }> {
    if (this.signal.aborted) return
    type Item =
      | { type: 'start'; sentence: Sentence }
      | { type: 'end'; sentence: Sentence; samples: number; genMs: number }
      | { type: 'pcm'; sentence: Sentence; chunk: AudioChunk }
    const queue = new Channel<Item>(160)
    const local = new AbortController()
    const intakeCapacity = 4
    const pending: Sentence[] = []
    let intakeDone = false
    let intakeReadable = () => {}
    let intakeWritable = () => {}
    let stopReading = () => {}
    let release!: () => void
    const ready = new Promise<void>(resolve => {
      release = resolve
    })
    let opened = false,
      playoutEndMs = 0,
      inputWaitUntil: number | undefined,
      generated = 0,
      index = 0,
      id = '',
      openTargetSec = this.resolveInitialOpenSec(1.5),
      timer: ReturnType<typeof setTimeout> | null = null
    let previousTailRms = 0
    let pauseSmoother: PauseSmoother | undefined
    let previousEmotion: EmotionTag | undefined
    const open = (reason: string) => {
      if (opened) return
      opened = true
      // Earliest continuous playout. Device startup and backpressure can only add headroom.
      playoutEndMs = performance.now() + generated * 1000 / audioFormat.sampleRate
      if (timer !== null) clearTimeout(timer)
      this.observe({
        type: 'buffer_open',
        id,
        index: 0,
        generatedSec: generated / audioFormat.sampleRate,
        requiredSec: openTargetSec,
        reason,
      })
      release()
    }
    const pushItem = async (item: Item): Promise<void> => {
      if (!opened && queue.length >= queue.maxCapacity) open('queue-full')
      await queue.push(item)
    }
    const cancel = () => {
      local.abort()
      stopReading()
      intakeReadable()
      intakeWritable()
      queue.close()
      if (timer !== null) clearTimeout(timer)
      release()
    }
    const cancellation = addAbortListener(this.playbackSignal, cancel)
    const intake = (async () => {
      let iterator: AsyncIterator<Sentence> | undefined
      try {
        iterator = sentences[Symbol.asyncIterator]()
        while (!local.signal.aborted) {
          if (pending.length === intakeCapacity) {
            await new Promise<void>(resolve => { intakeWritable = resolve })
            intakeWritable = () => {}
          }
          if (local.signal.aborted) break

          const stopped = new Promise<undefined>(resolve => { stopReading = () => resolve(undefined) })
          const nextPromise = iterator.next()
          nextPromise.catch(() => {})
          const result = await Promise.race([nextPromise, stopped])
          stopReading = () => {}
          if (local.signal.aborted || result === undefined) break
          if (result.done) {
            iterator = undefined
            break
          }
          pending.push(result.value)
          intakeReadable()
        }
      } catch (error) {
        if (!local.signal.aborted) this.fail(error)
      } finally {
        intakeDone = true
        intakeReadable()
        // Async generators can defer return() until a stalled next() settles.
        const unfinished = iterator
        if (unfinished) void Promise.resolve().then(() => unfinished.return?.()).catch(() => {})
      }
    })()
    const synthesizePart = async (part: Sentence) => {
      const sentence = { ...part, index: index++ }
      const openingChars = sentence.index === 0 ? Array.from(part.text).length : 0
      const estimatedSec = sentence.index === 0 ? Math.max(1.2, openingChars * 0.22) : 0
      if (sentence.index === 0) openTargetSec = Math.max(policy.minOpeningSec, this.resolveInitialOpenSec(estimatedSec))
      const started = performance.now()
      let samples = 0
      let tailSamples = 0
      let tailSampleRate: number = audioFormat.sampleRate
      const tail: Float32Array[] = []
      await pushItem({ type: 'start', sentence })
      if (local.signal.aborted) return
      const windowSec = Math.min(3.5, Math.max(1.2, this.firstBufferSec || 1.5))
      if (!pauseSmoother || previousEmotion !== sentence.emotion) pauseSmoother = new PauseSmoother()
      let initialReleaseSec = this.firstLoudnessReleaseSec()
      if (!opened && sentence.index > 0) {
        initialReleaseSec = Math.max(0.24, Math.min(initialReleaseSec, openTargetSec - generated / audioFormat.sampleRate))
      }
      for await (const chunk of normalizeAudioChunks(
        this.synthesize(sentence, local.signal),
        {
          ...this.loudnessOptions(sentence.emotion, windowSec, 64, initialReleaseSec),
          releaseByMs: opened ? playoutEndMs - FOLLOW_UP_LEAD_MS : undefined,
          preRollDeadlineMs: opened ? undefined : inputWaitUntil,
          previousTailRms: previousEmotion === sentence.emotion ? previousTailRms : 0,
          pauseSmoother,
          createSegmentFilter: policy.createFilter,
        }
      )) {
        if (local.signal.aborted) return
        samples += chunk.samples.length
        generated += chunk.samples.length
        if (opened) {
          playoutEndMs = Math.max(playoutEndMs, performance.now()) + chunk.samples.length * 1000 / audioFormat.sampleRate
        }
        if (chunk.sampleRate > 0) tailSampleRate = chunk.sampleRate
        tail.push(chunk.samples)
        tailSamples += chunk.samples.length
        while (tail.length > 1 && tailSamples - tail[0].length >= tailSampleRate) tailSamples -= tail.shift()!.length
        await pushItem({ type: 'pcm', sentence, chunk })
        if (!opened) {
          // Keep returning credits during a timed hold. Only fall back to the
          // configured sample buffer if even one extra group cannot cover the deficit.
          const groupSec = this.engine.firstGroupSec ?? 0
          let waitMs = 0
          if (sentence.index === 0 && this.firstRawPcmAt !== null && generated < Math.round(groupSec * audioFormat.sampleRate)) {
            const waiting = !intakeDone && !pending.length && openingChars <= 12
            const hold = this.engine.firstGroupHoldMs?.(estimatedSec, waiting) ?? 0
            waitMs = Math.ceil(this.firstRawPcmAt + hold - performance.now())
          }
          const limitMs = policy.holdBudgetMs + groupSec * 1000
          if (waitMs > limitMs) {
            const targetSec = Math.min(this.firstBufferSec, waitMs / 1000) + this.playback.ttsBufferMarginMs / 1000
            openTargetSec = Math.max(openTargetSec, targetSec)
          }
          if (generated < openTargetSec * audioFormat.sampleRate) continue
          if (waitMs > 0) timer ??= setTimeout(() => open('target'), Math.min(waitMs, limitMs))
          else open('target')
        }
      }
      previousTailRms = measureTailSpeechRms(tail, tailSampleRate)
      previousEmotion = sentence.emotion
      await pushItem({ type: 'end', sentence, samples, genMs: performance.now() - started })
      if (!opened && timer === null && samples > 0) {
        const waitMs = policy.inputWaitMs
        inputWaitUntil = performance.now() + waitMs
        timer = setTimeout(() => open('input-wait'), waitMs)
      }
    }
    const producer = (async () => {
      try {
        while (!local.signal.aborted) {
          if (pending.length === 0 && !intakeDone) {
            await new Promise<void>(resolve => { intakeReadable = resolve })
            intakeReadable = () => {}
          }
          if (local.signal.aborted || pending.length === 0) break

          const input = pending.shift()!
          id = input.id
          let text = input.text
          if (index > 0 && input.index > 0) {
            while (pending.length > 0) {
              const next = pending[0]
              if (next.index === 0 || next.id !== input.id || next.emotion !== input.emotion) break
              const combined = text + next.text
              if (Array.from(combined).length > policy.maxChars) break
              pending.shift()
              text = combined
            }
          }
          intakeWritable()
          for await (const part of policy.split({ ...input, text }, index === 0 && !opened, local.signal)) {
            if (local.signal.aborted) break
            await synthesizePart({ ...input, text: part })
            if (this.sentenceFailure === 'stop') return
          }
        }
      } catch (error) {
        if (!local.signal.aborted) this.fail(error)
      } finally {
        queue.close()
        if (timer !== null) clearTimeout(timer)
        if (!local.signal.aborted && !opened && generated > 0) open('complete')
        else release()
      }
    })()
    try {
      await ready
      for await (const item of queue) {
        if (this.signal.aborted) return
        this.failure.throwIfAborted()
        const sentence = item.sentence
        if (item.type === 'start') this.segmentStart(sentence)
        else if (item.type === 'end') this.sentenceEnd(sentence, item.samples, item.genMs)
        else yield { ...item.chunk, sentence }
      }
      await producer
      this.failure.throwIfAborted()
    } finally {
      cancel()
      cancellation[Symbol.dispose]()
      await Promise.all([producer, intake])
    }
  }
  private segmentStart(sentence: Sentence): void {
    this.emit({
      type: 'segment_start',
      id: sentence.id,
      index: sentence.index,
      emotion: sentence.emotion,
      requestedEmotion: sentence.emotion,
      content: sentence.text,
      text: sentence.text,
      fallback: false,
      latencyMs: 0,
    })
  }

  private sentenceEnd(sentence: Sentence, samples: number, genMs: number): void {
    this.emit({
      type: 'sentence_end',
      id: sentence.id,
      index: sentence.index,
      sentenceIndex: sentence.index,
      emotion: sentence.emotion,
      text: sentence.text,
      language: 'zh',
      chars: Array.from(sentence.text).length,
      audioSec: samples / audioFormat.sampleRate,
      genMs,
    })
  }

  async *run(sentences: AsyncIterable<Sentence>): AsyncGenerator<AudioChunk & { sentence: Sentence }> {
    const policy = this.engine.segments
    if (policy && this.playback.ttsPlaybackMode === 'adaptive') {
      yield* this.segmented(sentences, policy)
      return
    }
    for await (const sentence of sentences) {
      if (this.signal.aborted) return
      this.failure.throwIfAborted()
      this.segmentStart(sentence)
      let samples = 0
      const started = performance.now()
      const buffered: AudioChunk[] = []
      const source =
        this.playback.ttsPlaybackMode === 'adaptive'
          ? this.adaptive(sentence)
          : this.playback.ttsPlaybackMode === 'stream'
            ? normalizeAudioChunksCausal(
                this.synthesize(sentence, this.playbackSignal),
                this.loudnessOptions(sentence.emotion, 0, 1)
              )
            : this.synthesize(sentence, this.playbackSignal)
      for await (const chunk of source) {
        if (this.signal.aborted) return
        this.failure.throwIfAborted()
        samples += chunk.samples.length
        if (this.playback.ttsPlaybackMode === 'sentence') buffered.push(chunk)
        else yield { ...chunk, sentence }
      }
      if (this.signal.aborted) return
      this.failure.throwIfAborted()
      if (buffered.length > 0) {
        const fromBuffered = async function* (): AsyncGenerator<AudioChunk> {
          for (const chunk of buffered) yield chunk
        }
        for await (const chunk of normalizeAudioChunks(
          fromBuffered(),
          this.loudnessOptions(sentence.emotion, Infinity, Infinity)
        )) {
          if (this.signal.aborted) return
          this.failure.throwIfAborted()
          yield { ...chunk, sentence }
        }
        if (this.signal.aborted) return
        this.failure.throwIfAborted()
      }
      this.sentenceEnd(sentence, samples, performance.now() - started)
      if (this.sentenceFailure === 'stop') return
    }
  }
}
