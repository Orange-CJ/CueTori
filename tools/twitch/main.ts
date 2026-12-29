import { existsSync, realpathSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import {
  RateLimited, readChat, readSettings, record, Refused, subscribe, subscription, SubscriptionBadRequest, validate,
  type Chat, type Settings,
} from './api'
import { capacity, Delivery } from './delivery'

export { readSettings }

const endpoint = 'wss://eventsub.wss.twitch.tv/ws'
const renewMs = 55 * 60_000
const network = {
  fetch: globalThis.fetch,
  open: (url: string) => new WebSocket(url, {
    handshakeTimeout: 10_000, maxPayload: 128 * 1024, perMessageDeflate: false, followRedirects: false,
  }),
}

function migrationUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !URL.canParse(value)) return false
  const url = new URL(value)
  return url.protocol === 'wss:' && url.host === 'eventsub.wss.twitch.tv' && !url.username && !url.password && !url.hash
}

type Report = (code: string) => void

// A cold connection owns one subscription. Only a server-directed handoff may overlap sockets.
function listen(config: Settings, io: typeof network, report: Report, recent: Set<string>,
  expires: number, parent: AbortSignal, onSubscribed: () => void) {
  return new Promise<void>((resolve, reject) => {
    const life = new AbortController()
    const { signal } = life
    const delivery = new Delivery(config, recent, report, () => performance.now() < expires)
    const early: { id: string; chat: Chat }[] = []
    let active: WebSocket | undefined
    let opening: WebSocket | undefined
    let session = ''
    let subscribed = ''
    let pendingMove: string | undefined
    let heartbeat: NodeJS.Timeout | undefined
    let welcome: NodeJS.Timeout | undefined
    let renewal: NodeJS.Timeout | undefined
    let expiry: NodeJS.Timeout | undefined

    function finish(error?: unknown) {
      if (signal.aborted) return
      life.abort()
      parent.removeEventListener('abort', stop)
      clearTimeout(renewal)
      clearTimeout(expiry)
      clearTimeout(welcome)
      clearTimeout(heartbeat)
      opening?.terminate()
      active?.terminate()
      delivery.close()
      if (error) reject(error)
      else resolve()
    }
    const stop = () => finish()
    const lost = () => finish(Error('connection lost'))
    const expired = () => finish(new Refused('Twitch authorization expired'))

    function armAuthorization(until: number) {
      if (signal.aborted) return
      expires = until
      const left = until - performance.now()
      clearTimeout(expiry)
      if (left <= 0) return expired()
      if (left <= renewMs + 6000) expiry = setTimeout(expired, left)
      if (left > renewMs)
        renewal = setTimeout(() => void validate(config, io.fetch, signal).then(armAuthorization, finish), renewMs)
    }

    function confirmed(id: string) {
      if (signal.aborted) return
      subscribed = id
      for (const entry of early) if (id === entry.id) delivery.accept(entry.chat)
      early.length = 0
      onSubscribed()
      if (pendingMove && !signal.aborted) {
        connect(pendingMove)
        pendingMove = undefined
      }
    }

    function disconnected(socket: WebSocket) {
      if (signal.aborted) return
      if (socket === opening && active) {
        // The original subscription still owns delivery until a replacement welcomes us.
        opening = undefined
        clearTimeout(welcome)
        socket.terminate()
        return report('migration_failed')
      }
      if (socket === active || socket === opening) lost()
    }

    function receive(socket: WebSocket, raw: unknown) {
      if (signal.aborted || (socket !== active && socket !== opening)) return
      if (performance.now() >= expires) return expired()
      if (!record(raw) || !record(raw.metadata) || !record(raw.payload)) return report('invalid')
      const { metadata, payload } = raw
      const kind = metadata.message_type
      const info = payload.session
      if (socket === opening) {
        if (kind !== 'session_welcome' || !record(info) || info.status !== 'connected' ||
            typeof info.id !== 'string' || !info.id) return disconnected(socket)
        const seconds = info.keepalive_timeout_seconds
        if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 10 || seconds > 600) return disconnected(socket)
        clearTimeout(welcome)
        clearTimeout(heartbeat)
        const old = active
        active = socket
        opening = undefined
        session = info.id
        // Allow one second of transport jitter. WebSocket ping/pong never extends this deadline.
        heartbeat = setTimeout(lost, seconds * 1000 + 1000)
        if (old) {
          old.terminate()
          report('migrated')
        } else {
          void subscribe(config, session, io.fetch, signal).then(confirmed, finish)
        }
        return
      }
      if (kind === 'session_keepalive') return heartbeat?.refresh()
      if (kind === 'session_reconnect') {
        if (opening || pendingMove || !record(info) || info.id !== session || info.status !== 'reconnecting' ||
            !migrationUrl(info.reconnect_url)) return report('invalid')
        // The pending Helix request is bound to the original session. It has a six-second deadline.
        if (subscribed) connect(info.reconnect_url)
        else pendingMove = info.reconnect_url
        return
      }
      const sub = subscription(metadata, payload.subscription, config, session)
      if (!sub || (subscribed && sub.id !== subscribed)) return report('ignored')
      if (kind === 'revocation') {
        const reason = sub.status === 'authorization_revoked' || sub.status === 'user_removed' ||
          sub.status === 'version_removed' || sub.status === 'chat_user_banned' ? sub.status : 'other'
        return finish(new Refused('Twitch revocation ' + reason))
      }
      if (kind !== 'notification' || sub.status !== 'enabled') return report('ignored')
      heartbeat?.refresh()
      const chat = readChat(metadata, payload.event, config)
      if (!chat) return report('ignored')
      // The first notification can beat the Helix response. Do not post until its subscription is confirmed.
      if (subscribed) delivery.accept(chat)
      else if (early.length < capacity) early.push({ id: sub.id, chat })
      else report('overflow')
    }

    function connect(url: string) {
      let socket: WebSocket
      try { socket = io.open(url) } catch { return active ? report('migration_failed') : lost() }
      opening = socket
      // Give a valid migration its full welcome budget even at the end of a keepalive interval.
      heartbeat?.refresh()
      welcome = setTimeout(() => disconnected(socket), 10_000)
      socket.on('message', (data, binary) => {
        if (binary) return report('invalid')
        let frame: unknown
        try { frame = JSON.parse(data.toString()) } catch { return report('invalid') }
        receive(socket, frame)
      })
      socket.on('error', () => disconnected(socket))
      socket.once('close', () => disconnected(socket))
    }

    parent.addEventListener('abort', stop, { once: true })
    armAuthorization(expires)
    if (!signal.aborted) connect(endpoint)
  })
}

