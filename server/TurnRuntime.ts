import { randomUUID } from 'node:crypto'
import type { ClientFrame, DemoReply, DemoRequest, OperatorStatus, WorldEvent } from '../contracts/index'
import type { Config } from './config'
import { ContextManager } from './ContextManager'
import { llmApiKey, makeLlmEndpoint, type LlmEndpoint } from './LlmEndpoint'
import { httpCompletion } from './LLMStreamWorker'
import type { Metrics } from './Metrics'
import { OperatorCommands, type OperatorDeps, type OperatorHub } from './OperatorCommands'
import { TurnCoordinator } from './TurnCoordinator'
import { silentDiagnostics } from './turn/diagnostics'
import type { TurnDeps } from './turn/types'
import { errorMessage } from './types'
import type { Window } from './Window'

type ContextOptions = ConstructorParameters<typeof ContextManager>

// Supplied contexts are memory-only. Persistence requires a single writer for scheduling and flushing.
type ContextBinding = {
  context: ContextManager
  summarize?: never
  memory?: never
  profiles?: never
  onMemoryChange?: never
} | {
  context?: never
  summarize?: ContextOptions[0]
  memory?: { schedule: NonNullable<ContextOptions[1]>; flush: NonNullable<OperatorDeps['flushMemory']> }
  profiles?: ContextOptions[2]
  onMemoryChange?: ContextOptions[4]
}

export type CoordinatorDeps = ContextBinding & RuntimeDeps

interface RuntimeDeps extends Omit<OperatorDeps, 'context' | 'flushMemory'>,
  Pick<TurnDeps, 'tts' | 'replyProvider' | 'idleIntervalOverrideMs' | 'shutdownSignal' | 'beforeEvent' | 'onUnconfirmedStop'> {
  plugins?: Required<Pick<TurnDeps, 'references' | 'modelTools'>> | null
  device: TurnDeps['device'] & { readonly pid?: number }
  config: Config
  metrics: Metrics
  diagnostics?: boolean
  observe?: TurnDeps['observe']
  completion?: TurnDeps['completion']
  getLlmKey?: () => string | undefined
  onProviderUsage?: LlmEndpoint['onProviderUsage']
  requestBudget?: LlmEndpoint['budget']
  getAstraStatus?: () => OperatorStatus['astra']
  auditDirectory: string | null
}

/** A single input and shutdown boundary for application hosts. Resources are closed by their owners. */
export function createTurnSession(input: ContextBinding & Omit<RuntimeDeps, 'shutdownSignal'>, shutdown = new AbortController()) {
  const coordinator = new TurnRuntime({ ...input, shutdownSignal: shutdown.signal })
  let window: Window
  return {
    coordinator,
    start(hub: OperatorHub) {
      window = coordinator.attach(hub)
      return window
    },
    accept(event: WorldEvent) {
      if (!shutdown.signal.aborted) window.accept(event)
    },
    stop() {
      shutdown.abort()
      coordinator.close()
    },
    async drain(timeoutMs: number) {
      return await coordinator.waitForActiveTurn(timeoutMs) && !coordinator.hasUnconfirmedStop
    },
  }
}

/** Application bindings for one coordinator. Only this layer sees operator frames and runtime paths. */
export class TurnRuntime extends TurnCoordinator<OperatorHub> {
  // A failed stop prevents a clean session handoff. It must never gate later turns or model changes.
  private unconfirmedStop = false
  get hasUnconfirmedStop(): boolean { return this.unconfirmedStop }

  private readonly commands: OperatorCommands
  private readonly devicePid: () => number
  private readonly getAstraStatus?: CoordinatorDeps['getAstraStatus']
  private readonly auditDirectory: string | null

