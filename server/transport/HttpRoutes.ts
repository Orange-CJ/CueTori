import { isUtf8 } from 'node:buffer'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { posix } from 'node:path'
import { emotionTags, MAX_DEMO_BODY_BYTES, MAX_DEMO_SAMPLES } from '../../contracts/index'
import type { DemoHandler, DemoRequest, OperatorDiagnostics, StageSync, VtsStatus } from '../../contracts/index'
import type { ExternalRejection, ExternalSourceStatus, HttpDiagnostics } from '../../contracts/externalSources'
import { pluginActions, pluginIdentifierPattern, pluginIdPattern } from '../../contracts/plugin'
import { isRecapCommand } from '../../contracts/recap'
import { traceFilters, traceIdPattern } from '../../contracts/trace'
import type { ExternalEvents } from '../ExternalEvents'
import { Live2DComponents } from '../live2dComponents'
import type { Metrics } from '../Metrics'
import type { PluginHost } from '../PluginHost'
import { serveStatic } from '../static'
import { isRecord, notifyCount } from '../types'

const WS_SESSION_PROTOCOL_PREFIX = 'vtuber-session.'
const SERVICE = 'local-live2d-vtuber'
const productionCsp = (port: number) =>
  `default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws://127.0.0.1:${port} ws://localhost:${port}; frame-ancestors 'none'; object-src 'none'; base-uri 'self'`
const equal = (a: string, b: string): boolean =>
  Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b))

export interface HttpOptions {
  getVtsStatus?: (() => VtsStatus) | null
  metrics: Metrics
  demo?: DemoHandler | null
  onStageReady?: () => Promise<void> | void
  getDiagnostics?: (() => Omit<OperatorDiagnostics, 'modelUrl' | 'obsConnections' | 'timing'>) | null
  pluginHost?: Pick<PluginHost, 'status' | 'control' | 'adminCall'> | null
  externalEvents?: ExternalEvents | null
  desktopToken?: string
  dev?: boolean
}

interface HttpHost {
  stageSnapshot(): StageSync
  obsConnections(): number
  isShuttingDown(): boolean
  recordShutdownWriteError(error: unknown): void
  hostOps: Set<Promise<unknown>>
}

export class HttpRoutes {
  port = 0
  tokensReady = true
  private readonly session = randomBytes(32).toString('hex')
  private readonly live2d = new Live2DComponents()
  private readonly externalSources = new Map<string, ExternalSourceStatus>()
  private stageReadySeq = 0
  private stageReadyAt = 0
  stageReadyWrites: Promise<void> = Promise.resolve()

  constructor(
    private readonly options: Required<HttpOptions>,
    private bootstrap: string,
    private readonly server: HttpHost,
  ) {
    for (const source of options.externalEvents?.sources ?? [])
      this.externalSources.set(source, { source, lastAcceptedAt: null, lastRejected: null })
  }

  authorized(req: IncomingMessage, allowWsProtocol = false): boolean {
    const { authorization, 'x-vtuber-session': session, 'sec-websocket-protocol': protocols } = req.headers
    if (authorization?.slice(0, 7).toLowerCase() === 'bearer ' && equal(authorization.slice(7).trim(), this.session))
      return true
    if (typeof session === 'string' && equal(session.trim(), this.session)) return true
    return allowWsProtocol && typeof protocols === 'string' && protocols.split(',').some(value => {
      const protocol = value.trim()
      return protocol.startsWith(WS_SESSION_PROTOCOL_PREFIX) &&
        equal(protocol.slice(WS_SESSION_PROTOCOL_PREFIX.length), this.session)
    })
  }

  trusted(req: IncomingMessage): boolean {
    const host = req.headers.host ?? ''
    if (![`127.0.0.1:${this.port}`, `localhost:${this.port}`].includes(host)) return false
    const origin = req.headers.origin
    return (
      origin === undefined ||
      [
        `http://127.0.0.1:${this.port}`,
        `http://localhost:${this.port}`,
        ...(this.options.dev ? ['http://127.0.0.1:5173', 'http://localhost:5173'] : []),
      ].includes(origin)
    )
  }

  private async readBody(req: IncomingMessage, maxBytes: number): Promise<string | null> {
    return (await this.readBytes(req, maxBytes))?.toString('utf8') ?? null
  }

