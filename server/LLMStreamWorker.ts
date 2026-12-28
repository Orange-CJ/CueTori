import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { Agent as HttpsAgent, globalAgent, request as httpsRequest } from 'node:https'
import { finished } from 'node:stream/promises'
import { emotionTags, llmUrl, modelId, normalizeChunk, timing } from '../contracts/index'
import type { Settings, StreamEvent, ToolDefinition, Usage } from '../contracts/index'
import { chatRequest } from './ChatCompletions'
import { summaryUpdate } from './Summary'
import { anthropicRequest, AnthropicStream } from './AnthropicStream'
import { responsesRequest, ResponsesStream } from './ResponsesStream'
import { check, nativeJson, record, type NativeContext, type NativeHistory } from './NativeStream'
import { chatProfile, llmToolsEnabled, type LlmEndpoint } from './LlmEndpoint'
export type { LlmEndpoint } from './LlmEndpoint'
import { notify, SummaryAuthError, SummaryUnavailable, type ChatPair, type Prompt, type RequestProgress } from './types'
import { parseRetryAfterMs } from './retryAfter'
import { observeChatTools, ToolRound, type CompletionMessage } from './ModelTools'
import { invalidToolRound, type CompletionSource, type ModelFailure, type StreamEngine, type ToolRequest } from './turn/ModelCompletion'
const PRE_SOCKET_ECONNRESET_RETRY_DELAYS_MS = [250, 500, 1000] as const
// Speech often outlasts Node's 5 s free-socket timeout. Keep a small pool across turns
// without changing other HTTPS users or replacing a custom global proxy agent.
const modelAgent = globalAgent.constructor === HttpsAgent
  ? new HttpsAgent({ ...globalAgent.options, keepAlive: true, timeout: 15_000, maxFreeSockets: 2 })
  : globalAgent