  constructor(input: CoordinatorDeps) {
    const { config, metrics, shutdownSignal, memory } = input
    if (input.context?.hasWriter ||
        (memory && (input.context || typeof memory.schedule !== 'function' || typeof memory.flush !== 'function')))
      throw new Error('Memory persistence requires a new context and a complete writer')
    const context = input.context ?? new ContextManager(input.summarize ?? null,
      memory?.schedule.bind(memory), input.profiles, shutdownSignal, input.onMemoryChange)
    const commands = new OperatorCommands({ ...input, context, flushMemory: memory?.flush.bind(memory) }, {
      emit: (event, audience) => this.emit(event, audience),
      updateSettings: settings => this.hub.updateSettings(settings),
      updateStageState: (state, requestId) => this.hub.updateStageState(state, requestId),
      shuttingDown: () => this.shuttingDown,
      interrupt: clear => this.operatorInterrupt(clear),
      controlQueue: action => {
        const error = this.controlQueue(action)
        if (error !== null) this.publishOperatorStatus()
        return error
      },
      preview: voice => this.tryLocal(randomUUID(), '你好，这是当前音色的试听。', voice, 'neutral', false),
      memoryChanged: op => this.memoryChanged(op),
      settingsChanged: (filter, refresh) => this.settingsChanged(filter, refresh),
    })
    const { ttsPlaybackMode, ttsBufferMarginMs, ttsLoudnessNormalize, ttsTargetRmsDbfs, ttsEmotionGainDb,
      blockedWords, blockedReply, idleTopics } = config
    super({
      config: { ttsPlaybackMode, ttsBufferMarginMs, ttsLoudnessNormalize, ttsTargetRmsDbfs, ttsEmotionGainDb,
        blockedWords, blockedReply, idleTopics },
      completion: input.completion ?? httpCompletion({ ...makeLlmEndpoint(config), onProviderUsage: input.onProviderUsage, budget: input.requestBudget },
        input.getLlmKey ?? (() => llmApiKey(config))),
      metrics: input.diagnostics === false ? silentDiagnostics(metrics.faults) : metrics,
      context, shutdownSignal, tts: input.tts, device: input.device, voices: input.voices,
      beforeEvent: input.beforeEvent, replyProvider: input.replyProvider,
      onUnconfirmedStop: () => {
        if (this.unconfirmedStop) return
        this.unconfirmedStop = true
        return input.onUnconfirmedStop?.()
      },
      references: input.plugins?.references.bind(input.plugins),
      modelTools: input.plugins?.modelTools.bind(input.plugins),
      idleIntervalOverrideMs: input.idleIntervalOverrideMs,
      observe: input.observe ?? (() => {}),
    }, {
      get settings() { return commands.settings },
      get discussionStartedAt() { return commands.discussionStartedAt },
    })
    const { device } = input
    this.devicePid = () => device.pid ?? 0
    this.commands = commands
    this.auditDirectory = input.auditDirectory
    this.getAstraStatus = input.getAstraStatus
  }

  get context(): ContextManager { return this.deps.context }
  get currentStageState() { return this.commands.stageState }

  override get operatorStatus(): OperatorStatus {
    const status = super.operatorStatus
    if (this.getAstraStatus) status.astra = this.getAstraStatus()
    return status
  }

  handleCommand = async (frame: ClientFrame, admittedByHub = false) => {
    const result = await this.commands.handle(frame, admittedByHub)
    if (frame.type === 'ASTRA_SET' && frame.action !== 'reload') this.publishOperatorStatus()
    return result
  }

  handleDemo = async (request: DemoRequest): Promise<DemoReply> => {
    const reply = (
      ok: boolean,
      message: string,
      id: string | null = this.localId
    ): DemoReply => ({
      ok,
      message,
      id,
      devicePid: this.devicePid(),
      directory: this.auditDirectory,
    })

    if (request.type === 'observe') {
      this.deps.observe('renderer', {
        type: 'samples',
        connected: request.connected,
        samples: request.samples,
      })
      return reply(true, 'observed')
    }
    if (request.type === 'stop_demo') {
      const stopped = await this.stopDemo(request.id)
      if (stopped === null) return reply(false, '该演示已结束', null)
      return reply(stopped, stopped ? '已打断演示' : '设备未确认停止', request.id)
    }
    if (request.type === 'interrupt') {
      const stopped = await this.interruptAll()
      return reply(stopped, stopped ? '已打断' : '设备未确认停止')
    }
    if (this.shuttingDown) return reply(false, '内核正在关闭')
    if (this.speechHeld) return reply(false, '播报已暂停，请先完成当前操作。')
    if (request.type === 'status') {
      return reply(
        this.deps.tts.ready && this.deps.device.ready,
        this.busy ? '播放中' : '就绪'
      )
    }
    const id = randomUUID()
    const playback = this.tryLocal(id, request.text.normalize('NFKC').trim(), this.currentSettings.voice, request.emotion, true)
    if (!playback) return reply(false, '设备或音色未就绪或正在播放')
    this.deps.observe('demo', { type: 'submitted', id, text: request.text, emotion: request.emotion })
    void playback.catch(error => {
      this.deps.metrics.faults.add('tts_sentence')
      this.deps.observe('demo', { type: 'error', id, message: errorMessage(error) })
    })
    return reply(true, '已提交', id)
  }
}
