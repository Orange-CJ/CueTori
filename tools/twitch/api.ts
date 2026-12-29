import { pluginIdentifierPattern } from '../../contracts/chatIdentity'

// Only locally chosen error codes are safe to print. HTTP bodies and reconnect URLs are private.
export class Refused extends Error {}
export class SubscriptionBadRequest extends Refused {}
export class RateLimited extends Error {
  constructor(readonly waitMs: number) { super('Twitch rate limit') }
}

const subscriptionUrl = 'https://api.twitch.tv/helix/eventsub/subscriptions'
const type = 'channel.chat.message'
const version = '1'
const userId = (value: unknown): value is string => typeof value === 'string' && /^[1-9]\d{0,31}$/.test(value)
export const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

export function readSettings(env: NodeJS.ProcessEnv) {
  const { TWITCH_CLIENT_ID: client, TWITCH_ACCESS_TOKEN: token, TWITCH_BROADCASTER_ID: channel,
    TWITCH_READER_ID: reader, CUETORI_EVENT_TOKEN: local, CUETORI_PORT: port = '8787' } = env
  if (!client || !/^[A-Za-z0-9_-]+$/.test(client) || !token || !/^[!-~]+$/.test(token) ||
      !userId(channel) || !userId(reader) || !local || !/^[A-Za-z0-9_-]{32,128}$/.test(local) ||
      local === token || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)
    throw new Refused('invalid configuration')
  return { client, token, channel, reader, local, port: Number(port), source: 'twitch-' + channel }
}

export type Settings = ReturnType<typeof readSettings>

async function request(fetcher: typeof fetch, signal: AbortSignal, url: string, init: RequestInit, status: number) {
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), 6000)
  try {
    const response = await fetcher(url, { ...init, redirect: 'manual', signal: AbortSignal.any([signal, timeout.signal]) })
    if (response.status !== status) {
      // A broken error body must not replace a known refusal or rate limit.
      void response.body?.cancel().catch(() => console.error('Twitch response cleanup failed'))
      if (url === subscriptionUrl && response.status === 400) throw new SubscriptionBadRequest('Twitch HTTP 400')
      if (response.status === 429) {
        // Use the same clock for both timestamps. Date.parse alone also accepts malformed HTTP dates.
        const date = response.headers.get('Date')
        const serverMs = Date.parse(date ?? '')
        const valid = Number.isFinite(serverMs) && new Date(serverMs).toUTCString() === date
        const reset = Number(response.headers.get('Ratelimit-Reset')) * 1000 - (valid ? serverMs : Date.now())
        throw new RateLimited(reset > 0 && reset <= 2_147_483_647 ? reset : 30_000)
      }
      if (response.status >= 500 || response.status === 408) throw Error('upstream unavailable')
      throw new Refused('Twitch HTTP ' + response.status)
    }
    return await response.json() as unknown
  } finally {
    clearTimeout(timer)
  }
}

export async function validate(config: Settings, fetcher: typeof fetch, signal: AbortSignal) {
  const start = performance.now()
  const data = await request(fetcher, signal, 'https://id.twitch.tv/oauth2/validate',
    { headers: { Authorization: 'OAuth ' + config.token } }, 200)
  if (!record(data) || data.client_id !== config.client || data.user_id !== config.reader ||
      !Array.isArray(data.scopes) || !data.scopes.includes('user:read:chat') ||
      typeof data.expires_in !== 'number' || !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0)
    throw new Refused('invalid Twitch authorization')
  return start + data.expires_in * 1000
}

function bound(sub: unknown, config: Settings, session: string): sub is Record<string, unknown> & { id: string } {
  return record(sub) && typeof sub.id === 'string' && !!sub.id && sub.type === type && sub.version === version &&
    record(sub.condition) && sub.condition.broadcaster_user_id === config.channel && sub.condition.user_id === config.reader &&
    record(sub.transport) && sub.transport.method === 'websocket' && sub.transport.session_id === session
}

export async function subscribe(config: Settings, session: string, fetcher: typeof fetch, signal: AbortSignal) {
  const body = { type, version, condition: { broadcaster_user_id: config.channel, user_id: config.reader },
    transport: { method: 'websocket', session_id: session } }
  const result = await request(fetcher, signal, subscriptionUrl, {
    method: 'POST', body: JSON.stringify(body),
    headers: { Authorization: 'Bearer ' + config.token, 'Client-Id': config.client, 'Content-Type': 'application/json' },
  }, 202)
  const sub = record(result) && Array.isArray(result.data) && result.data.length === 1 && result.data[0]
  if (!bound(sub, config, session) || sub.status !== 'enabled') throw new Refused('invalid Twitch subscription')
  return sub.id
}

export function subscription(metadata: Record<string, unknown>, sub: unknown, config: Settings, session: string) {
  if (metadata.subscription_type !== type || metadata.subscription_version !== version || !bound(sub, config, session)) return
  return sub
}

export type Chat = {
  notice: string
  received: number
  ts: number
  payload: { messageId: string; viewerId: string; nickname: string; text: string }
}

function notificationTime(value: unknown): number {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN
  // Date.parse rolls impossible dates into the next month. Check the calendar day before applying the offset.
  if (new Date(value.slice(0, 10)).getUTCDate() !== Number(value.slice(8, 10))) return NaN
  return Date.parse(value)
}

export function readChat(metadata: Record<string, unknown>, event: unknown, config: Settings): Chat | undefined {
  const { message_id: notice, message_timestamp: timestamp } = metadata
  if (!record(event) || event.broadcaster_user_id !== config.channel || event.message_type !== 'text' ||
      event.source_broadcaster_user_id != null || event.source_message_id != null || event.cheer != null ||
      event.channel_points_custom_reward_id != null || event.channel_points_animation_id != null ||
      typeof notice !== 'string' || !pluginIdentifierPattern.test(notice)) return
  const ts = notificationTime(timestamp)
  const { chatter_user_id: viewerId, chatter_user_name: nickname, message_id: messageId, message } = event
  if (!(ts > 0) || !userId(viewerId) || viewerId === config.reader ||
      typeof messageId !== 'string' || !pluginIdentifierPattern.test(messageId) ||
      typeof nickname !== 'string' || !nickname.trim() || nickname.length > 128 ||
      !record(message) || typeof message.text !== 'string' || !message.text.trim() || message.text.length > 1024) return
  if (message.fragments != null && (!Array.isArray(message.fragments) ||
      message.fragments.some(f => !record(f) || f.type === 'cheermote' || f.cheermote != null))) return
  return { notice, received: performance.now(), ts, payload: { messageId, viewerId, nickname, text: message.text } }
}
