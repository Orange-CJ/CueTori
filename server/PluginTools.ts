import type { PluginTool } from '../contracts/plugin'
import { isRecord as record } from './types'

const identifier = (x: unknown): x is string =>
  typeof x === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,47}$/u.test(x) && !x.includes('__')
const description = (x: unknown): x is string =>
  typeof x === 'string' && x.trim() !== '' && x.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(x)

export function manifestTools(id: string, tools: unknown, allow: unknown): PluginTool[] {
  if (!Array.isArray(tools) || !tools.length || tools.length > 8) throw new Error('invalid plugin tools')
  const list = new Map<string, PluginTool>()
  for (const tool of tools) {
    if (!record(tool) || !identifier(tool.name) || id.length + 2 + tool.name.length > 64 ||
        list.has(tool.name) || !description(tool.description) || !record(tool.parameters) ||
        Object.keys(tool.parameters).length > 8) throw new Error('invalid plugin tool definition')
    const parameters: PluginTool['parameters'] = {}
    for (const [name, field] of Object.entries(tool.parameters)) {
      if (!identifier(name) || !record(field) || !description(field.description) ||
          (field.type !== 'string' && field.type !== 'number' && field.type !== 'boolean'))
        throw new Error('invalid plugin tool parameter')
      parameters[name] = { type: field.type, description: field.description }
    }
    list.set(tool.name, { name: tool.name, description: tool.description, parameters })
  }
  if (allow === undefined) return [...list.values()]
  if (!Array.isArray(allow) || !allow.length || new Set(allow).size !== allow.length || !allow.every(name => list.has(name)))
    throw new Error('invalid tool allowlist')
  return [...list.values()].filter(tool => allow.includes(tool.name))
}
