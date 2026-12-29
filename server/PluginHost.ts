import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { Payload, ServerPayloads, WorldEvent } from '../contracts/index'
import { pluginApiVersion, pluginFeatureActions, pluginIdentifierPattern } from '../contracts/plugin'
import type {
  PluginAction, PluginAdminResult, PluginCapability, PluginChat, PluginEvent, PluginHostFrame, PluginResult, PluginSnapshot,
  PluginStageEvent, PluginStageFrame, PluginStatus,
} from '../contracts/plugin'
import type { ChatRules } from './input/chat'
import { decodePluginChat } from './input/published'
import { rewriteChat } from './input/chat'
import { PluginRPC } from './PluginRPC'
import {
  loadPluginSettings, supervisorError, supervisorPython,
  type PluginConfigOptions, type PluginDefinition, type PluginPreferences,
} from './plugins/config'
import type { ModelTool } from './turn/ModelCompletion'
import { WorkerProcess } from './WorkerProcess'
import { isRecord, normalizeEventId, notify, type FilterCheck } from './types'

export { loadPluginConfig } from './plugins/config'

const maxStageQueue = 32
const maxReplyQueue = 64
const maxRestarts = 3

type AdminCallResult =
  | { status: 'closed' | 'unknown' | 'forbidden' | 'not_ready' | 'busy' | 'timeout' }
  | { status: 'ok'; reply: PluginAdminResult }

function workerError(reason: string): string {
  if (reason.startsWith('invalid JSONL:')) return '插件输出的 JSONL 格式错误'
  if (reason.startsWith('Error: spawn ')) return '无法启动插件 · ' + (reason.match(/\bE[A-Z0-9]+$/)?.[0] ?? 'spawn')
  if (reason.startsWith('worker protocol/IO:')) reason = reason.slice('worker protocol/IO:'.length).trim()
  return /[\\/]/.test(reason) ? '插件进程异常，请查看内核日志' : reason
}

function projectStage(event: Payload<ServerPayloads>): PluginStageEvent | null {
  switch (event.type) {
    case 'control':
      return { type: 'caption', turnId: event.id, emotion: event.emotion_tag, text: event.text_chunk }
    case 'playback_start':
      return { type: 'playback_start', turnId: event.id, at: event.ts, emotion: event.emotion }
    case 'speech_end':
      return { type: 'playback_end', turnId: event.id, at: event.ts }
    case 'BARGE_IN':
    case 'speak_done':
      return { type: 'turn_end', turnId: String(event.id) }
    default:
      return null
  }
}

interface PluginRun {
  worker: WorkerProcess
  rpc: PluginRPC
  eventQueue: PluginHostFrame[]
  handshake: NodeJS.Timeout | null
  stability: NodeJS.Timeout | null
  ready: boolean
  eof: boolean
  audioReadySent: boolean
  inputRevision: number
  pendingVoicePlayback?: boolean
  pendingVisionPause?: boolean
  voiceStartPending?: boolean
  stageQueue: PluginStageFrame[]
  replyQueue: PluginHostFrame[]
  writing: boolean
}

interface PluginInstance extends PluginDefinition {
  run: PluginRun | null
  stopping: Promise<void>
  restart: NodeJS.Timeout | null
  restarts: number
  failed: boolean
  events: PluginStatus['events']
  context: NonNullable<PluginStatus['context']>
}

interface PluginHostOptions extends PluginConfigOptions {
  astraEnabled?: boolean
  getToolBlock?: () => PluginStatus['toolBlock']
  onChat: (id: string, chat: PluginChat) => 'invalid_chat' | 'replay_read_only' | null
  getStagePlayback: () => Payload<ServerPayloads, 'control' | 'playback_start'>[]
  isPlaying: () => boolean
  isAudioReady: () => boolean
  sample?: (name: string, ms: number) => void
  writeTimeoutMs?: number
  restartResetMs?: number
}

export class PluginHost {
  private visionPaused = true
  private readonly plugins: PluginInstance[]
  private started = false
  private closed = false
  private seq = 0
  private pending: { id: string; done: Promise<void> } | null = null

