import type { DanmakuSource, LiveDanmakuSource, OperatorDiagnostics, WorldEvent } from '../contracts/index'
import { BliveChatInput, loadBliveChatBridgeConfig, parseBliveChatBridgeConfig, type BliveChatBridgeConfig } from './BliveChatInput'
import type { BliveChatHandoff } from './BliveChatHandoff'
import type { Config } from './config'
import { readBliveChatBridgeFile } from './config-source.mjs'
import { DanmakuClient, ReplayInput, type Recorder } from './DanmakuClient'
import type { Metrics } from './Metrics'

export interface DanmakuStream {
  events(signal: AbortSignal): AsyncIterable<WorldEvent>
}

export interface BliveChatStream extends DanmakuStream {
  listen(): Promise<number>
  close(): Promise<void>
}

export interface DanmakuInputManagerDeps {
  config: Config
  metrics: Metrics
  observe: (source: string, raw: Record<string, unknown>) => void
  recorder: Recorder | null
  onEvent: (event: WorldEvent) => void
  onRevoke?: (ids: readonly string[]) => void
  blivechatConfigPath: string | null
  startupBridge?: BliveChatBridgeConfig
  handoff?: BliveChatHandoff
  replay?: { path: string; speed: number; signal: AbortSignal } | null
  createWeb?: () => DanmakuStream
  createBliveChat?: (bridge: BliveChatBridgeConfig) => BliveChatStream
}

/** Manages the active danmaku input stream and serialized hot-switching between live sources. */
export class DanmakuInputManager {
  readonly blivechatAvailable: boolean
  private current: DanmakuSource = 'web'
  private activeAbort: AbortController | null = null
  private activeLoop: Promise<void> = Promise.resolve()
  private replayEnded = false
  private serial: Promise<void> = Promise.resolve()
  private closed = false

  constructor(private readonly deps: DanmakuInputManagerDeps) {
    this.blivechatAvailable = Boolean(deps.blivechatConfigPath && deps.blivechatConfigPath.trim())
  }

  get source(): DanmakuSource {
    return this.current
  }

  get state(): OperatorDiagnostics['input']['state'] {
    if (this.current === 'web' && !this.deps.config.room) return 'disabled'
    if (this.deps.metrics.faults.has('bili_down')) return 'offline'
    if (this.current === 'replay') return this.replayEnded ? 'ended' : 'replay'
    return 'receiving'
  }

  private makeWeb(): DanmakuStream {
    return this.deps.createWeb
      ? this.deps.createWeb()
      : new DanmakuClient(this.deps.config, this.deps.metrics, this.deps.recorder, null, undefined, this.deps.onRevoke)
  }

  private makeBliveChat(bridge: BliveChatBridgeConfig): BliveChatStream {
    return this.deps.createBliveChat
      ? this.deps.createBliveChat(bridge)
      : new BliveChatInput(
          this.deps.config,
          this.deps.metrics,
          this.deps.observe,
          bridge,
          this.deps.recorder,
          this.deps.onRevoke,
          this.deps.handoff
        )
  }

  private launch(stream: DanmakuStream): void {
    const abort = new AbortController()
    // Stop the replay clock immediately. Live inputs still drain accepted deletes on shutdown.
    const signal = this.deps.replay ? AbortSignal.any([abort.signal, this.deps.replay.signal]) : abort.signal
    this.replayEnded = false
    this.activeAbort = abort
    const handoff = this.current === 'blivechat' ? this.deps.handoff : undefined
    this.activeLoop = (async () => {
      try {
        for await (const event of stream.events(signal)) {
          if (signal.aborted) break
          // Keep the transport alive for already received deletes until shutdown drains it.
          if (handoff?.signal.aborted) continue
          try {
            const delivered: unknown = this.deps.onEvent(event)
            // Delivery is synchronous. Never keep the shutdown drain waiting on a replacement callback.
            if (handoff && typeof (delivered as PromiseLike<unknown> | undefined)?.then === 'function') {
              void Promise.resolve(delivered).catch(() => console.error('input.delivery_rejected'))
              throw new Error('Protected BliveChat requires synchronous delivery')
            }
          } catch (error) {
            if (handoff) handoff.fail('input_gap', [event.id])
            else console.error('input.delivery_failed', event.id, error)
            this.deps.metrics.count('input.delivery_failed')
          }
        }
        if (handoff && !signal.aborted && !handoff.signal.aborted) handoff.fail('input_gap')
        if (this.current === 'replay' && !signal.aborted) this.replayEnded = true
      } catch (error) {
        if (!signal.aborted) {
          if (handoff && !handoff.signal.aborted) handoff.fail('input_gap')
          this.deps.metrics.faults.add('bili_down')
          console.error('input.io', String(error))
        }
      }
    })()
  }