export async function runChat(config: Settings, signal: AbortSignal, report: Report, io = network) {
  const recent = new Set<string>()
  let backoff = 1000
  let retriedSubscription = false
  function onSubscribed() {
    retriedSubscription = false
    report('subscribed')
  }
  while (!signal.aborted) {
    const started = performance.now()
    try {
      const expires = await validate(config, io.fetch, signal)
      if (signal.aborted) return
      await listen(config, io, report, recent, expires, signal, onSubscribed)
    } catch (error) {
      if (signal.aborted) return
      // A disconnected session can return 400 before the socket closes. Allow one fresh session until confirmed.
      if (error instanceof SubscriptionBadRequest && !retriedSubscription) retriedSubscription = true
      else if (error instanceof Refused) throw error
      if (performance.now() - started >= 60_000) backoff = 1000
      report('gap')
      const wait = error instanceof RateLimited ? Math.max(error.waitMs, backoff) : backoff
      if (error instanceof RateLimited) report('upstream_429')
      try { await delay(wait, undefined, { signal }) } catch (cause) {
        if (!signal.aborted) throw cause
      }
      backoff = Math.min(30_000, backoff * 2)
    }
  }
}

async function main() {
  const config = readSettings(process.env)
  const stop = new AbortController()
  const close = () => stop.abort()
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
  const counts: Record<string, number> = {}
  let lastAccepted: string | undefined
  const summary = () => console.error(JSON.stringify({ counts, lastAccepted }))
  const stats = setInterval(summary, 30_000)
  try {
    await runChat(config, stop.signal, code => {
      counts[code] = (counts[code] ?? 0) + 1
      if (code === 'accepted') lastAccepted = new Date().toISOString()
      if (code === 'subscribed' || code === 'migrated' || code === 'gap') console.error(new Date().toISOString(), code)
    })
  } finally {
    clearInterval(stats)
    process.off('SIGINT', close)
    process.off('SIGTERM', close)
    summary()
  }
}

const entry = process.argv[1]
if (entry && existsSync(entry) && realpathSync.native(entry) === realpathSync.native(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    console.error(error instanceof Refused ? error.message : 'Twitch adapter stopped')
    process.exitCode = 1
  })
}
