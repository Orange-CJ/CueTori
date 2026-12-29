import type { AudioChunk, EmotionTag, MemoryChatPair, Message, Payload, ReplyItem, Sentence, ServerPayloads, WorldEvent } from '../contracts/index'
import type { TurnDiagnostics, TurnTrace } from './turn/diagnostics'

export type Submit = (event: Payload<ServerPayloads>, audience?: 'stage' | 'operator' | 'all') => void
export type Prompt = readonly Message[]
// An asynchronous filter can defer its decision until the input reaches the head of the FIFO.
export type FilterResult = WorldEvent | null | (() => WorldEvent | null)
export type BeforeEvent = (event: WorldEvent, signal: AbortSignal) => Promise<FilterResult> | undefined

// Call before dispatch with a stable, opaque conversation key. False requires a fresh thread.
export type AttachProviderSession = (session: object, reused: boolean) => boolean

// Optional observers can throw or return a rejected promise even when typed as void.
// Run synchronous callbacks in order, without making acknowledgements wait for them.
export function notify(label: string, send: () => unknown): void {
  const report = (error: unknown) => {
    let message: string
    try { message = String(error) } catch { message = 'unprintable error' }
    console.error(label, message)
  }
  try {
    const result = send()
    if (result !== undefined) void Promise.resolve(result).catch(report)
  } catch (error) {
    report(error)
  }
}

// Snapshot reads are synchronous. Never inject a returned promise into a trace or frame.
export function readDiagnostic<T>(label: string, read: () => T): T | undefined {
  let result: T | undefined
  notify(label, () => {
    const value = read()
    if (value != null && typeof (value as { then?: unknown }).then === 'function') return value
    result = value
  })
  return result
}

export function notifyCount(metrics: Pick<TurnDiagnostics, 'count'>, name: string, amount?: number): void {
  notify(name, () => metrics.count(name, amount))
}

export function notifyTrace(traces: TurnTrace | undefined, ...[key, code, fields]: Parameters<TurnTrace['note']>): void {
  if (traces) notify('trace.' + code, () => traces.note(key, code, fields))
}

export class SummaryAuthError extends Error {}
export class SummaryUnavailable extends Error {
  constructor(message: string, readonly retryAfterMs: number) {
    super(message)
  }
}
export const clip = (value: string, n: number) => Array.from(value).slice(0, n).join('')
export const normalizeEventId = (id: string): string => clip(id, 200)
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
export const viewerText = (event: WorldEvent): string => event.paidMessage?.text ?? event.text
export function viewerKind(event: WorldEvent): ReplyItem['kind'] {
  return event.tags.includes('sc') ? 'sc' : event.tags.includes('guard') ? 'guard'
    : event.tags.includes('gift') || event.tags.includes('free_gift') ? 'gift' : 'chat'
}
export function sanitizeChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...baseEnv }
  for (const key of Object.keys(env)) {
    if (/^((deepseek|llm|gemini|openai|anthropic)_api_key|bili_cookie|vtuber_event_tokens|vtuber_plugin_data_dir|vtuber_astra_(home|enabled|model|keywords))$/i.test(key)) delete env[key]
  }
  return env
}
export type ChatPair = Omit<MemoryChatPair, 'bucket'>
// Transport progress drives timeouts and prompt reuse. The final delta is consumed before onTailWait.
export type RequestProgress =
  | { type: 'request'; attempt: number }
  | { type: 'socket'; reused: boolean }
  | { type: 'tls_ready' | 'request_flushed' | 'first_bytes' | 'response_progress' | 'tool_tail' | 'tools_start' | 'tools_done' }
  | { type: 'response_headers'; status: number | undefined }
  | { type: 'transport_error'; code: string }
export type SentenceFailure = 'skipped' | 'failed' | 'partial'
export type SegmentFilter = (smoothed: Float32Array, original: Float32Array, sampleRate: number) => Float32Array
export interface SegmentPolicy {
  readonly maxChars: number
  readonly minOpeningSec: number
  readonly inputWaitMs: number
  readonly holdBudgetMs: number
  createFilter?(this: void): SegmentFilter
  split(input: Sentence, opening: boolean, signal: AbortSignal): AsyncIterable<string>
}

// Freeze only the primitives that cross the execution boundary. A renderer gets
// the original sentence, never this normalized text or a mutable voice selector.
export class SpeechJob {
  private constructor(
    readonly id: string, readonly index: number, readonly emotion: EmotionTag,
    readonly text: string, readonly voice: string | undefined,
  ) { Object.freeze(this) }

  static prepare(engine: SentenceEngine, sentence: Sentence, voice?: string): SpeechJob
  static prepare(engine: SentenceEngine, sentence: Sentence, voice: string | undefined,
    approve: (text: string) => boolean): SpeechJob | null
  static prepare(engine: SentenceEngine, sentence: Sentence, voice = engine.voice, approve?: (text: string) => boolean) {
    const { id, index, emotion, text } = sentence
    const spoken = engine.speechText ? engine.speechText(text) : text
    if (typeof spoken !== 'string') throw Error('Missing speech text')
    if (approve && !approve(spoken)) return null
    return new SpeechJob(id, index, emotion, spoken, voice)
  }
}

export interface SentenceEngine {
  readonly voice?: string
  speechText?(text: string): string
  demoBufferSec?(chars: number): number
  productionRtf: number
  firstGroupSec?: number
  firstGroupHoldMs?(estimatedSec: number, waitingForText: boolean): number
  segments?: SegmentPolicy
  firstBufferSec?: number
  initialFirstBufferSec?: number
  gainDb?(emotion: EmotionTag, voice?: string): number
  synthesize(
    sentence: SpeechJob,
    signal: AbortSignal,
    onFailure?: (result: SentenceFailure) => void,
    // Unlike a sentence failure, an engine exit invalidates queued audio even while next() is suspended.
    onFatal?: (error: Error) => void,
  ): AsyncIterable<AudioChunk>
}
/** 有界单生产者/单消费者队列。close 后未消费项仍可读；满时生产者等待。 */
export class Channel<T> implements AsyncIterable<T> {
  private values: T[] = []
  private readers: (() => void)[] = []
  private writers: (() => void)[] = []
  private closed = false
  constructor(private readonly capacity: number) {}
  get length(): number {
    return this.values.length
  }
  get maxCapacity(): number {
    return this.capacity
  }
  get hasWaitingWriter(): boolean {
    return this.writers.length > 0
  }
  async push(value: T): Promise<void> {
    while (!this.closed && this.values.length >= this.capacity)
      await new Promise<void>(r => this.writers.push(r))
    if (this.closed) return
    this.values.push(value)
    this.readers.splice(0).forEach(r => r())
  }
  close(): void {
    this.closed = true
    this.readers.splice(0).forEach(r => r())
    this.writers.splice(0).forEach(r => r())
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    while (true) {
      while (!this.closed && this.values.length === 0) await new Promise<void>(r => this.readers.push(r))
      if (this.values.length === 0) return
      const value = this.values.shift()!
      const writer = this.writers.shift()
      if (writer !== undefined) writer()
      yield value
    }
  }
}
