import type { WorldEvent } from '../../contracts/index'

export type ChatRules = { mentions: readonly string[]; keywords: readonly string[] }
export type EventKind = 'chat' | 'gift' | 'free_gift' | 'guard' | 'sc'

export const clean = (value: string, max: number): string =>
  Array.from(
    value
      .normalize('NFKC')
      .replace(/[\p{Cc}\p{Cf}]/gu, '')
      .replace(/\s+/gu, ' ')
      .trim()
  )
    .slice(0, max)
    .join('')

export function rewriteChat(
  input: WorldEvent, text: string, config: ChatRules,
): WorldEvent | null {
  if (input.tags[0] !== 'chat') return null
  const content = classifyText('chat', text, config)
  return content && { ...input, ...content }
}

function classifyText(
  kind: EventKind, text: string, config: ChatRules,
): Pick<WorldEvent, 'text' | 'tags'> | null {
  const body = clean(text, 256)
  if (!body || (kind === 'chat' && !/[\p{L}\p{N}]/u.test(body))) return null
  const tags: WorldEvent['tags'][number][] = [kind]
  if (kind === 'free_gift') return { text: body, tags }
  if (config.mentions.some(word => body.includes(`@${word}`))) tags.push('mention')
  if (config.keywords.some(word => body.includes(word))) tags.push('keyword')
  return { text: body, tags }
}

export function makeWorld(
  kind: EventKind, text: string, nickname: string, viewer: string | null,
  id: string | ((body: string) => string), ts: number, source: string,
  config: ChatRules, details?: Pick<WorldEvent, 'gift' | 'membership' | 'paidMessage'>,
): WorldEvent | null {
  const content = classifyText(kind, text, config)
  if (!content) return null
  const { text: body, tags } = content
  const name = clean(nickname, 32)
  return {
    ...details,
    source,
    id: typeof id === 'string' ? id : id(body),
    ts,
    uid: viewer,
    nickname: name,
    text: body,
    tags,
    intensity: kind === 'sc' ? 1 : kind === 'guard' ? 0.9 : kind === 'gift' ? 0.6 : 0.2,
  }
}