  static async load(path: string | undefined, runtime: string, bindings: PluginHostOptions): Promise<PluginHost> {
    const options: PluginHostOptions = { ...bindings, count: name => notify(name, () => bindings.count(name)) }
    let { definitions, preferences } = await loadPluginSettings(path, runtime, options)
    let jobPython: string | undefined
    if (process.platform === 'win32' && definitions.some(p => !(p.builtinTools || p.builtinInput) || !preferences.disabled.has(p.id))) {
      jobPython = await supervisorPython(options)
      if (!jobPython) {
        preferences.errors.push(supervisorError)
        definitions = []
      }
    }
    return new PluginHost(definitions, options, preferences, resolve(runtime, 'plugins'), jobPython)
  }

  private constructor(
    definitions: PluginDefinition[], private readonly options: PluginHostOptions,
    private readonly preferences: PluginPreferences,
    private readonly dataRoot: string,
    private jobPython?: string,
  ) {
    this.plugins = definitions.map(definition => ({
      ...definition, run: null, stopping: Promise.resolve(), restart: null, restarts: 0, failed: false, events: [],
      context: { hits: 0, misses: 0, timeouts: 0 },
    }))
  }

  status(): PluginSnapshot {
    const toolBlock = this.options.getToolBlock?.()
    return {
      config: this.preferences.name, errors: this.preferences.errors, busy: this.pending?.id ?? null,
      plugins: this.plugins.map(p => ({
        id: p.id, enabled: !this.preferences.disabled.has(p.id), granted: p.granted.slice(),
        ...(p.builtinTools ? { builtin: true as const, ...(toolBlock ? { toolBlock } : {}) } : {}),
        ...(p.builtinInput ? { builtin: true as const } : {}),
        state: p.run ? (p.run.ready ? 'ready' : p.run.eof ? 'stopped' : 'starting') : p.restart ? 'retrying' : p.failed ? 'failed' : 'stopped',
        ...(p.tools ? { tools: p.tools.map(tool => tool.name) } : {}),
        ...(p.admin ? { admin: { ...(p.admin.ui ? { ui: p.admin.ui } : {}), actions: p.admin.actions.slice() } } : {}),
        ...(p.granted.includes('context.provide') ? { context: { ...p.context } } : {}),
        pid: p.run && !p.run.eof ? p.run.worker.pid : null, restarts: p.restarts, events: p.events.slice(),
      })),
    }
  }

  private record(plugin: PluginInstance, message: string): void {
    plugin.events.unshift({ at: Date.now(), message: message.slice(0, 256) })
    if (plugin.events.length > 8) plugin.events.pop()
  }

  private authorized(plugin: PluginInstance, run: PluginRun | null, capability: PluginCapability): run is PluginRun {
    return !this.closed && !!run?.ready && plugin.run === run && plugin.granted.includes(capability)
  }

  // Internal read only. Never grant this action to operator RPC or model tools.
  async gameFrames(pair: boolean, signal: AbortSignal) {
    const plugin = this.plugins.find(p => p.builtinInput === 'vision')
    if (!this.options.astraEnabled || !plugin) return null
    const { run } = plugin
    const permitted = () => this.authorized(plugin, run, 'admin.provide') && plugin.granted.includes('context.provide')
    if (!run || !permitted() || signal.aborted) return null
    const revision = run.inputRevision
    const started = performance.now()
    const result = await run.rpc.request({ type: 'admin.call', action: 'astraFrames', payload: pair }, signal)
    if (result?.type !== 'admin.result' || !result.ok || !isRecord(result.data)) return null
    const { images, scene, age } = result.data
    if (typeof scene !== 'string' || !/^[a-f0-9]{32}-\d+$/.test(scene) ||
        typeof age !== 'number' || !Number.isSafeInteger(age) || age < 0 ||
        !Array.isArray(images) || !images.length || images.length > (pair ? 2 : 1) ||
        images.some(s => typeof s !== 'string' || s.length > 600000 || !/^\/9j\/[A-Za-z0-9+/]+=*$/.test(s))) return null
    const valid = () => permitted() && !signal.aborted &&
      revision === run.inputRevision && performance.now() - started + age < 750
    return valid() ? { images, scene, valid } : null
  }