  private async readBytes(req: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
      total += buf.length
      if (total > maxBytes) {
        req.pause()
        return null
      }
      chunks.push(buf)
    }
    return Buffer.concat(chunks, total)
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'no-store')
    if (!this.options.dev) res.setHeader('Content-Security-Policy', productionCsp(this.port))
    if (!this.trusted(req)) {
      res.writeHead(403)
      res.end()
      return
    }
    const url = URL.parse(req.url!, `http://127.0.0.1:${this.port}`)
    if (!url) {
      res.writeHead(400)
      res.end()
      return
    }
    if (!this.tokensReady) {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ service: SERVICE, ok: false, status: 'starting', faults: [] }))
      return
    }
    let pathname: string
    try {
      pathname = decodeURIComponent(url.pathname)
    } catch {
      res.writeHead(400)
      res.end()
      return
    }
    if (pathname.includes('\0') || pathname.includes('\\')) {
      res.writeHead(400)
      res.end()
      return
    }

    if (url.pathname === '/v1/events') return this.submitEvent(req, res, 1)
    if (url.pathname === '/v2/events') return this.submitEvent(req, res, 2)
    if (url.pathname.startsWith('/live2d/')) {
      await this.live2d.route(req, res, url.pathname, this.authorized(req), limit => this.readBytes(req, limit))
      return
    }
    const admin = url.pathname === '/plugins/admin'
    if (url.pathname === '/plugins' || admin) return this.plugins(req, res, admin)
    if (url.pathname === '/demo' && req.method === 'POST') return this.demo(req, res)
    if (url.pathname === '/health' && req.method === 'GET') return this.health(res, url)
    if (url.pathname === '/session' && req.method === 'POST') return this.exchangeSession(req, res)
    if (url.pathname === '/metrics' && url.searchParams.has('recap')) return this.recap(req, res, url)
    if (url.pathname === '/metrics' && req.method === 'GET') return this.metrics(req, res, url)
    if (url.pathname === '/stage-config' && req.method === 'GET') {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(this.server.stageSnapshot()))
      return
    }
    // Intentionally unauthenticated (Host/Origin protected): pure ?mode=obs browser sources hold no operator session.
    if (url.pathname === '/stage-ready' && req.method === 'POST') return this.stageReady(req, res)
    if (url.pathname === '/stage-ready' && req.method === 'GET') {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ seq: this.stageReadySeq, at: this.stageReadyAt }))
      return
    }
    const staticPath = posix.normalize(pathname)
    if (
      req.method !== 'GET' ||
      /^\/external(?:\/|$)/i.test(staticPath) ||
      (process.platform === 'win32' && /^\/external[. ]+(?:\/|$)/i.test(staticPath))
    ) {
      res.writeHead(404)
      res.end()
      return
    }
    await serveStatic(req, res, pathname, this.options.dev)
  }

  private async submitEvent(req: IncomingMessage, res: ServerResponse, version: 1 | 2): Promise<void> {
    const ingress = this.options.externalEvents
    if (!ingress?.enabled(version)) { res.writeHead(404).end(); return }
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return }
    const source = ingress.authenticate(req.headers.authorization, version)
    if (source === null) { res.writeHead(403).end(); return }
    // Only authenticated HTTP outcomes belong to a source. Downstream filtering never revises them.
    const reply = (status: 202 | ExternalRejection) => {
      const row = this.externalSources.get(source)!
      if (status === 202) row.lastAcceptedAt = Date.now()
      else row.lastRejected = { status, at: Date.now() }
      if (status === 413) res.writeHead(status, { Connection: 'close' }).end(() => req.socket.destroy())
      else res.writeHead(status).end()
      if (status === 202 || status === 429)
        notifyCount(this.options.metrics, `external.${source}.${status === 202 ? 'accepted' : 'limited'}`)
    }
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return reply(415)
    const body = await this.readBytes(req, 64 * 1024)
    if (body === null) return reply(413)
    if (this.server.isShuttingDown()) return reply(503)
    if (version === 2 && !isUtf8(body)) return reply(400)
    const result = ingress.submit(source, body.toString('utf8'))
    // A status check is neither a new acceptance nor a rejection.
    if (result === 'pending' || result === 'saved') res.writeHead(result === 'saved' ? 200 : 202).end()
    else reply(result)
  }

  private async plugins(req: IncomingMessage, res: ServerResponse, admin: boolean): Promise<void> {
    if (!this.authorized(req)) {
      res.writeHead(403).end()
      return
    }
    const host = this.options.pluginHost
    if (req.method === 'POST') {
      const body = await this.readBody(req, admin ? 32768 : 512)
      if (body === null) {
        res.writeHead(413, { Connection: 'close' }).end(() => req.socket.destroy())
        return
      }
      let raw: unknown
      try {
        raw = JSON.parse(body)
      } catch {
        res.writeHead(400).end()
        return
      }
      if (!isRecord(raw) || typeof raw.id !== 'string' || !pluginIdPattern.test(raw.id)) {
        res.writeHead(400).end()
        return
      }
      if (admin) {
        if (Object.keys(raw).some(key => !['id', 'action', 'payload'].includes(key)) ||
            typeof raw.action !== 'string' || !pluginIdentifierPattern.test(raw.action)) {
          res.writeHead(400).end()
          return
        }
        if (this.server.isShuttingDown() || !host) {
          res.writeHead(this.server.isShuttingDown() ? 503 : 404).end()
          return
        }
        if (res.destroyed) return
        const controller = new AbortController()
        const disconnect = () => controller.abort()
        res.once('close', disconnect)
        const operation = host.adminCall(raw.id, raw.action, raw.payload, controller.signal)
        this.server.hostOps.add(operation)
        try {
          const result = await operation
          if (controller.signal.aborted) return
          if (result.status === 'ok') {
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result.reply))
          } else {
            const codes = { closed: 503, unknown: 404, forbidden: 403, not_ready: 409, busy: 429, timeout: 504 }
            res.writeHead(codes[result.status]).end()
          }
        } finally {
          this.server.hostOps.delete(operation)
          res.off('close', disconnect)
        }
        return
      }
      const action = pluginActions.find(value => value === raw.action)
      if (Object.keys(raw).length !== 2 || !action) {
        res.writeHead(400).end()
        return
      }
      const result = this.server.isShuttingDown() ? 'closed' : host ? await host.control(raw.id, action) : 'unknown'
      if (result !== 'ok') {
        res.writeHead(result === 'unknown' ? 404 : result === 'forbidden' ? 403 : result === 'closed' ? 503 : 409).end()
        return
      }
    } else if (admin || req.method !== 'GET') {
      res.writeHead(405, { Allow: admin ? 'POST' : 'GET, POST' }).end()
      return
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(host?.status() ?? { config: null, errors: [], plugins: [], busy: null }))
  }

  private async demo(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { demo } = this.options
    if (demo === null) {
      res.writeHead(404)
      res.end()
      return
    }
    if (!this.authorized(req)) {
      res.writeHead(403)
      res.end()
      return
    }
    const body = await this.readBody(req, MAX_DEMO_BODY_BYTES)
    if (body === null) {
      res.writeHead(413, { Connection: 'close' })
      res.end(() => req.socket.destroy())
      return
    }
    let raw: unknown
    try {
      raw = JSON.parse(body)
    } catch {
      res.writeHead(400)
      res.end()
      return
    }
    if (!isRecord(raw) || typeof raw.type !== 'string' || !['speak', 'stop_demo', 'interrupt', 'status', 'observe'].includes(raw.type) ||
        (raw.type === 'stop_demo' && (typeof raw.id !== 'string' || !raw.id.trim() || raw.id.length > 80))) {
      res.writeHead(400)
      res.end()
      return
    }
    if (
      raw.type === 'speak' &&
      (typeof raw.text !== 'string' ||
        !raw.text.trim() ||
        Array.from(raw.text).length > 256 ||
        typeof raw.emotion !== 'string' || !(emotionTags as readonly string[]).includes(raw.emotion))
    ) {
      res.writeHead(400)
      res.end()
      return
    }
    if (
      raw.type === 'observe' &&
      (typeof raw.connected !== 'boolean' ||
        !Array.isArray(raw.samples) ||
        raw.samples.length > MAX_DEMO_SAMPLES ||
        raw.samples.some(
          (sample: unknown) =>
            !isRecord(sample) ||
            ['at', 'frame', 'rms', 'mouthOpen', 'mouthForm', 'canvasWidth', 'canvasHeight'].some(
              key => !Number.isFinite(sample[key])
            ) ||
            typeof sample.speech !== 'boolean' ||
            typeof sample.model !== 'string' ||
            sample.model.length > 512
        ))
    ) {
      res.writeHead(400)
      res.end()
      return
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(await demo(raw as DemoRequest)))
  }

  private health(res: ServerResponse, url: URL): void {
    const nonce = url.searchParams.get('nonce')
    if (nonce !== null && !/^[0-9a-f]{16,128}$/i.test(nonce)) {
      res.writeHead(400)
      res.end()
      return
    }
    const proofs: { desktop?: string; operator?: string } = {}
    if (nonce !== null) {
      const { desktopToken } = this.options
      const proofInput = `v1:127.0.0.1:${this.port}:${nonce}`
      if (desktopToken) proofs.desktop = createHmac('sha256', desktopToken).update(proofInput).digest('hex')
      if (this.bootstrap) proofs.operator = createHmac('sha256', this.bootstrap).update(proofInput).digest('hex')
    }
    const proof = proofs.desktop ?? proofs.operator
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({
      service: SERVICE,
      ...this.options.metrics.health(),
      ...(this.options.getVtsStatus && { vts: this.options.getVtsStatus() }),
      ...(proof === undefined ? {} : { proof, proofs }),
    }))
  }

  private async exchangeSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readBody(req, 256)
    if (body === null) {
      res.writeHead(413, { Connection: 'close' })
      res.end(() => req.socket.destroy())
      return
    }
    const matchedBootstrap = Boolean(this.bootstrap) && equal(body, this.bootstrap)
    const { desktopToken } = this.options
    const matchedDesktop = Boolean(desktopToken) && equal(body, desktopToken)
    if (!matchedBootstrap && !matchedDesktop) {
      res.writeHead(403)
      res.end()
      return
    }
    if (matchedBootstrap) this.bootstrap = ''
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ sessionToken: this.session }))
  }

  private async recap(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!this.authorized(req)) { res.writeHead(403).end(); return }
    if (url.searchParams.size !== 1 || url.searchParams.get('recap') !== '1') { res.writeHead(400).end(); return }
    const { recap } = this.options.metrics
    if (req.method === 'POST') {
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        res.writeHead(415).end()
        return
      }
      const body = await this.readBody(req, 512)
      if (body === null) {
        res.writeHead(413, { Connection: 'close' }).end(() => req.socket.destroy())
        return
      }
      let command: unknown
      try { command = JSON.parse(body) } catch { res.writeHead(400).end(); return }
      if (!isRecapCommand(command)) { res.writeHead(400).end(); return }
      if (this.server.isShuttingDown()) { res.writeHead(503).end(); return }
      if (res.destroyed) return
      const operation = recap.command(command)
      this.server.hostOps.add(operation)
      try {
        if (!await operation) { res.writeHead(409).end(); return }
      } finally { this.server.hostOps.delete(operation) }
    } else if (req.method !== 'GET') {
      res.writeHead(405, { Allow: 'GET, POST' }).end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(recap.page()))
  }

  private metrics(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (!this.authorized(req)) {
      res.writeHead(403)
      res.end()
      return
    }
    res.setHeader('Content-Type', 'application/json')
    const id = url.searchParams.get('trace')
    const filter = url.searchParams.get('traces')
    if (id !== null || filter !== null) {
      const { traces } = this.options.metrics
      const view = traceFilters.find(name => name === filter)
      if (id !== null && filter === null && traceIdPattern.test(id))
        res.end(JSON.stringify({ trace: traces.read(id) }))
      else if (id === null && view) res.end(JSON.stringify({ traces: traces.list(view) }))
      else { res.writeHead(400); res.end() }
    } else if (url.searchParams.get('diagnostics') === '1' && this.options.getDiagnostics) {
      const diagnostics: HttpDiagnostics = {
        ...this.options.getDiagnostics(),
        externalSources: [...this.externalSources.values()],
        modelUrl: this.server.stageSnapshot().modelUrl ?? '',
        obsConnections: this.server.obsConnections(),
        timing: this.options.metrics.timings(),
      }
      res.end(JSON.stringify(diagnostics))
    } else res.end(JSON.stringify(this.options.metrics.snapshot()))
  }

  private async stageReady(req: IncomingMessage, res: ServerResponse): Promise<void> {
    req.resume()
    if (this.server.isShuttingDown()) {
      res.writeHead(503)
      res.end()
      return
    }
    const write = this.stageReadyWrites.then(async () => {
      await this.options.onStageReady()
      this.stageReadySeq++
      this.stageReadyAt = Date.now()
    })
    this.stageReadyWrites = write.catch(error => {
      if (this.server.isShuttingDown()) this.server.recordShutdownWriteError(error)
      else console.error('stage-ready.write', String(error))
    })
    res.writeHead(await write.then(() => 204, () => 500))
    res.end()
  }
}
