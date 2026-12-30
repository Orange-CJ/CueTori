import type { MemoryViewerProfile } from './wire'

// Persisted viewer keys and message keys. No connection, plugin or room config dependency.
export const blivechatSource = 'blivechat-open'
export const blivechatViewerPrefix = `${blivechatSource}:`
export const numericViewerIdPattern = /^[1-9]\d{0,127}$/u
export const openIdPattern = /^[A-Za-z0-9_.-]{1,128}$/u


const pluginId = '[a-z0-9][a-z0-9_-]{0,47}'
const identifier = '[A-Za-z0-9_.-]{1,96}'
export const pluginIdPattern = new RegExp(`^${pluginId}$`, 'u')
export const pluginIdentifierPattern = new RegExp(`^${identifier}$`, 'u')
export const pluginViewerIdPattern = new RegExp(`^plugin:${pluginId}:${identifier}$`, 'u')
export const externalViewerIdPattern = new RegExp(`^external:${pluginId}:${identifier}$`, 'u')

export function viewerSource(uid: string): MemoryViewerProfile['source'] | null {
  if (numericViewerIdPattern.test(uid)) return 'bili'
  if (uid.startsWith(blivechatViewerPrefix) && openIdPattern.test(uid.slice(blivechatViewerPrefix.length))) return 'blivechat'
  if (pluginViewerIdPattern.test(uid)) return 'plugin'
  if (externalViewerIdPattern.test(uid)) return 'external'
  return null
}

export const isRecognizedViewer = (uid: string) => viewerSource(uid) !== null

// V1 assigns one channel per source. Preserve the existing empty room slot.
export const publishedEventId = (source: string, id: string) => source + '::' + id

const legacyPublishedId = new RegExp('^((?:plugin|external):' + pluginId + '):[1-9][0-9]{0,14}:(' + identifier + ')$', 'u')
export function restoreEventId(id: string): string {
  const match = legacyPublishedId.exec(id)
  return match ? publishedEventId(match[1], match[2]) : id
}