  async adminCall(id: string, action: string, payload?: unknown, signal?: AbortSignal): Promise<AdminCallResult> {
    if (this.closed) return { status: 'closed' }
    const plugin = this.plugins.find(p => p.id === id)
    if (!plugin) return { status: 'unknown' }
    const permitted = () => plugin.granted.includes('admin.provide') && plugin.admin?.actions.includes(action)
    if (!permitted()) return { status: 'forbidden' }
    const { run } = plugin
    if (!run?.ready || this.pending?.id === id) return { status: 'not_ready' }
    if (plugin.builtinInput === 'vision' && action === 'begin' && isRecord(payload) &&
        payload.backend === 'astra' && !this.options.astraEnabled)
      return { status: 'ok', reply: { ok: false, error: '请先启用实验性 Astra 并配置模型和独立登录目录。' } }
    // Live reads can overtake a queued admin write. Invalidate reads on both sides of the change.
    const changesInput = plugin.builtinInput && ['begin', 'stop', 'cancel', 'finish'].includes(action)
    if (changesInput) run.inputRevision++
    const result = await run.rpc.request({ type: 'admin.call', action, payload }, signal)
    if (changesInput && result?.type === 'admin.result' && result.ok) run.inputRevision++
    if (this.closed) return { status: 'closed' }
    if (result?.type === 'admin.busy') return { status: 'busy' }
    if (result?.type !== 'admin.result' || plugin.run !== run || !run.ready || !permitted()) return { status: 'timeout' }
    const { type, ...reply } = result
    if (plugin.builtinInput === 'vision' && action === 'status' && reply.ok) {
      const backends = this.options.astraEnabled ? ['cpu', 'gpu', 'astra'] : ['cpu', 'gpu']
      return { status: 'ok', reply: { ok: true, data: { session: reply.data, backends } } }
    }
    return { status: 'ok', reply }
  }

  async control(id: string, action: PluginAction): Promise<'ok' | 'unknown' | 'busy' | 'disabled' | 'closed' | 'forbidden'> {
    if (this.closed) return 'closed'
    const plugin = this.plugins.find(p => p.id === id)
    if (!plugin) return 'unknown'
    // One writer for the shared preferences file, including requests from other operator sessions.
    if (this.pending) return 'busy'
    const disabled = this.preferences.disabled.has(id)
    if (action === 'disable' && disabled || action === 'enable' && !disabled) return 'ok'
    const feature = pluginFeatureActions.find(value => value === action)
    if (feature && !plugin.builtinTools) return 'forbidden'
    if (!feature && disabled && action !== 'enable') return 'disabled'
    const done = feature ? this.setFeature(plugin, feature) : this.apply(plugin, action)
    this.pending = { id, done }
    try {
      await done
      return this.closed ? 'closed' : 'ok'
    } finally {
      this.pending = null
    }
  }

  private async setFeature(plugin: PluginInstance, action: typeof pluginFeatureActions[number]): Promise<void> {
    const capability = action === 'enableTools' || action === 'disableTools' ? 'tool.provide' : 'context.provide'
    const enable = action === 'enableTools' || action === 'enableContext'
    if (plugin.granted.includes(capability) === enable) return
    const granted: PluginCapability[] = enable ? [...plugin.granted, capability] : plugin.granted.filter(g => g !== capability)
    await this.preferences.save([...this.preferences.disabled], granted, plugin.id)
    plugin.granted = granted
    plugin.tools = granted.includes('tool.provide') ? plugin.builtinTools : undefined
    // Grants travel in hello. Retire the old RPC generation, but never wake a stopped plugin.
    if (plugin.run || plugin.restart) await this.apply(plugin, 'restart')
  }

