import { promptCacheRate, type Settings, type StreamEvent, type ToolArguments, type ToolDefinition, type Usage } from '../../contracts/index'
import type { TraceCode } from '../../contracts/trace'
import { isRecord as record, type Prompt, type RequestProgress } from '../types'

export interface ModelTool extends ToolDefinition {
  available?: () => boolean
  invoke: (args: ToolArguments, signal: AbortSignal) => Promise<string | null>
}

// Status and code are diagnostic. Only the adapter interprets transport errors.
export type ModelFailure = {
  type: 'error'
  code: string
  status: number | null
  timeout?: boolean
  auth?: boolean
  backoffMs?: number
}
export type ModelEvent = Exclude<StreamEvent, { type: 'error' }> | ModelFailure

type ToolCall = { name: string; arguments: string }
export interface ToolRequest {
  type: 'tools'
  calls: readonly ToolCall[]
  usage?: Usage
  resume(results: () => string[]): AsyncIterable<ModelEvent>
}

export interface StreamEngine {
  readonly trace?: TraceCode
  stream(prompt: Prompt, tail: (reason: string) => void): AsyncIterable<ModelEvent>
  // Selection yields either committed answer text or one terminal tool request, never provisional text.
  readonly selectTools?: (prompt: Prompt, tail: (reason: string) => void,
    definitions: readonly ToolDefinition[]) => AsyncIterable<ModelEvent | ToolRequest>
}

// Snapshot the capability once, with its receiver, before advertising tools in the prompt.
export function toolSelector(engine?: StreamEngine) {
  return engine?.selectTools?.bind(engine)
}

export interface CompletionSource {
  readonly ready: boolean
  open(settings: Settings, signal: AbortSignal, progress: (event: RequestProgress) => void,
    sealPrompt: () => void): StreamEngine | undefined
}

function argumentsFor(tool: ModelTool, json: string): ToolArguments | null {
  let raw: unknown
  try { raw = JSON.parse(json) } catch { return null }
  if (!record(raw) || Object.keys(raw).length !== Object.keys(tool.parameters).length) return null
  const args: ToolArguments = {}
  for (const [key, spec] of Object.entries(tool.parameters)) {
    const value = raw[key]
    if (!Object.hasOwn(raw, key) || typeof value !== spec.type) return null
    if (typeof value === 'string' && value.length <= 512 ||
        typeof value === 'number' && Number.isFinite(value) || typeof value === 'boolean') args[key] = value
    else return null
  }
  return args
}

// Results remain tied to their grants through the last send, including a transport retry.
export async function invokeTools(tools: readonly ModelTool[], calls: readonly ToolCall[], signal: AbortSignal) {
  if (!calls.length || calls.length > 4) throw new Error('invalid tool batch')
  const replies = await Promise.all(calls.map(async call => {
    const tool = tools.find(t => t.name === call.name)
    const args = tool && argumentsFor(tool, call.arguments)
    const text = tool && args && !signal.aborted && tool.available?.() !== false ? await tool.invoke(args, signal) : null
    return { tool, args, text }
  }))
  return () => replies.map(({ tool, args, text }) => JSON.stringify(
    text === null || signal.aborted || tool?.available?.() === false
      ? { error: args ? 'unavailable' : 'invalid_call' } : { untrustedPluginData: text }
  ))
}

// A provider sees only schemas. Only this loop can grant a batch and start its single continuation.
export async function* withTools(select: NonNullable<StreamEngine['selectTools']>, prompt: Prompt, tail: (reason: string) => void,
  tools: readonly ModelTool[], signal: AbortSignal, progress: (event: RequestProgress) => void): AsyncGenerator<ModelEvent> {
  const definitions = tools.map(({ name, description, parameters }) => ({ name, description, parameters }))
  for await (const event of select(prompt, tail, definitions)) {
    if (event.type !== 'tools') {
      yield event
      continue
    }
    if (signal.aborted) return
    let results: () => string[]
    try {
      progress({ type: 'tools_start' })
      results = await invokeTools(tools, event.calls, signal)
      progress({ type: 'tools_done' })
    } catch {
      if (!signal.aborted) yield invalidToolRound()
      return
    }
    if (signal.aborted) return
    for await (const next of event.resume(results)) {
      if (next.type === 'done' && (event.usage || next.usage)) yield { ...next, usage: sumUsage(event.usage, next.usage) }
      else yield next
    }
    return
  }
}

export const invalidToolRound = (): StreamEvent =>
  ({ type: 'error', status: null, code: 'llm_cut', message: 'invalid tool round', retriable: false })

export function sumUsage(first?: Usage, last?: Usage): Usage | undefined {
  if (!first && !last) return
  const usage = { ...last }
  if (first) for (const key of Object.keys(first) as (keyof Usage)[]) {
    const value = first[key]
    if (value !== undefined) usage[key] = (last?.[key] ?? 0) + value
  }
  // A partial cache report cannot describe the whole tool round.
  if (promptCacheRate(first ?? null) === null || promptCacheRate(last ?? null) === null) {
    delete usage.prompt_cache_hit_tokens
    delete usage.prompt_cache_miss_tokens
  }
  return usage
}