const rawEmotionMarkers = emotionTags.map(tag => `[emotion:${tag}]`)
// A bare word label is prose. JSON array elements such as strings, objects
// and the three JSON literals must not turn into text on a parse failure.
const rawLabel = /^\[(?!(?:true|false|null|DONE)[ \t]*\])[\p{L}][\p{L}\p{M}\p{N}_ \t-]{0,63}\]/u
const partialLabel = /^\[(?:[\p{L}][\p{L}\p{M}\p{N}_ \t-]{0,63})?$/u
const reservedPrefixes = ['[true', '[false', '[null', '[DONE]']
const ambiguousPrefix = (marker: string) => reservedPrefixes.some(prefix => prefix.startsWith(marker.trim()))
const quotedToken = /^\s*"(?:[^"\\]|\\.)*"/u
const quotedProseSuffix = /^[\p{L}\p{N}，。！？、；：!?.,;:()\]（）】]/u
const partialQuotedText = /^\s*"(?:[^"\\]|\\.)*\\?$/u
const partialQuotedColon = /^:\s*(?:t|tr|tru|f|fa|fal|fals|n|nu|nul)?$/u
const quotedJsonValue = /^:\s*(?:[\[{"\d-]|(?:true|false|null)\b)/u
const prosePunctuation = /^[，。！？、；：!?.,;:)\]）】]+$/u
const templateField = /^\{\s*"(?!(?:choices|delta|content|reasoning_content|usage|error|finish_reason)")[\p{L}_][\p{L}\p{N}_]*"\s*:\s*\p{Script=Han}+\s*\}$/u
const protocolKeys = ['choices', 'delta', 'message', 'content', 'reasoning_content', 'usage', 'error', 'finish_reason', 'ping']
const isProtocolObject = (object: object) => protocolKeys.some(key => key in object)
function containsReasoning(object: object): boolean {
  const pending = [object]
  while (pending.length) {
    const next = pending.pop()!
    if ('reasoning_content' in next && next.reasoning_content) return true
    for (const value of Object.values(next)) {
      if (value !== null && typeof value === 'object') pending.push(value)
    }
  }
  return false
}
// Raw SSE may quote JSON in prose. Hold the candidate until its syntax is known.
class InlineJsonText {
  private held = ''
  private depth = 0
  private firstKey = false
  private quoted = false
  private escaped = false
  private objectStart = 0
  private opener = ''
  private previous = ''
  private lastToken = ''
  private delivered = 0
  private omittedPrefix = false
  private proseBeforeObject = false
  private rawObject = false

  get pending() { return this.depth > 0 }
  get unconfirmed() { return this.held.length > this.delivered }
  get expectsRawValue() { return this.rawObject && this.pending && !this.quoted && ['[', ',', ':'].includes(this.lastToken) }
  get bareObject() { return this.delivered === 0 && !this.held.slice(0, this.objectStart).trim() }

  read(chunk: string, plain: boolean): string {
    const text = this.held + chunk
    const trusted = !plain && !this.unconfirmed
    if (!trusted && (this.omittedPrefix || text.length > 1048576)) throw new Error('SSE text exceeds limit')
    let outside = 0
    for (let i = 0; i < chunk.length; i++) {
      const char = chunk[i]
      if (!this.pending) {
        if (char === '{') {
          if (plain && jsonAfterLabel.test(chunk.slice(outside, i))) throw new Error('Unexpected JSON after label')
          this.objectStart = this.held.length + i
          this.omittedPrefix = false
          this.rawObject = !trusted
          this.opener = chunk[i - 1] ?? this.previous
          this.proseBeforeObject = this.previous !== '' || Boolean(text.slice(0, this.objectStart).trim())
          this.depth = 1
          this.firstKey = true
        }
        continue
      }
      if (this.firstKey) {
        if (/\s/u.test(char)) continue
        this.firstKey = false
        if (char !== '"' && char !== '}') {
          if (!trusted && !text.slice(0, this.objectStart).trim()) throw new Error('Invalid JSON object in SSE')
          this.depth = 0
          if (char === '{') i--
          continue
        }
      }
      if (this.quoted) {
        if (this.escaped) this.escaped = false
        else if (char === '\\') this.escaped = true
        else if (char === '"') this.quoted = false
      } else if (char === '"') this.quoted = true
      else if (char === '{') this.depth++
      else if (char === '}' && --this.depth === 0) {
        if (!trusted) {
          const end = this.held.length + i + 1
          const literal = text.slice(this.objectStart, end)
          if (!(this.proseBeforeObject && templateField.test(literal))) {
            const object: object = JSON.parse(literal)
            const tail = chunk.slice(i + 1).trim()
            const bare = this.delivered === 0 && !text.slice(0, this.objectStart).trim()
            // An inline metadata example can start on a new frame after its prose prefix.
            if (tail && bare && isProtocolObject(object) &&
                !(this.proseBeforeObject && prosePunctuation.test(tail) &&
                  normalizeChunk(object).every(event => event.type === 'usage'))) {
              throw new Error('Unexpected trailing data after SSE protocol object')
            }
            if (containsReasoning(object) && (!bare || tail)) {
              throw new Error('Unexpected reasoning envelope in SSE text')
            }
          }
        }
        outside = i + 1
      } else if ((this.opener === '`' && char === '`') || (this.opener === '“' && char === '”')) {
        if (/^\{\s*"[^"\\]+"\s*:\s*$/u.test(text.slice(this.objectStart, this.held.length + i))) this.depth = 0
        this.opener = ''
      }
    }
    if (plain && !this.pending && jsonAfterLabel.test(chunk.slice(outside))) throw new Error('Unexpected JSON after label')
    const output = trusted ? chunk : this.pending ? '' : text.slice(this.delivered)
    // Only raw candidates need full reassembly. Retain a small prefix of a trusted
    // example for a possible switch to raw text, never a whole streamed answer.
    if (!this.pending) this.omittedPrefix = false
    else if (trusted && text.length - this.objectStart > 4096) this.omittedPrefix = true
    this.held = this.pending && !this.omittedPrefix ? (trusted ? text.slice(this.objectStart) : text) : ''
    this.delivered = this.pending && !this.omittedPrefix ? (trusted ? this.held.length : this.delivered) : 0
    if (trusted && this.pending) this.objectStart = 0
    if (this.pending) this.lastToken = chunk.trimEnd().at(-1) ?? this.lastToken
    if (chunk.length) this.previous = chunk[chunk.length - 1]
    return output
  }
}
// A raw event can start midway through a label that began in an earlier JSON delta.
const jsonAfterLabel = /\]\s*(?:\[\s*(?:[\[{"\d-]|true\b|false\b|null\b)|(?:,\s*)?"[^"]+"\s*:)/u
const jsonRemainder = /^(?:[}\]]*\s*,\s*"[^"]+"\s*:|\}\s*$|[}\]][}\],\s]*[}\]]\s*$)/u
const startsWithRawMarker = (s: string) => rawLabel.test(s) || rawEmotionMarkers.some(marker => s.startsWith(marker))
const mayCompleteRawMarker = (s: string) => partialLabel.test(s) || rawEmotionMarkers.some(marker => marker.startsWith(s))
const isUnavailableHttpStatus = (status: number): boolean =>
  status === 401 || status === 403 || status === 408 || status === 429 || status >= 500
function requestCompletion(
  url: string,
  auth: Record<string, string>,
  buildBody: () => string,
  signal: AbortSignal,
  progress: (event: RequestProgress) => void,
  budget?: LlmEndpoint['budget']
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const target = new URL(url)
    const sendRequest = target.protocol === 'http:' ? httpRequest : httpsRequest
    let attempt = 0,
      timer: NodeJS.Timeout | undefined,
      activeReq: ClientRequest | null = null,
      settled = false
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      cleanup()
      callback()
    }
    const abort = (): void => {
      const req = activeReq
      activeReq = null
      req?.destroy()
      finish(() => reject(signal.reason))
    }
    signal.addEventListener('abort', abort, { once: true })
    const send = (): void => {
      if (budget && budget.remaining <= 0) return finish(() => reject(new Error('模型请求额度已用完')))
      progress({ type: 'request', attempt: attempt + 1 })
      // A synchronous callback can revoke the prompt before a socket or retry exists.
      if (settled) return
      // Materialize results after observers and again on every transport retry.
      let body: string
      try { body = buildBody() }
      catch (error) { return finish(() => reject(error)) }
      if (settled) return
      if (budget) budget.remaining--
      let socketAssigned = false
      let responseReceived = false
      const req = sendRequest(
        target,
        {
          method: 'POST',
          ...(target.protocol === 'https:' && { agent: modelAgent }),
          headers: {
            ...auth,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
        },
        response => {
          progress({ type: 'response_headers', status: response.statusCode })
          activeReq = null
          responseReceived = true
          finish(() => resolve(response))
        }
      )
      activeReq = req
      req.once('socket', socket => {
        socketAssigned = true
        progress({ type: 'socket', reused: req.reusedSocket })
        if (socket.connecting && target.protocol === 'https:')
          socket.once('secureConnect', () => progress({ type: 'tls_ready' }))
      })
      req.once('finish', () => progress({ type: 'request_flushed' }))
      req.on('error', (error: NodeJS.ErrnoException) => {
        if (settled) return
        progress({ type: 'transport_error', code: error.code ?? error.name })
        if (settled) return
        // Retry only when the request failed before socket assignment OR on a stale reused keep-alive socket before any response.
        if (
          error.code === 'ECONNRESET' &&
          (!socketAssigned || (req.reusedSocket && !responseReceived)) &&
          attempt < PRE_SOCKET_ECONNRESET_RETRY_DELAYS_MS.length
        ) {
          timer = setTimeout(send, PRE_SOCKET_ECONNRESET_RETRY_DELAYS_MS[attempt++])
          return
        }
        finish(() => reject(error))
      })
      req.end(body)
    }
    send()
  })
}
export function makeSummarizer(
  key: string, endpoint: LlmEndpoint, settings: () => Settings, shutdown: AbortSignal
) {
  return async (old: string, batch: readonly ChatPair[], invalidated: AbortSignal, compact = false) => {
    if (shutdown.aborted) throw new Error('summary aborted: shutting down')
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(new SummaryUnavailable('summary timeout', timing.llmRateLimitBackoffMs)), 15000)
    timer.unref()
    try {
      const worker = new LLMStreamWorker(
        key, { ...settings(), thinking: 'disabled' }, AbortSignal.any([abort.signal, shutdown, invalidated]), endpoint
      )
      const update = summaryUpdate(old, compact, batch)
      const raw = await worker.summarize([
        {
          role: 'system',
          content: update.instruction,
        },
        {
          role: 'user',
          content: JSON.stringify({
            old: update.input,
            batch: batch.map(({ kind, nickname, ask, said, delivery, ending }) =>
              ({ kind, nickname, ask, said, delivery, ending })),
          }),
        },
      ])
      return update.apply(raw)
    } finally {
      clearTimeout(timer)
    }
  }
}

export function httpCompletion(endpoint: LlmEndpoint, getKey: () => string | undefined): CompletionSource {
  return {
    get ready() { return !!getKey() },
    open(settings, signal, progress, sealPrompt) {
      const key = getKey()
      if (key) return new LLMStreamWorker(key, settings, signal, endpoint, progress, sealPrompt)
    },
  }
}

// HTTP status and in-band errors share one classification. A timeout may also carry a cooldown.
function failure(event: Extract<StreamEvent, { type: 'error' }>): Extract<StreamEvent, { type: 'error' }> & ModelFailure {
  const { status, retryAfterMs } = event
  const auth = status === 401 || status === 403
  const limited = status === 429 || (event.retriable && retryAfterMs !== undefined)
  return {
    ...event, auth, timeout: status === 408 || status === 504,
    ...(limited && !auth && { backoffMs: retryAfterMs ?? timing.llmRateLimitBackoffMs }),
  }
}

/** SSE 是唯一第三方 HTTP 边界，finish 后继续收 usage，末尾只交付一次 done。 */
export class LLMStreamWorker implements StreamEngine {
  readonly trace = 'http'
  get selectTools() {
    return llmToolsEnabled(this.endpoint, this.settings.thinking) ? this.select.bind(this) : undefined
  }

  constructor(
    private readonly key: string,
    private readonly settings: Readonly<Settings>,
    private readonly signal: AbortSignal,
    private readonly endpoint: LlmEndpoint = { url: llmUrl, model: modelId },
    private readonly progress: (event: RequestProgress) => void = () => {},
    private readonly sealPrompt?: () => void,
  ) {}
  async summarize(messages: Prompt): Promise<string> {
    let result = ''
    let unavailableRetryAfterMs: number | null = null
    for await (const event of this.runStream(messages, {
      kind: 'summary',
      onUnavailable: ms => { unavailableRetryAfterMs = ms },
    })) {
      if (event.type === 'text') result += event.delta
      else if (event.type === 'error') {
        if (event.status === 401 || event.status === 403) throw new SummaryAuthError(event.message)
        if (unavailableRetryAfterMs !== null) {
          throw new SummaryUnavailable(event.message, unavailableRetryAfterMs)
        }
        throw new Error(event.message)
      } else if (event.type === 'done') {
        if (event.finishReason !== 'stop') throw new Error(`summary ended: ${event.finishReason}`)
        this.signal.throwIfAborted()
        return result
      }
    }
    this.signal.throwIfAborted()
    throw new Error('incomplete summary stream')
  }
  stream(messages: Prompt, onTailWait?: (reason: string) => void) {
    return this.runStream(messages, { kind: 'turn', onTailWait })
  }

  private async *select(messages: Prompt, onTailWait: (reason: string) => void,
    tools: readonly ToolDefinition[]): AsyncGenerator<StreamEvent | ToolRequest> {
    const round = new ToolRound(tools, chatProfile(this.endpoint) === 'hydrogen')
    const history: NativeHistory = []
    for await (const event of this.runStream(messages, { kind: 'turn', round, tools, history, onTailWait })) {
      if (event.type !== 'done' || event.finishReason !== 'tool_calls') {
        yield event
        continue
      }
      let selection: ReturnType<ToolRound['selection']>
      try { selection = round.selection(messages) }
      catch { return yield invalidToolRound() }
      yield {
        type: 'tools', calls: selection.calls, usage: event.usage,
        resume: results => this.runStream(() => selection.messages(results()), { kind: 'turn', tools, history, onTailWait }),
      }
      return
    }
  }

  private async *runStream(
    input: readonly CompletionMessage[] | (() => readonly CompletionMessage[]),
    policy: { kind: 'summary'; onUnavailable: (retryAfterMs: number) => void }
      | { kind: 'turn'; round?: ToolRound; tools?: readonly ToolDefinition[]; history?: NativeHistory; onTailWait?: (reason: string) => void }
  ): AsyncGenerator<StreamEvent> {
    const round = policy.kind === 'turn' ? policy.round : undefined
    const onUnavailable = policy.kind === 'summary' ? policy.onUnavailable : undefined
    let finishReason: string | undefined,
      usage: Usage | undefined
    let responseReceived = false
    try {
      const observeUsage = policy.kind === 'turn' ? this.endpoint.onProviderUsage : undefined
      const ctx: NativeContext = {
        round, history: policy.kind === 'turn' ? policy.history ?? [] : [], tools: policy.kind === 'turn' ? policy.tools ?? [] : [],
        progress: () => this.progress({ type: 'response_progress' }),
        onUsage: observeUsage && (usage => notify('llm.usage', () => observeUsage(usage))),
      }
      const { dialect } = this.endpoint
      const auth: Record<string, string> = dialect === 'anthropic'
        ? { 'x-api-key': this.key, 'anthropic-version': '2026-10-21' }
        : { Authorization: `Bearer ${this.key}` }
      const native = dialect === 'anthropic' ? new AnthropicStream(ctx) :
        dialect === 'responses' ? new ResponsesStream(ctx) : undefined
      const buildBody = () => {
        const messages = typeof input === 'function' ? input() : input
        return dialect === 'anthropic' ? anthropicRequest(this.endpoint, this.settings, messages, ctx) :
          dialect === 'responses' ? responsesRequest(this.endpoint, this.settings, messages, ctx) :
            chatRequest(this.endpoint, this.settings, messages, round?.tools)
      }
      const response = await requestCompletion(this.endpoint.url, auth, buildBody, this.signal, event => {
        // An initial tool selection may still resend the prompt.
        if (event.type === 'response_headers' && !round) this.sealPrompt?.()
        this.progress(event)
      }, this.endpoint.budget)
      const status = response.statusCode
      if (status === undefined) throw new Error('HTTP response status missing')
      responseReceived = true
      if (status < 200 || status >= 300) {
        const header = response.headers['retry-after'],
          retry = Array.isArray(header) ? header[0] : header
        response.destroy()
        const retryAfterMs = parseRetryAfterMs(retry)
        if (isUnavailableHttpStatus(status)) onUnavailable?.(retryAfterMs)
        yield failure({
          type: 'error',
          status,
          code: String(status),
          message: `HTTP ${status}; Retry-After=${retry ?? 'none'}`,
          retriable: status === 408 || status === 429 || status >= 500,
          ...(retry ? { retryAfterMs } : {}),
        })
        return
      }
      const decoder = new TextDecoder()
      let buffer = '',
        data: string[] = [],
        doneMarker = false
      const inline = new InlineJsonText()
      let partialMarker = ''
      let trustedQuoteOpen = false
      let sawText = false
      let dataLength = 0
      const addData = (line: string) => {
        const value = line.slice(5).replace(/^ /, '')
        dataLength += value.length + (data.length ? 1 : 0)
        if (dataLength > 1048576) throw new Error('SSE event exceeds limit')
        data.push(value)
      }
      let quote = ''
      let completeQuote = false
      const flushQuote = (): StreamEvent[] => {
        if (!quote) return []
        if (!completeQuote) {
          const token = quotedToken.exec(quote)
          if (!token || !/^:\s*$/u.test(quote.slice(token[0].length).trimStart())) {
            throw new Error('Incomplete quoted SSE text')
          }
        }
        const delta: string = completeQuote ? JSON.parse(quote) : quote
        quote = ''
        return delta ? [{ type: 'text', delta }] : []
      }
      let tailTimer: ReturnType<typeof setTimeout> | undefined
      const parse = (value: string, embedded = false): StreamEvent[] => {
        if (value === '[DONE]') {
          const events = flushQuote()
          doneMarker = true
          return events
        }
        let raw: unknown
        let plain = false
        try {
          raw = JSON.parse(value)
        } catch (error) {
          if (finishReason !== undefined) return []
          const start = value.trimStart()
          if (!inline.pending && jsonRemainder.test(start)) throw error
          if ((!quote || completeQuote) && !inline.pending && start.startsWith('[') &&
              !startsWithRawMarker(start) && mayCompleteRawMarker(start)) {
            if (partialMarker) throw error
            partialMarker = value
            return flushQuote()
          }
          if (!quote && !inline.pending && start.startsWith('[') && !startsWithRawMarker(start)) throw error
          raw = value
          plain = true
        }
        if ((inline.pending && (raw === null || typeof raw !== 'object' || Array.isArray(raw) ||
              (inline.expectsRawValue && !('choices' in raw) && !('error' in raw) &&
                !('usage' in raw) && !('ping' in raw) &&
                (inline.bareObject || !containsReasoning(raw))))) ||
            typeof raw === 'number' || ((partialMarker || sawText) && (raw === null || typeof raw === 'boolean'))) {
          raw = value
          plain = true
        }
        const quotedStringFrame = !partialMarker && !inline.pending && typeof raw === 'string' && value.trimStart().startsWith('"')
        if (quotedStringFrame || (quote && !completeQuote && quotedToken.test(quote) &&
            raw !== null && typeof raw === 'object' && !isProtocolObject(raw))) {
          raw = value
          plain = true
        }
        const events: StreamEvent[] = []
        // A real SSE choice is independent of punctuation in earlier prose. Never execute
        // a synthetic envelope reconstructed from quoted or fragmented inline text.
        const choiceFrame = !embedded && !plain &&
          raw !== null && typeof raw === 'object' && 'choices' in raw && Array.isArray(raw.choices)
        const structured = choiceFrame && !inline.unconfirmed && (!quote || completeQuote) && !partialMarker
        // Only the isolated acceptance runner opts in. Keep raw fields off the UI channel.
        const onUsage = !embedded && !plain ? ctx.onUsage : undefined
        const chunks = normalizeChunk(raw, onUsage)
        if (finishReason === undefined && chunks[0]?.type !== 'error') {
          const advanced = observeChatTools(raw, structured, round)
          if (advanced === 'invalid') return [invalidToolRound()]
          if (advanced !== undefined) events.push(...flushQuote())
          if (advanced) this.progress({ type: 'response_progress' })
        }
        for (const event of chunks) {
          if (event.type === 'done') {
            events.push(...flushQuote())
            if (inline.unconfirmed) throw new Error('Incomplete JSON in SSE text')
            if (partialMarker) {
              if (ambiguousPrefix(partialMarker)) throw new Error('Incomplete bracketed text prefix')
              events.push({ type: 'text', delta: partialMarker })
              partialMarker = ''
            }
            if (finishReason === undefined) {
              // A synthetic stop would release provisional tool prose as a final answer.
              if (round && !choiceFrame) return [invalidToolRound()]
              finishReason = event.finishReason
              if (round && finishReason === 'tool_calls') this.progress({ type: 'tool_tail' })
            }
            if (event.usage !== undefined) usage = { ...usage, ...event.usage }
          } else if (event.type === 'usage') {
            usage = { ...usage, ...event.usage }
          } else if (finishReason === undefined || event.type === 'error') {
            if (event.type === 'text') {
              sawText = true
              let body = event.delta
              const bodyStart = body.trimStart()
              if (quote && completeQuote && bodyStart && (quotedStringFrame || !quotedProseSuffix.test(bodyStart))) {
                events.push(...flushQuote())
              }
              const quoteTail = bodyStart.slice(1).trimStart()
              const closesTrustedQuote = trustedQuoteOpen && bodyStart.startsWith('"') && !quotedToken.test(bodyStart) &&
                (!quoteTail || quotedProseSuffix.test(quoteTail))
              if (quote || (plain && !partialMarker && !inline.pending && !closesTrustedQuote && bodyStart.startsWith('"'))) {
                body = quote + body
                quote = ''
                if (body.length > 1048576) throw new Error('SSE text exceeds limit')
                const token = quotedToken.exec(body)
                const suffix = token ? body.slice(token[0].length).trimStart() : ''
                completeQuote = token !== null && !suffix
                if (completeQuote || (token ? partialQuotedColon.test(suffix) : partialQuotedText.test(body))) {
                  quote = body
                  continue
                }
                if (!token || !quotedProseSuffix.test(suffix) || quotedJsonValue.test(suffix)) {
                  throw new Error('Invalid quoted SSE text')
                }
              }
              trustedQuoteOpen = !plain && partialQuotedText.test(trustedQuoteOpen ? '"' + body : body)
              const ambiguousArray = partialMarker !== '' && ambiguousPrefix(partialMarker)
              if (ambiguousArray && !plain && !(raw && typeof raw === 'object' && 'choices' in raw && Array.isArray(raw.choices))) {
                throw new Error('Unexpected JSON value inside bracketed text prefix')
              }
              const delta = partialMarker + body
              const start = delta.trimStart()
              if (partialMarker && !startsWithRawMarker(start)) {
                if (!mayCompleteRawMarker(start)) throw new Error('Invalid bracketed text prefix')
                partialMarker = delta
                continue
              }
              partialMarker = ''
              const fromRaw = plain || inline.unconfirmed
              const text = inline.read(delta, plain)
              if (text) {
                if (fromRaw && text.trimStart().startsWith('{')) {
                  let object: unknown
                  try { object = JSON.parse(text) } catch { /* inline object followed by prose */ }
                  if (record(object)) {
                    // Bare examples without protocol fields are metadata, never synthetic calls.
                    if (isProtocolObject(object)) events.push(...parse(text, true))
                    continue
                  }
                }
                events.push({ type: 'text', delta: text })
              }
            } else {
              if (event.type === 'error' && event.status !== null && isUnavailableHttpStatus(event.status)) {
                onUnavailable?.(parseRetryAfterMs(undefined))
              }
              events.push(event)
            }
          }
        }
        return events
      }
      let eventName = ''
      const readNative = (value: string): StreamEvent[] => {
        const raw = nativeJson(value)
        check(native && record(raw) && typeof raw.type === 'string' && (!eventName || eventName === raw.type))
        const events: StreamEvent[] = []
        for (const event of native.read(raw)) {
          if (event.type === 'done') {
            doneMarker = true
            usage = event.usage
            finishReason = event.finishReason
            if (round && finishReason === 'tool_calls') this.progress({ type: 'tool_tail' })
          } else {
            if (event.type === 'error' && event.status !== null && isUnavailableHttpStatus(event.status))
              onUnavailable?.(parseRetryAfterMs(undefined))
            events.push(event)
          }
        }
        return events
      }
      // Only the opt-in tool selection request needs staging. Release a direct answer
      // at finish_reason, before the usage tail and before onTailWait closes the audio.
      const readFrame = (value: string): StreamEvent[] => {
        const events = native ? readNative(value) : parse(value)
        if (!round) return events
        const output: StreamEvent[] = []
        for (const event of events) {
          if (event.type !== 'text') output.push(event)
          else {
            if (!round.text(event.delta)) return [invalidToolRound()]
            this.progress({ type: 'response_progress' })
          }
        }
        if (finishReason === 'stop') {
          const answer = round.takeAnswer()
          if (answer === null) return [invalidToolRound()]
          if (answer) output.push({ type: 'text', delta: answer })
        }
        return output
      }
      const destroyResponse = (): void => {
        response.on('error', () => {})
        if (!response.destroyed) response.destroy()
      }
      if (this.signal.aborted) {
        destroyResponse()
        return
      }
      this.signal.addEventListener('abort', destroyResponse, { once: true })
      try {
        let firstBytes = true
        let trailingCR = false
        for await (const chunk of response.iterator({ destroyOnReturn: false })) {
          if (doneMarker || this.signal.aborted) break
          if (firstBytes) {
            this.progress({ type: 'first_bytes' })
            firstBytes = false
          }
          const decoded = decoder.decode(chunk, { stream: true })
          if (!decoded) continue
          buffer += trailingCR && decoded.startsWith('\n') ? decoded.slice(1) : decoded
          trailingCR = decoded.endsWith('\r')
          let lineEnd: number
          while ((lineEnd = buffer.search(/[\r\n]/)) !== -1) {
            const line = buffer.slice(0, lineEnd)
            buffer = buffer.slice(lineEnd + (buffer.startsWith('\r\n', lineEnd) ? 2 : 1))
            if (!line) {
              if (data.length) {
                for (const event of readFrame(data.join('\n'))) {
                  if (this.signal.aborted) break
                  if (event.type === 'error') return yield failure(event)
                  yield event
                }
                // The last delta (including a direct tool answer) has now been consumed.
                // A later frame in this same chunk can already contain an error.
                if (!this.signal.aborted && finishReason !== undefined && !tailTimer && policy.kind === 'turn') {
                  if (!(round && finishReason === 'tool_calls')) policy.onTailWait?.(finishReason)
                  tailTimer = setTimeout(destroyResponse, timing.llmAbortMs)
                }
                data = []
                dataLength = 0
                if (doneMarker || this.signal.aborted) break
              }
              eventName = ''
            } else if (native && line.startsWith('event:')) {
              eventName = line.slice(6).trim()
            } else if (line.startsWith('data:')) {
              addData(line)
            }
          }
          if (doneMarker || this.signal.aborted) break
          if (buffer.length > 1048576) throw new Error('SSE line exceeds limit')
        }
        buffer += decoder.decode()
        // EOF is not an event boundary for native streams. A partial terminal
        // frame must never authorize a tool call.
        if (!native && !doneMarker && !this.signal.aborted) {
          if (buffer.startsWith('data:')) addData(buffer)
          if (data.length) {
            for (const event of readFrame(data.join('\n'))) {
              if (this.signal.aborted) break
              if (event.type === 'error') return yield failure(event)
              yield event
            }
          }
        }
      } finally {
        clearTimeout(tailTimer)
        // The HTTP parser can finish before the readable emits 'end' and releases the socket.
        if (doneMarker && !this.signal.aborted && !response.destroyed && !response.readableEnded) {
          const drained = finished(response, {
            cleanup: true,
            signal: AbortSignal.any([this.signal, AbortSignal.timeout(150)]),
          })
          response.resume()
          await drained.catch(destroyResponse)
        }
        this.signal.removeEventListener('abort', destroyResponse)
        if (!response.destroyed && (!response.complete || !response.readableEnded)) destroyResponse()
      }
      if (this.signal.aborted) return
      if (!round) yield* flushQuote()
      if (finishReason !== undefined) yield { type: 'done', finishReason, ...(usage === undefined ? {} : { usage }) }
      else if (!this.signal.aborted)
        yield {
          type: 'error',
          status: null,
          code: 'llm_cut',
          message: native ? 'stream ended without native terminal event' : 'stream ended without finish_reason',
          retriable: true,
        }
    } catch (error) {
      if (!this.signal.aborted) {
        if (finishReason !== undefined && policy.kind === 'turn' && !(round && finishReason === 'tool_calls'))
          yield { type: 'done', finishReason, ...(usage === undefined ? {} : { usage }) }
        else {
          if (!responseReceived || finishReason !== undefined) onUnavailable?.(parseRetryAfterMs(undefined))
          yield { type: 'error', status: null, code: 'llm_cut', message: String(error), retriable: true }
        }
      }
    }
  }
}