  private async apply(plugin: PluginInstance, action: PluginAction): Promise<void> {
    if (action === 'enable' || action === 'disable') {
      const prefs = this.preferences
      const next = new Set(prefs.disabled)
      if (action === 'enable') {
        if (process.platform === 'win32' && !this.jobPython) {
          this.jobPython = await supervisorPython(this.options)
          if (!this.jobPython) {
            this.record(plugin, supervisorError)
            throw new Error(supervisorError)
          }
          if (this.closed) return
        }
        next.delete(plugin.id)
      } else next.add(plugin.id)
      // Commit first so a failed save leaves both the current run and next startup unchanged.
      await prefs.save([...next], plugin.granted, plugin.id)
      prefs.disabled = next
    }
    if (this.closed || (action === 'start' && plugin.run && !plugin.run.eof)) return
    await this.stop(plugin)
    if (this.closed) return
    plugin.restarts = 0
    plugin.failed = false
    if (action === 'stop' || action === 'disable') {
      this.record(plugin, action === 'stop' ? '已停止本次运行' : '已停用')
      return
    }
    this.launch(plugin)
  }

  start(): void {
    // Boot once. Later starts go through the serialized operator controls.
    if (this.closed || this.started) return
    this.started = true
    for (const plugin of this.plugins) {
      if (this.pending?.id === plugin.id || plugin.run || plugin.restart || this.preferences.disabled.has(plugin.id)) continue
      this.launch(plugin)
    }
  }

  private launch(plugin: PluginInstance): void {
    this.record(plugin, '正在启动')
    const worker = new WorkerProcess(
      plugin.interpreter, [plugin.entry],
      raw => this.receive(plugin, run, raw),
      reason => this.fail(plugin, run, reason),
      { VTUBER_PLUGIN_DATA_DIR: resolve(this.dataRoot, plugin.id) }, {
        cwd: plugin.root, maxFrameBytes: plugin.builtinInput === 'vision' && this.options.astraEnabled
          ? 1250000 : plugin.granted.includes('admin.provide') ? 65536 : 8192,
        writeTimeoutMs: this.options.writeTimeoutMs ?? 3000,
        pluginJobPython: this.jobPython,
        stderrMaxBytesPerSec: 65536,
      },
    )
    const run: PluginRun = {
      worker, handshake: null, stability: null, ready: false, eof: false, audioReadySent: false, inputRevision: 0,
      stageQueue: [], replyQueue: [], eventQueue: [], writing: false,
      rpc: new PluginRPC(
        () => void this.flushWrites(plugin, run),
        name => {
          if (name === 'context.request.timeout') plugin.context.timeouts++
          this.options.count(`plugin.${plugin.id}.${name}`)
        },
        (name, ms) => this.options.sample?.(`plugin.${plugin.id}.${name}.ms`, ms),
      ),
    }
    plugin.run = run
    try {
      worker.start()
      void worker.stdoutDrained.then(() => {
        if (plugin.run !== run) return
        run.ready = false
        run.eof = true
        run.rpc.close()
        // Windows can deliver EOF just before the exit event. Prefer the actual exit code.
        setTimeout(() => this.fail(plugin, run, 'worker stdout closed'), 100).unref()
      })
    } catch (error) {
      this.fail(plugin, run, String(error))
      return
    }
    run.handshake = setTimeout(() => this.fail(plugin, run, 'handshake timeout'), 3000)
    const hello: PluginHostFrame = { type: 'hello', apiVersion: pluginApiVersion, id: plugin.id, granted: plugin.granted }
    if (plugin.tools) hello.tools = plugin.tools.map(tool => tool.name)
    if (plugin.admin) hello.adminActions = plugin.admin.actions
    run.replyQueue.push(hello)
    void this.flushWrites(plugin, run)
  }

