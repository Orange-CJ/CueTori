import type { Message, ToolDefinition } from '../contracts/index'
import { isRecord as record } from './types'

export function toolSchema({ name, description, parameters }: ToolDefinition) {
  return {
    type: 'function',
    function: {
      name, description,
      parameters: {
        type: 'object', properties: parameters, required: Object.keys(parameters), additionalProperties: false,
      },
    },
  }
}

type Call = {
  id: string; type: 'function'; function: { name: string; arguments: string }
  extra_content?: { google: { thought_signature: string } }
}

function hasCalls(part: unknown) {
  return record(part) && part.tool_calls != null && (!Array.isArray(part.tool_calls) || part.tool_calls.length > 0)
}

// Chat text accepts flat envelopes. Calls must be on the same structured delta/message as the text.
// Reject shadowed calls too, before a draft can be released or the rest of a batch executed.
export function observeChatTools(frame: unknown, structured: boolean, round?: ToolRound) {
  if (!record(frame)) return
  if (frame.finish_reason === 'tool_calls' || hasCalls(frame) || hasCalls(frame.delta) || hasCalls(frame.message))
    return 'invalid'
  const choice = Array.isArray(frame.choices) && frame.choices[0]
  if (!record(choice)) return
  if (hasCalls(choice) || (choice.delta != null && hasCalls(choice.message))) return 'invalid'
  const delta = choice.delta ?? choice.message
  if (!hasCalls(delta) && choice.finish_reason !== 'tool_calls') return
  if (!structured || !round) return 'invalid'
  if (!record(delta) || delta.tool_calls == null) return // A separate tool_calls terminator.
  if (!Array.isArray(delta.tool_calls) || delta.tool_calls.length > callSlots.length) return 'invalid'
  return round.observe(delta.tool_calls)
}

const callSlots = [0, 1, 2, 3]
export type CompletionMessage = Message
  | { role: 'assistant'; content: string | null; tool_calls: Call[] }
  | { role: 'tool'; tool_call_id: string; content: string }

// Only structured choice deltas may request execution. A quoted example in prose has no authority.
export class ToolRound {
  private readonly calls = new Map<number, Call>()
  private content = ''
  private invalid = false
  constructor(readonly tools: readonly ToolDefinition[], private readonly requireGoogleSignature = false) {}

  // Native decoders supply complete calls only. Execution still uses the same allowlist and argument validation.
  addNativeCall(id: unknown, name: unknown, args: unknown) {
    if (this.calls.size >= callSlots.length || typeof id !== 'string' || id.length > 128 ||
        typeof name !== 'string' || name.length > 64 || typeof args !== 'string' || args.length > 4096)
      throw new Error('invalid native tool call')
    this.calls.set(this.calls.size, { id, type: 'function', function: { name, arguments: args } })
  }

  // Undefined means no accepted fragment. A placeholder is a real fragment but
  // returns false so repeated empty updates cannot renew the idle timeout.
  observe(parts: readonly unknown[]): boolean | undefined {
    if (this.invalid || !parts.length) return
    const previous = [...this.calls]
    const reserved = new Set(parts.map(part => record(part) ? part.index : undefined))
    const updated = new Set<number>()
    let advanced = false
    for (const [position, part] of parts.entries()) {
      if (!record(part)) { this.invalid = true; return }
      // A new ID may start a call in a later frame. Keep explicit slots reserved
      // even when their fragments appear later in this same array.
      let index = part.index
      if (index == null) {
        const single = previous.length === 1 && parts.length === 1
        if (single && (!part.id || !previous[0][1].id)) index = previous[0][0]
        else if (part.id) {
          index = previous.find(([, call]) => call.id === part.id)?.[0] ??
            callSlots.find(slot => !this.calls.has(slot) && !reserved.has(slot))
        } else if (!previous.length) index = position
      }
      const fn = part.function ?? {}
      if (typeof index !== 'number' || !callSlots.includes(index) || updated.has(index) ||
          (part.type != null && part.type !== 'function') || !record(fn) ||
          [part.id, fn.name, fn.arguments].some(value => value != null && typeof value !== 'string')) {
        this.invalid = true
        return
      }
      updated.add(index)
      const call: Call = this.calls.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
      // Round-trip only the opaque signature, never arbitrary upstream metadata or plugin input.
      if (this.requireGoogleSignature && record(part.extra_content) && record(part.extra_content.google)) {
        const signature = part.extra_content.google.thought_signature
        if (signature !== undefined) {
          if (typeof signature !== 'string' || !signature.trim() || signature.length > 65536 ||
              (call.extra_content && call.extra_content.google.thought_signature !== signature)) {
            this.invalid = true
            return
          }
          call.extra_content = { google: { thought_signature: signature } }
        }
      }
      if (part.id && call.id && call.id !== part.id) { this.invalid = true; return }
      if ((part.id && !call.id) || fn.name || fn.arguments) advanced = true
      if (typeof part.id === 'string' && part.id) call.id = part.id
      if (typeof fn.name === 'string') call.function.name += fn.name
      if (typeof fn.arguments === 'string') call.function.arguments += fn.arguments
      if (call.id.length > 128 || call.function.name.length > 64 || call.function.arguments.length > 4096) {
        this.invalid = true
        return
      }
      this.calls.set(index, call)
    }
    return advanced
  }

  text(delta: string): boolean {
    if (this.content.length + delta.length > 8192) return false
    this.content += delta
    return true
  }

  takeAnswer(): string | null {
    if (this.invalid || this.calls.size) return null
    const answer = this.content
    this.content = ''
    return answer
  }

  selection(messages: readonly Message[]) {
    const calls = [...this.calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call)
    if (this.invalid || !calls.length || (this.requireGoogleSignature && !calls[0].extra_content) ||
        new Set(calls.map(c => c.id)).size !== calls.length ||
        calls.some(c => !/^[A-Za-z0-9_.:-]+$/u.test(c.id) || !/^[A-Za-z0-9_-]+$/u.test(c.function.name))) {
      throw new Error('invalid tool call stream')
    }
    for (const { function: fn } of calls) {
      const tool = this.tools.find(t => t.name === fn.name)
      if (tool && !Object.keys(tool.parameters).length && !fn.arguments.trim()) fn.arguments = '{}'
    }
    return {
      calls: calls.map(call => call.function),
      messages: (results: readonly string[]): CompletionMessage[] => [
        ...messages, { role: 'assistant', content: this.content || null, tool_calls: calls },
        ...calls.map((call, index) => ({ role: 'tool' as const, tool_call_id: call.id, content: results[index] })),
      ],
    }
  }
}
