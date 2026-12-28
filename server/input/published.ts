import { pluginIdentifierPattern, publishedEventId } from '../../contracts/chatIdentity'
import type { WorldEvent } from '../../contracts/index'
import type { PluginChat } from '../../contracts/plugin'
import { makeWorld, type ChatRules } from './chat'

export function decodePluginChat(raw: Record<string, unknown>): PluginChat | null {
  const { messageId, viewerId, nickname, text } = raw
  if (typeof messageId === 'string' && pluginIdentifierPattern.test(messageId) &&
      typeof viewerId === 'string' && pluginIdentifierPattern.test(viewerId) &&
      typeof nickname === 'string' && nickname.length <= 128 && typeof text === 'string' && text.length <= 1024)
    return { messageId, viewerId, nickname, text }
  return null
}

export function normalizePluginChat(
  chat: PluginChat, pluginId: string, ts: number, config: ChatRules,
  namespace: 'plugin' | 'external' = 'plugin',
): WorldEvent | null {
  const source = `${namespace}:${pluginId}`
  const event = makeWorld('chat', chat.text, chat.nickname, `${source}:${chat.viewerId}`,
    publishedEventId(source, chat.messageId), ts, source, config)
  return event !== null && event.nickname !== '' ? event : null
}