  private async receive(plugin: PluginInstance, run: PluginRun, raw: unknown): Promise<void> {
    if (this.closed || plugin.run !== run) return
    if (!isRecord(raw)) throw new Error('invalid plugin frame')
    if (raw.type === 'ready') {
      if (raw.apiVersion !== pluginApiVersion) throw new Error('invalid plugin API version')
      if (run.ready) throw new Error('duplicate plugin ready')
      clearTimeout(run.handshake!)
      run.handshake = null
      run.ready = true
      this.record(plugin, '握手成功')
      run.stability = setTimeout(() => {
        plugin.restarts = 0
        run.stability = null
      }, this.options.restartResetMs ?? 30_000).unref()
      console.error(`plugin.${plugin.id} ready`)
      if (plugin.granted.includes('stage.read')) run.stageQueue.push(this.snapshot())
      if (plugin.builtinInput === 'vision') run.pendingVisionPause = this.visionPaused
      if (plugin.builtinInput === 'voice') run.pendingVoicePlayback = this.options.isPlaying()
      if (this.options.isAudioReady()) this.notifyAudioReady(plugin, run)
      void this.flushWrites(plugin, run)
      return
    }
    if (!run.ready) throw new Error('plugin handshake incomplete')
    const { requestId } = raw
    if (typeof requestId !== 'string' || !pluginIdentifierPattern.test(requestId))
      throw new Error('invalid V1 plugin frame')
    if (raw.type === 'event.result' || raw.type === 'context.result' || raw.type === 'tool.result' || raw.type === 'admin.result') {
      run.rpc.receive(requestId, raw)
      return
    }
    if (raw.type !== 'chat.publish') throw new Error('invalid V1 plugin frame')
    if (run.replyQueue.length >= maxReplyQueue) {
      this.fail(plugin, run, 'reply queue overflow')
      return
    }
    let error: 'forbidden' | 'invalid_chat' | 'replay_read_only' | null = 'forbidden'
    if (plugin.granted.includes('chat.publish')) {
      const chat = decodePluginChat(raw)
      error = chat === null ? 'invalid_chat' : this.options.onChat(plugin.id, chat)
    }
    const reply: PluginHostFrame = error === null
      ? { type: 'chat.result', requestId, ok: true }
      : { type: 'chat.result', requestId, ok: false, error }
    run.replyQueue.push(reply)
    void this.flushWrites(plugin, run)
  }

  // Observers and filters see the same original input. The scheduler owns arrival order.
  beforeEvent(
    input: WorldEvent, config: ChatRules, replay = false, signal?: AbortSignal,
    allowRewrite?: (tags: WorldEvent['tags']) => boolean,
  ): FilterCheck | undefined {
    if (this.closed || signal?.aborted) return
    const { source, id, ts, nickname, text, tags, intensity } = input
    // A Web SC may use an upstream token as its fallback business ID.
    const publicId = tags.includes('sc') ? createHash('sha256').update(id).digest('hex') : normalizeEventId(id)
    const event: PluginEvent = { source: source.slice(0, 64), id: publicId, ts, nickname, text, tags, intensity }
    type Vote = { plugin: PluginInstance; run: PluginRun; reply?: PluginResult }
    const votes: Vote[] = []
    const pending = []
    for (const plugin of this.plugins) {
      const { run, granted } = plugin
      if (!run?.ready) continue
      if (granted.includes('event.read') && source !== 'plugin:' + plugin.id) {
        if (run.eventQueue.length >= 64) this.options.count(`plugin.${plugin.id}.event.overflow`)
        else {
          run.eventQueue.push({ type: 'event.received', event })
          void this.flushWrites(plugin, run)
        }
      }
      if (!replay && this.authorized(plugin, run, 'event.filter')) {
        const vote: Vote = { plugin, run }
        votes.push(vote)
        pending.push(run.rpc.request({ type: 'event.filter', event }, signal, vote))
      }
    }
    if (!votes.length) return
    const decide: FilterCheck['decide'] = reason => {
      if (signal?.aborted) return null
      let replacement: WorldEvent | null = null
      let dropped = false
      for (const { plugin, run, reply } of votes) {
        if (reply?.type !== 'event.result' || !this.authorized(plugin, run, 'event.filter')) continue
        if (reply.action === 'drop') dropped = true
        if (reply.action === 'replace' && reason === 'complete') {
          const rewritten = rewriteChat(input, reply.text, config)
          if (!rewritten || (allowRewrite && !allowRewrite(rewritten.tags)))
            this.options.count('plugin.' + plugin.id + '.event.filter.ignored')
          else replacement ??= rewritten
        }
      }
      if (dropped) {
        this.options.count('drop.plugin_filter')
        return null
      }
      return replacement ?? input
    }
    return { ready: Promise.all(pending).then(() => undefined), decide }
  }