  private async stopActive(): Promise<void> {
    const abort = this.activeAbort
    const loop = this.activeLoop
    this.activeAbort = null
    this.activeLoop = Promise.resolve()
    if (abort !== null) abort.abort()
    await loop
  }

  start(initialSource: LiveDanmakuSource, allowPersistedFallback: boolean): Promise<DanmakuSource> {
    const task = this.serial.catch(() => {}).then(() => this.startInput(initialSource, allowPersistedFallback))
    this.serial = task.then(() => {}, () => {})
    return task
  }

  private async startInput(initialSource: LiveDanmakuSource, allowPersistedFallback: boolean): Promise<DanmakuSource> {
    if (this.closed) throw new Error('内核正在关闭')
    if (!this.deps.replay && initialSource === 'blivechat' && !this.blivechatAvailable) {
      if (!allowPersistedFallback) throw new Error('blivechat requires blivechatConfig')
      console.error('input.persisted_fallback', 'blivechat requires blivechatConfig')
      initialSource = 'web'
    }
    if (this.activeAbort !== null) {
      if (this.current === initialSource || this.current === 'replay') return this.current
      throw new Error('弹幕源已启动，请使用 switchTo 切换')
    }
    if (this.deps.replay) {
      this.current = 'replay'
      this.deps.metrics.danmakuSource = 'replay'
      this.launch(new ReplayInput(this.deps.replay.path, this.deps.replay.speed, this.deps.config, this.deps.onRevoke))
      return 'replay'
    }
    if (initialSource === 'blivechat') {
      try {
        const { startupBridge, blivechatConfigPath, config } = this.deps
        const raw = startupBridge ?? await readBliveChatBridgeFile(blivechatConfigPath!)
        // Decide fallback before validation can reject another field in the same file.
        const strict: unknown = raw?.strictHandoff
        if (strict !== undefined && strict !== false) allowPersistedFallback = false
        const bridge = startupBridge ?? parseBliveChatBridgeConfig(raw, config.room, config.port, config.blivechatPort)
        if (bridge.strictHandoff && !this.deps.handoff)
          throw new Error('Protected BliveChat requires explicit managed startup')
        if (this.closed) throw new Error('内核正在关闭')
        const input = this.makeBliveChat(bridge)
        await input.listen()
        if (this.closed) {
          await input.close()
          throw new Error('内核正在关闭')
        }
        this.current = 'blivechat'
        this.deps.metrics.danmakuSource = 'blivechat'
        this.launch(input)
        return 'blivechat'
      } catch (error) {
        if (this.closed || !allowPersistedFallback) throw error
        console.error('input.persisted_fallback', String(error))
      }
    }
    this.current = 'web'
    this.deps.metrics.danmakuSource = 'web'
    if (this.deps.config.room) {
      this.launch(this.makeWeb())
    }
    return 'web'
  }

  async switchTo(target: LiveDanmakuSource): Promise<void> {
    const task = this.serial.catch(() => {}).then(async () => {
      if (this.closed) throw new Error('内核正在关闭')
      if (this.current === 'replay') throw new Error('回放模式下不支持切换实时弹幕源')
      if (this.current === target) return
      if (this.deps.handoff) throw new Error('受保护的 BliveChat 场次不允许切换弹幕源')

      if (target === 'blivechat') {
        if (!this.blivechatAvailable) {
          throw new Error('未配置 blivechatConfig，请先在 config.local.json 填写桥接配置路径')
        }
        const bridge = await loadBliveChatBridgeConfig(
          this.deps.blivechatConfigPath!,
          this.deps.config.room,
          this.deps.config.port,
          this.deps.config.blivechatPort
        )
        if (this.closed) throw new Error('内核正在关闭')
        if (bridge.strictHandoff) throw new Error('受保护的 BliveChat 需要单独启动托管内核')
        const next = this.makeBliveChat(bridge)
        await next.listen()
        await this.stopActive()
        if (this.closed) {
          await next.close()
          throw new Error('内核正在关闭')
        }
        this.current = 'blivechat'
        this.deps.metrics.danmakuSource = 'blivechat'
        this.launch(next)
        return
      }

      if (!this.deps.config.room) {
        throw new Error('config.room 未配置，无法切换至 Web 直连')
      }
      await this.stopActive()
      if (this.closed) throw new Error('内核正在关闭')
      this.current = 'web'
      this.deps.metrics.danmakuSource = 'web'
      this.launch(this.makeWeb())
    })
    this.serial = task
    return task
  }

  close(): Promise<void> {
    if (this.closed) return this.serial
    this.closed = true
    this.serial = this.serial.catch(() => {}).then(() => this.stopActive())
    return this.serial
  }
}
