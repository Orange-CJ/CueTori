import { createServer, type IncomingMessage } from 'node:http'
import { WebSocketServer, WebSocket } from 'ws'
import { initial, isViewportRequestId, modelId } from '../contracts/index'
import type {
  BliveChatHostStatus, ClientFrame, EmotionTag, Payload, ServerPayloads, Settings, StageSync,
} from '../contracts/index'
import { shutdownMs } from '../contracts/shutdown.mjs'
import { tuning } from './config'
import { decodeControl } from './transport/control'
import { HttpRoutes, type HttpOptions } from './transport/HttpRoutes'
import { errorMessage, isRecord, notify, notifyCount, readDiagnostic } from './types'

export { decodeControl, decodeStageState } from './transport/control'

const WS_OPERATOR_SUBPROTOCOL = 'vtuber.v1'

interface StandaloneWSOptions extends HttpOptions {
  settings: Settings
  token: string
  onCommand: (frame: ClientFrame, admitted?: true) => Promise<void | { writeError: unknown }>
  voices: string[]
  modelUrl: string
  stageState?: StageSync
  llmModel?: string
  getMemoryDirty?: (() => import('../contracts/index').MemoryDirtyPayload) | null
  getOperatorStatus?: (() => ServerPayloads['operator_status']) | null
  ttsLabel?: string
  blivechatAvailable?: boolean
  blivechatHost?: BliveChatHostStatus
  onStageEvent?: (event: Payload<ServerPayloads>) => void
}