  async references(input: WorldEvent, signal: AbortSignal): Promise<string[] | undefined> {
    const lookups = []
    for (const plugin of this.plugins) {
      const { run } = plugin
      if (!this.authorized(plugin, run, 'context.provide') || signal.aborted) continue
      // Both input plugins read only their short-lived caches, without viewer data.
      if (plugin.builtinInput === 'voice' && input.source === 'plugin:' + plugin.id) continue
      const revision = run.inputRevision
      lookups.push(run.rpc.request({ type: 'context.request', text: plugin.builtinInput ? '' : input.text,
        tags: plugin.builtinInput ? [] : input.tags }, signal)
        .then(result => ({ plugin, run, result, revision })))
    }
    if (!lookups.length) return undefined
    const results = await Promise.all(lookups)
    if (signal.aborted) return []
    const entries: string[] = []
    let voice = '', vision = ''
    for (const { plugin, run, result, revision } of results) {
      if (result?.type !== 'context.result' || !this.authorized(plugin, run, 'context.provide')) continue
      if (revision !== run.inputRevision) continue
      if (result.entries.length) plugin.context.hits++
      else plugin.context.misses++
      this.options.count(`plugin.${plugin.id}.context.${result.entries.length ? 'hit' : 'miss'}`)
      if (plugin.builtinInput === 'voice') voice = result.entries[0] ?? ''
      else if (plugin.builtinInput === 'vision') vision = result.entries[0] ?? ''
      else entries.push(...result.entries)
    }
    if (vision) {
      const screen = Array.from(vision).slice(0, 70)
      const prefix = voice ? Array.from(voice).slice(0, 159 - screen.length).join('') + '｜' : ''
      entries.splice(2, 0, prefix + screen.join(''))
    } else if (voice) entries.push(voice)
    return [...new Set(entries)].slice(0, 3)
  }

  pauseVision(active: boolean): void {
    this.visionPaused = active
    const plugin = this.plugins.find(p => p.builtinInput === 'vision')
    if (!plugin?.run?.ready) return
    plugin.run.pendingVisionPause = active
    void this.flushWrites(plugin, plugin.run)
  }

  modelTools(): ModelTool[] {
    const tools: ModelTool[] = []
    for (const plugin of this.plugins) {
      const { run } = plugin
      if (!this.authorized(plugin, run, 'tool.provide') || !plugin.tools) continue
      const available = () => this.authorized(plugin, run, 'tool.provide')
      for (const tool of plugin.tools) {
        tools.push({
          ...tool, name: plugin.id + '__' + tool.name, available,
          invoke: async (args, signal) => {
            if (!available() || signal.aborted) return null
            const reply = await run.rpc.request({ type: 'tool.call', name: tool.name, arguments: args }, signal)
            return reply?.type === 'tool.result' && !signal.aborted && available() ? reply.text : null
          },
        })
        if (tools.length === 16) return tools
      }
    }
    return tools
  }

  audioReady(): void {
    if (this.closed || !this.options.isAudioReady()) return
    for (const plugin of this.plugins) {
      if (plugin.run?.ready) this.notifyAudioReady(plugin, plugin.run)
    }
  }

  playbackChanged(): void {
    const plugin = this.plugins.find(p => p.builtinInput === 'voice')
    if (this.closed || !plugin?.run?.ready) return
    const { run } = plugin
    // Preserve even a brief start ahead of a queued push-to-talk release.
    if (run.pendingVoicePlayback) run.voiceStartPending = true
    run.pendingVoicePlayback = this.options.isPlaying()
    void this.flushWrites(plugin, run)
  }

  publishStage = (source: Payload<ServerPayloads>): void => {
    if (this.closed) return
    const event = projectStage(source)
    if (event === null) return
    const frame: PluginStageFrame = { type: 'stage.event', seq: ++this.seq, event }
    for (const plugin of this.plugins) {
      const { run } = plugin
      if (run === null || !run.ready) continue
      if (!plugin.granted.includes('stage.read')) continue
      if (run.stageQueue.length === maxStageQueue) {
        run.stageQueue.length = 0
        run.stageQueue.push(this.snapshot())
        this.options.count(`plugin.${plugin.id}.stage_resync`)
      } else run.stageQueue.push(frame)
      void this.flushWrites(plugin, run)
    }
  }