export class StandaloneWSServer {
  private readonly routes: HttpRoutes
  private http = createServer((req, res) => {
    void this.routes.handle(req, res).catch(error => {
      console.error('http.io', errorMessage(error))
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  private ws = new WebSocketServer({
    noServer: true,
    maxPayload: 16384,
    handleProtocols: protocols => protocols.has(WS_OPERATOR_SUBPROTOCOL) ? WS_OPERATOR_SUBPROTOCOL : false,
  })
  private clients = new Map<WebSocket, { role: 'stage' | 'operator'; seq: number; obs: boolean }>()
  private settings: Settings
  private stageState: StageSync
  private blivechatHost?: BliveChatHostStatus
  private readonly options: Required<Omit<StandaloneWSOptions, 'settings' | 'token' | 'stageState' | 'blivechatHost'>>
  private serialized: Promise<void> = Promise.resolve()
  private hostOps = new Set<Promise<unknown>>()
  private shuttingDown = false
  private shutdownWriteErrors: unknown[] = []
  private starting: Promise<void> | null = null
  private draining: Promise<void> | null = null
  private transportClosing: Promise<void> | null = null
  private closing: Promise<void> | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private stageThinkingId: string | null = null
  private stageTurn: {
    control: Payload<ServerPayloads, 'control'>
    initialEmotion: EmotionTag
    hasText: boolean
    text: string
    playbacks: Payload<ServerPayloads, 'playback_start'>[]
  } | null = null

  private pruneStagePlaybacks(now = Date.now()): void {
    if (this.stageTurn === null) return
    const cutoffTs = now - initial.envelopeBufferMs
    while (this.stageTurn.playbacks.length > 1 && this.stageTurn.playbacks[1]!.ts <= cutoffTs) {
      this.stageTurn.playbacks.shift()
    }
  }
  constructor({
    settings,
    token,
    stageState = {},
    demo = null,
    llmModel = modelId,
    onStageReady = () => {},
    getMemoryDirty = null,
    getOperatorStatus = null,
    getVtsStatus = null,
    getDiagnostics = null,
    pluginHost = null,
    externalEvents = null,
    ttsLabel = 'TTS',
    desktopToken = '',
    dev = false,
    blivechatAvailable = false,
    blivechatHost,
    onStageEvent = () => {},
    ...required
  }: StandaloneWSOptions) {
    this.settings = settings
    this.stageState = stageState
    this.blivechatHost = blivechatHost
    this.options = { ...required, demo, llmModel, onStageReady, getMemoryDirty, getOperatorStatus,
      // A status read failure must not look like a switch to the native renderer.
      getVtsStatus: getVtsStatus && (() => readDiagnostic('ws.vts_status', getVtsStatus) ?? { state: 'error' }),
      getDiagnostics, pluginHost, externalEvents, ttsLabel, desktopToken, dev, blivechatAvailable, onStageEvent }
    this.routes = new HttpRoutes(this.options, token, {
      stageSnapshot: () => this.stageSnapshot(),
      obsConnections: () => [...this.clients].filter(([ws, state]) => state.obs && ws.readyState === WebSocket.OPEN).length,
      isShuttingDown: () => this.shuttingDown,
      recordShutdownWriteError: error => this.recordShutdownWriteError(error),
      hostOps: this.hostOps,
    })
  }

  get boundPort(): number {
    return this.routes.port
  }
  async listen(port: number): Promise<void> {
    if (this.starting !== null || this.http.listening || this.closing !== null)
      throw new Error('HTTP server cannot listen in its current state')
    this.routes.port = port
    const onUpgrade = (req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
      const rejectUpgrade = (statusLine: string) => {
        socket.once?.('error', () => socket.destroy?.())
        socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`)
      }
      if (!this.routes.tokensReady) return rejectUpgrade('503 Service Unavailable')
      let url: URL
      try {
        url = new URL(req.url!, `http://127.0.0.1:${this.routes.port}`)
      } catch {
        rejectUpgrade('400 Bad Request')
        return
      }
      const operator = url.searchParams.get('role') === 'operator'
      if (!this.routes.trusted(req) || url.pathname !== '/ws' || (operator && !this.routes.authorized(req, true))) {
        rejectUpgrade('403 Forbidden')
        return
      }
      this.ws.handleUpgrade(req, socket, head, client => {
        this.clients.set(client, {
          role: operator ? 'operator' : 'stage', seq: 0,
          obs: !operator && url.searchParams.get('source') === 'obs',
        })
        this.send(client, this.healthEvent())
        this.send(client, {
          type: 'baseline',
          revision: this.settings.revision,
          mood_baseline: this.settings.mood_baseline,
        })
        if (
          this.options.getVtsStatus ||
          this.stageState.viewport !== undefined ||
          this.stageState.calibration !== undefined ||
          this.stageState.modelUrl !== undefined ||
          this.options.modelUrl !== ''
        ) {
          this.send(client, { type: 'stage_sync', ...this.stageSnapshot() })
        }
        if (operator) {
          this.send(client, this.settingsEvent())
          if (this.options.getOperatorStatus)
            this.send(client, { type: 'operator_status', ...this.options.getOperatorStatus() })
          if (this.options.getMemoryDirty) {
            this.send(client, { type: 'memory_dirty', ...this.options.getMemoryDirty() })
          }
        }
        // Only restore the live pose. The operator uses STATE_THINKING to reset its transcript.
        if (!operator && this.stageThinkingId === this.stageTurn?.control.id)
          this.send(client, { type: 'STATE_THINKING', id: this.stageThinkingId })
        for (const event of this.stagePlaybackSnapshot()) this.send(client, event)
        client.on('close', () => this.clients.delete(client))
        client.on('error', error => console.error('ws.io', errorMessage(error)))
        client.on('message', data => {
          if (!operator) return
          let raw: unknown
          try {
            raw = JSON.parse(data.toString())
          } catch {
            notifyCount(this.options.metrics, 'control.invalid')
            return
          }
          let frame: ClientFrame
          try {
            frame = decodeControl(raw)
          } catch (error) {
            notifyCount(this.options.metrics, 'control.invalid')
            if (isRecord(raw) && typeof raw.requestId === 'string' && raw.requestId.length <= 80) {
              this.send(client, {
                type: 'ack',
                requestId: raw.requestId,
                ok: false,
                revision: this.settings.revision,
                message: `参数校验失败：${error instanceof Error ? error.message : errorMessage(error)}`,
              })
            }
            return
          }
          if (frame.type === 'STAGE_SYNC' && this.options.getVtsStatus) {
            this.send(client, {
              type: 'ack', requestId: frame.requestId, ok: false, revision: this.settings.revision,
              message: 'VTS 模式下请在 VTube Studio 中调整皮套和视口。',
            })
            return
          }
          if (frame.type === 'BARGE_IN') {
            void this.options.onCommand(frame).catch(error => console.error('control.interrupt', errorMessage(error)))
            return
          }
          if (frame.type === 'PONG') {
            if (!this.shuttingDown) {
              void this.options.onCommand(frame, true).catch(error => console.error('control.pong', errorMessage(error)))
            }
            return
          }
          if (this.shuttingDown) {
            if (frame.type === 'MOOD_SET' && frame.op === 'read') {
              this.send(client, {
                type: 'baseline',
                revision: this.settings.revision,
                mood_baseline: this.settings.mood_baseline,
              })
              return
            }
            this.send(client, {
              type: 'ack',
              requestId: frame.requestId,
              ok: false,
              revision: this.settings.revision,
              message: '服务正在关闭',
            })
            return
          }
          if (frame.type === 'QUEUE_CONTROL') {
            void this.options.onCommand(frame).catch(error => {
              console.error('control.queue', errorMessage(error))
              this.send(client, { type: 'ack', requestId: frame.requestId, ok: false,
                revision: this.settings.revision, message: '队列操作失败' })
            })
            return
          }
          if (frame.type === 'PREVIEW') {
            void this.options.onCommand(frame).catch(error => {
              console.error('control.preview', errorMessage(error))
              this.send(client, {
                type: 'ack',
                requestId: frame.requestId,
                ok: false,
                revision: this.settings.revision,
                message: '试听失败',
              })
            })
            return
          }
          if (frame.type === 'BLIVECHAT_HOST_SET') {
            const operation = this.options.onCommand(frame).then(result => {
              if (result !== undefined) this.recordShutdownWriteError(result.writeError)
            }).catch(error => {
              console.error('control.blivechat_host', errorMessage(error))
              this.recordShutdownWriteError(error)
              this.send(client, {
                type: 'ack',
                requestId: frame.requestId,
                ok: false,
                revision: this.settings.revision,
                message: 'BliveChat 操作失败',
              })
            }).finally(() => { this.hostOps.delete(operation) })
            this.hostOps.add(operation)
            return
          }
          this.serialized = this.serialized
            .then(async () => {
              const result = await this.options.onCommand(frame, true)
              if (result !== undefined) this.recordShutdownWriteError(result.writeError)
            })
            .catch(error => {
              console.error('control.io', errorMessage(error))
              this.recordShutdownWriteError(error)
              this.send(client, {
                type: 'ack',
                requestId: 'requestId' in frame ? frame.requestId : '',
                ok: false,
                revision: this.settings.revision,
                message: '配置写入失败',
              })
            })
        })
      })
    }
    this.http.on('upgrade', onUpgrade)
    this.starting = new Promise<void>((done, reject) => {
      const onListening = () => {
        this.http.off('error', onError)
        this.http.on('error', error => console.error('http.server', errorMessage(error)))
        const addr = this.http.address()
        if (addr && typeof addr === 'object') this.routes.port = addr.port
        done()
      }
      const onError = (error: Error) => {
        this.http.off('listening', onListening)
        this.http.off('upgrade', onUpgrade)
        reject(error)
      }
      this.http.once('error', onError)
      this.http.listen(port, '127.0.0.1', onListening)
    })
    try {
      await this.starting
    } finally {
      this.starting = null
    }
    if (this.shuttingDown || this.transportClosing !== null || this.closing !== null) return
    this.timer = setInterval(() => {
      this.publish({ type: 'tick', at: Date.now() })
      this.publish(this.healthEvent())
      if (this.options.getOperatorStatus && [...this.clients.values()].some(client => client.role === 'operator'))
        this.publish({ type: 'operator_status', ...this.options.getOperatorStatus() }, 'operator')
    }, initial.wsTickMs)
  }
  setTokensReady(ready: boolean): void {
    this.routes.tokensReady = ready
  }
  private settingsEvent(): Payload<ServerPayloads, 'settings'> {
    return {
      type: 'settings',
      settings: this.settings,
      tuning,
      models: [this.options.llmModel],
      voices: this.options.voices,
      ttsLabel: this.options.ttsLabel,
      ...(this.options.metrics.danmakuSource !== undefined
        ? { danmakuSource: this.options.metrics.danmakuSource }
        : {}),
      blivechatAvailable: this.options.blivechatAvailable,
      ...(this.blivechatHost !== undefined ? { blivechatHost: this.blivechatHost } : {}),
    }
  }
  updateSettings(settings: Settings): void {
    this.settings = settings
    this.publish(this.settingsEvent(), 'operator')
    this.publish({ type: 'baseline', revision: settings.revision, mood_baseline: settings.mood_baseline })
  }
  updateBlivechatHost(status: BliveChatHostStatus): void {
    this.blivechatHost = status
    this.publish(this.settingsEvent(), 'operator')
  }
  updateStageState(state: StageSync, requestId?: string): void {
    this.stageState = { ...state }
    this.publish({
      type: 'stage_sync',
      ...this.stageSnapshot(),
      ...(isViewportRequestId(requestId) ? { viewportRequestId: requestId } : {}),
    })
  }
  private healthEvent() {
    const { metrics, getVtsStatus } = this.options
    return { type: 'health' as const, ...metrics.health(), ...(getVtsStatus && { vts: getVtsStatus() }) }
  }

  private stageSnapshot(): StageSync {
    if (this.options.getVtsStatus) return { modelUrl: '' }
    return { ...this.stageState, modelUrl: this.stageState.modelUrl || this.options.modelUrl }
  }
  stagePlaybackSnapshot(): Payload<ServerPayloads, 'control' | 'playback_start'>[] {
    const turn = this.stageTurn
    if (turn === null) return []
    this.pruneStagePlaybacks(Date.now())
    return [
      {
        ...turn.control,
        emotion_tag: turn.playbacks[0]?.emotion ?? turn.initialEmotion,
        ...(turn.text ? { text_chunk: turn.text } : {}),
      },
      ...turn.playbacks,
    ]
  }
  private send(client: WebSocket, event: Payload<ServerPayloads>): void {
    notify('ws.send', () => {
      const state = this.clients.get(client)
      if (state === undefined) return
      if (client.readyState !== WebSocket.OPEN) return
      if (client.bufferedAmount > initial.slowClientBytes) {
        client.terminate()
        notifyCount(this.options.metrics, 'ws.slow_client')
        return
      }
      const now = Date.now()
      return client.send(JSON.stringify({ ...event, seq: ++state.seq, sentAt: now, t_server: now }))
    })
  }
  publish(event: Payload<ServerPayloads>, audience: 'stage' | 'operator' | 'all' = 'all'): void {
    // Operator commands also publish health between ticks. A missing vts means a switch back to Core.
    if (event.type === 'health' && !event.vts && this.options.getVtsStatus)
      event = { ...event, vts: this.options.getVtsStatus() }
    if (
      (event.type === 'control' && event.reasoning_chunk !== undefined) ||
      event.type === 'settings' ||
      event.type === 'operator_status' ||
      event.type === 'memory_snapshot' ||
      event.type === 'memory_dirty' ||
      event.type === 'metrics' ||
      event.type === 'ack'
    )
      audience = 'operator'
    let forwardStageEvent = audience !== 'operator'
    if (forwardStageEvent) {
      if (event.type === 'STATE_THINKING') this.stageThinkingId = event.id
      else if (
        (event.type === 'THINKING_END' || event.type === 'speech_start' || event.type === 'playback_start' ||
          event.type === 'BARGE_IN' || event.type === 'speak_done') && event.id === this.stageThinkingId
      ) this.stageThinkingId = null
      if (event.type === 'control') {
        const { text_chunk, ...controlWithoutText } = event
        if (this.stageTurn === null || this.stageTurn.control.id !== event.id) {
          this.stageTurn = {
            control: controlWithoutText,
            initialEmotion: controlWithoutText.emotion_tag,
            hasText: Boolean(text_chunk?.trim()),
            text: '',
            playbacks: [],
          }
        } else {
          if (!this.stageTurn.hasText) {
            this.stageTurn.initialEmotion = controlWithoutText.emotion_tag
            if (text_chunk?.trim()) this.stageTurn.hasText = true
          }
          this.pruneStagePlaybacks()
          const activeEmotion = this.stageTurn.playbacks[0]?.emotion ?? this.stageTurn.initialEmotion
          this.stageTurn.control = { ...controlWithoutText, emotion_tag: activeEmotion }
        }
        if (text_chunk !== undefined) {
          const combined = this.stageTurn.text + text_chunk
          this.stageTurn.text = combined.length <= initial.maxReplyChars
            ? combined
            : Array.from(combined).slice(-initial.maxReplyChars).join('')
        }
      } else if (
        event.type === 'playback_start' ||
        event.type === 'speech_end' ||
        event.type === 'speak_done' ||
        event.type === 'BARGE_IN'
      ) {
        const turn = this.stageTurn
        if (turn === null || turn.control.id !== event.id) {
          forwardStageEvent = false
        } else if (event.type === 'playback_start') {
          turn.playbacks.push(event)
          if (
            turn.playbacks.length > 1 &&
            turn.playbacks[turn.playbacks.length - 2]!.ts > event.ts
          ) {
            turn.playbacks.sort((a, b) => a.ts - b.ts)
          }
          this.pruneStagePlaybacks()
          const activeEmotion = turn.playbacks[0]?.emotion ?? turn.initialEmotion
          turn.control = { ...turn.control, emotion_tag: activeEmotion }
        } else if (event.type === 'speech_end') {
          turn.playbacks = []
        } else {
          this.stageTurn = null
        }
      }
    }
    for (const [client, state] of this.clients)
      if (audience === 'all' || audience === state.role) this.send(client, event)
    // A local subscription can publish a cutoff synchronously. Send its cause first.
    if (forwardStageEvent) notify('ws.stage_event', () => this.options.onStageEvent(event))
  }
  private recordShutdownWriteError(error: unknown): void {
    if (!this.shuttingDown) return
    console.error('hub.shutdown_write', errorMessage(error))
    this.shutdownWriteErrors.push(error)
  }
  beginShutdown(): void {
    this.shuttingDown = true
  }
  drainControlWrites(drainTimeoutMs: number = shutdownMs.controlDrain): Promise<void> {
    this.beginShutdown()
    return this.draining ??= (async () => {
      if (this.starting !== null) await this.starting.catch(() => {})
      const writes = Promise.allSettled([this.serialized, this.routes.stageReadyWrites, ...this.hostOps]).then(results => {
        for (const result of results) {
          if (result.status === 'rejected') this.recordShutdownWriteError(result.reason)
        }
        return true
      })
      let drainTimer: ReturnType<typeof setTimeout> | undefined
      const drained = await Promise.race([
        writes,
        new Promise<boolean>(resolve => {
          drainTimer = setTimeout(() => resolve(false), drainTimeoutMs).unref()
        }),
      ]).finally(() => clearTimeout(drainTimer))
      if (!drained) {
        const timeout = new Error(`控制面写入排空超时（${drainTimeoutMs} ms）`)
        console.error('hub.shutdown_timeout', timeout.message)
        throw timeout
      }
      if (this.shutdownWriteErrors.length > 0) {
        throw new AggregateError(this.shutdownWriteErrors, '关闭期间控制面写入失败')
      }
    })()
  }
  closeTransport(): Promise<void> {
    this.beginShutdown()
    return this.transportClosing ??= (async () => {
      if (this.starting !== null) await this.starting.catch(() => {})
      if (this.timer !== null) {
        clearInterval(this.timer)
        this.timer = null
      }
      for (const client of this.clients.keys()) client.terminate()
      const wsClosed = new Promise<void>(done => this.ws.close(() => done()))
      if (this.http.listening) {
        await new Promise<void>((done, reject) => {
          this.http.close(error => error ? reject(error) : done())
          this.http.closeAllConnections?.()
        })
      }
      await wsClosed
    })()
  }
  close(drainTimeoutMs: number = shutdownMs.controlDrain): Promise<void> {
    this.beginShutdown()
    return this.closing ??= (async () => {
      let drainError: unknown = null
      try {
        await this.drainControlWrites(drainTimeoutMs)
      } catch (error) {
        drainError = error
      }
      await this.closeTransport()
      if (drainError !== null) throw drainError
    })()
  }
}