  private notifyAudioReady(plugin: PluginInstance, run: PluginRun): void {
    if (run.audioReadySent || !plugin.granted.includes('chat.publish')) return
    run.audioReadySent = true
    run.replyQueue.push({ type: 'chat.audio_ready' })
    void this.flushWrites(plugin, run)
  }

  private snapshot(): PluginStageFrame {
    const events = this.options.getStagePlayback().map(projectStage).filter(event => event !== null)
    return { type: 'stage.snapshot', seq: this.seq, events }
  }

  private async flushWrites(plugin: PluginInstance, run: PluginRun): Promise<void> {
    if (run.writing) return
    run.writing = true
    try {
      while (plugin.run === run) {
        if (run.pendingVisionPause !== undefined) {
          const active = run.pendingVisionPause
          run.pendingVisionPause = undefined
          await run.worker.send({ type: 'vision.pause', active })
          continue
        }
        // Playback gates must reach the voice worker before a queued push-to-talk release.
        if (run.pendingVoicePlayback !== undefined) {
          const active = run.voiceStartPending || run.pendingVoicePlayback
          run.voiceStartPending = false
          if (active === run.pendingVoicePlayback) run.pendingVoicePlayback = undefined
          await run.worker.send({ type: 'voice.playback', active })
          continue
        }
        const frame = run.rpc.next() ?? run.stageQueue.shift() ?? run.replyQueue.shift() ?? run.eventQueue.shift()
        if (frame === undefined) break
        await run.worker.send(frame)
      }
    } catch (error) {
      this.fail(plugin, run, String(error))
    } finally {
      run.writing = false
    }
  }

  private fail(plugin: PluginInstance, run: PluginRun, reason: string): void {
    if (plugin.run !== run) return
    this.options.count(`plugin.${plugin.id}.failed`)
    const stopping = this.stop(plugin)
    const stopped = stopping.catch(error => {
      console.error('plugin.stop', plugin.id, String(error))
      if (plugin.stopping === stopping) {
        if (plugin.restart !== null) clearTimeout(plugin.restart)
        plugin.restart = null
        plugin.failed = true
        this.record(plugin, '停止失败，已取消自动重启')
      }
    })
    if (plugin.restarts === maxRestarts) {
      plugin.failed = true
      this.record(plugin, '重试已耗尽 · ' + workerError(reason))
      console.error(`plugin.${plugin.id} stopped after ${maxRestarts} restarts`, reason)
      return
    }
    this.record(plugin, '启动或运行失败 · ' + workerError(reason))
    console.error(`plugin.${plugin.id} failed`, reason)
    const delay = 500 * 2 ** plugin.restarts++
    const restart = setTimeout(() => {
      void stopped.then(() => {
        if (this.closed || plugin.restart !== restart) return
        plugin.restart = null
        this.launch(plugin)
      }).catch(error => console.error('plugin.restart', plugin.id, String(error)))
    }, delay)
    plugin.restart = restart
  }

  private stop(plugin: PluginInstance): Promise<void> {
    if (plugin.restart !== null) clearTimeout(plugin.restart)
    plugin.restart = null
    const { run } = plugin
    if (run === null) return plugin.stopping
    plugin.run = null
    if (run.handshake !== null) clearTimeout(run.handshake)
    if (run.stability !== null) clearTimeout(run.stability)
    run.stageQueue.length = 0
    run.replyQueue.length = 0
    run.eventQueue.length = 0
    run.rpc.close()
    plugin.stopping = run.worker.close()
    return plugin.stopping
  }

  async close(): Promise<void> {
    this.closed = true
    // The managed kernel exits explicitly. A failed preference write must not cut off worker shutdown.
    const results = await Promise.allSettled([this.pending?.done, ...this.plugins.map(plugin => this.stop(plugin))])
    const errors = results.filter(item => item.status === 'rejected').map(item => item.reason)
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors, 'plugin shutdown failed')
  }
}
