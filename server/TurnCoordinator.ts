import { randomUUID } from 'node:crypto'
import { initial } from '../contracts/index'
import type {
  ClientFrame,
  DemoReply,
  DemoRequest,
  EmotionTag,
  Mood,
  OperatorDiagnostics,
  OperatorStatus,
  PaidOutcome,
  QueueAction,
  Payload,
  ServerPayloads,
  Settings,
  StageSync,
} from '../contracts/index'
import { OperatorCommands } from './OperatorCommands'
import { llmApiKey } from './LlmEndpoint'
import { LiveReply } from './turn/LiveReply'
import { LocalSpeech } from './turn/LocalSpeech'
import type { ActiveTurn, CoordinatorDeps, PlaybackHost } from './turn/types'
import { PlaybackSession, prepareDeviceStop } from './PlaybackSession'
import type { PrepareWindow, Window, WindowBatch } from './Window'
import { priority, type Decision, type PendingReply, type Selection } from './ReplyCandidates'
import { ReplyQueue, type QueueChange, type QueueHandoff } from './ReplyQueue'
import type { StandaloneWSServer } from './StandaloneWSServer'
import { normalizeEventId, notify, notifyTrace } from './types'

export { parseRetryAfterMs } from './retryAfter'
export type { CoordinatorDeps } from './turn/types'

const ROOM_PREEMPT_COOLDOWN_MS = 8_000
const VIEWER_PREEMPT_COOLDOWN_MS = 30_000

/** Owns admission, preemption and queue settlement across live replies, previews and demos. */
export class TurnCoordinator {
  private readonly commands: OperatorCommands
  private hub!: Pick<StandaloneWSServer, 'publish' | 'updateSettings' | 'updateStageState'>
  private window!: Window
  private queue!: ReplyQueue
  private lastPriorityInterrupt = -Infinity
  private viewerPriorityInterrupts = new Map<string, number>()
  private active: ActiveTurn | null = null
  private activeRun: Promise<void> | null = null
  private readonly local: LocalSpeech
  private mutedUntil = 0
  private httpAuthBlocked = false
  private lastFillerId: string | null = null
  private pausedBeforeModelChange?: boolean
  private pendingCutoff: Promise<boolean> | null = null
  private pendingWake?: { timer: ReturnType<typeof setTimeout>; backoff: boolean }
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false
  private lastActivityAt = performance.now()
  private idleTopicIndex = 0
  private mood: Mood
  private moodAt = performance.now()
  private readonly live: LiveReply
  private readonly getLlmKey: () => string | undefined

  private readonly deps: CoordinatorDeps

  constructor(input: CoordinatorDeps) {
    const deps: CoordinatorDeps = {
      ...input,
      observe: (source, event) => notify('turn.observe.' + source, () => input.observe(source, event)),
    }
    this.deps = deps
    this.mood = { ...deps.initialSettings.mood_baseline }
    this.getLlmKey = deps.getLlmKey ?? (() => llmApiKey(deps.config))
    this.commands = new OperatorCommands(deps, {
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
      memoryChanged: op => {
        this.live.invalidateProvider()
        if (!this.active?.promptSealed && this.active?.promptSources?.invalidatedBy(op)) this.invalidatePrompt()
      },
      settingsChanged: frame => {
        if (frame.type === 'SETTINGS_SET' && frame.patch.basicReplyFilter !== undefined) {
          this.publishOperatorStatus()
          // A local output filter changes neither the provider prompt nor the idle timer.
          if (Object.keys(frame.patch).length === 1) return
        }
        this.live.invalidateProvider()
        this.lastActivityAt = performance.now()
        this.resetIdleTimer()
      },
    })
    const playback: PlaybackHost = {
      emit: (event, audience) => this.emit(event, audience),
      emitSpeakDone: result => this.emitSpeakDone(result),
      getMood: priority => this.getMood(priority),
    }
    this.local = new LocalSpeech(deps, this.commands, {
      ...playback,
      takeFiller: () => {
        const stop = this.prepareFillerStop(this.lastFillerId, 'operator')
        return { previousStop: this.pendingCutoff, stop }
      },
      publishStatus: () => this.publishOperatorStatus(),
      settled: () => {
        this.lastActivityAt = performance.now()
        this.window?.changed?.()
        this.scheduleNextPending()
      },
    })
    this.live = new LiveReply(deps, this.commands, {
      ...playback,
      requestKey: () => {
        if (this.httpAuthBlocked || performance.now() < this.mutedUntil) return
        const key = this.getLlmKey()
        if (!key && !this.deps.replyProvider) this.deps.metrics.faults.add('llm_http')
        return key
      },
      refreshInputs: turn => {
        const peers = this.queue.refreshPeers(turn.decision)
        if (deps.context.isEventRevoked(turn.decision.selected.id)) this.revokeActive(turn)
        return peers
      },
      authFailed: () => {
        this.httpAuthBlocked = true
        if (this.llmAuthBlocked) {
          this.queue.clear('llm_auth')
          this.clearPendingTimer()
        }
      },
      backoff: until => { this.mutedUntil = until },
      canRetryPaid: () => !this.shuttingDown && !this.llmAuthBlocked,
      hasFiller: id => this.lastFillerId === id,
      settled: (turn, outcome) => this.settle(turn, outcome),
    })
  }

  private get pending(): PendingReply | null { return this.queue.head }

  attach(hub: Pick<StandaloneWSServer, 'publish' | 'updateSettings' | 'updateStageState'>, window: Window): void {
    this.hub = hub
    this.window = window
    this.queue = new ReplyQueue(this.deps.metrics, window.inputs, window.viewers, this.deps.context.isEventRevoked)
    this.window.onActivity?.(this.noteViewerActivity, () => this.resetIdleTimer(), (event, reason, reports) => {
      if (priority(event) < 3) return
      this.queue.recordReceipt(event, reason, reports)
      if (reason === 'filtered' || reason === 'expired') return () => this.publishOperatorStatus()
    })
  }

  // A viewer can stop idle talk at admission. Regular replies need a committed queue head.
  private considerPreemption(now: number, head?: PendingReply): void {
    const turn = this.active
    if (!turn || turn.interruptedBy || !turn.playback.canCutoff || turn.filteredWithoutReply) return
    if (turn.decision.kind === 'idle') {
      this.interrupt('priority')
      notify('idle.preempted', () => this.deps.metrics.count('idle.preempted'))
      return
    }
    if (!head || head.priority <= turn.decision.priority || now - turn.started >= 4000 ||
        (turn.decision.priority >= 3 && turn.playback.firstAccepted !== null)) return
    if (!this.allowPriorityInterrupt(head.selected.uid, now)) {
      this.deps.metrics.count('priority.interrupt_rate_limited')
      return
    }
    this.interrupt('priority')
    notify('turn.preempt', () => this.deps.metrics.traces.preempt(turn.decision.selected, head.selected))
  }

  noteViewerActivity = (): boolean => {
    this.lastActivityAt = performance.now()
    this.clearIdleTimer()
    if (this.active?.decision.kind === 'idle' && this.admission('pending', this.lastActivityAt) === 'occupied')
      this.considerPreemption(this.lastActivityAt)
    return !this.pendingCutoff && this.admission('window', this.lastActivityAt) === 'start'
  }

  get currentSettings(): Settings {
    return this.commands.settings
  }

  get currentStageState(): StageSync {
    return this.commands.stageState
  }

  get pendingCount(): number {
    return this.queue?.count ?? 0
  }

  // Only a single-provider setup can permanently reject every queued decision.
  private get llmAuthBlocked(): boolean {
    return this.httpAuthBlocked && !this.deps.replyProvider
  }

  private get hasReplySource(): boolean {
    return !!this.deps.replyProvider || !!this.getLlmKey()
  }

  private get resumeAt(): number {
    const provider = this.deps.replyProvider
    if (provider?.ready) return 0
    // With no HTTP route, only provider recovery or the queue expiry can make progress.
    if (this.httpAuthBlocked || (provider && !this.getLlmKey())) return Infinity
    return this.mutedUntil
  }

  providerChanged(): void {
    const now = performance.now()
    if (this.deps.replyProvider && this.admission('pending', now) === 'start') this.window?.changed?.()
    // A provider status change is a resume only for a queue waiting on the route.
    this.scheduleNextPending(this.pendingWake?.backoff ? 'resume' : undefined, now)
  }

  get llmState(): OperatorDiagnostics['llm'] {
    const resumeAt = this.resumeAt
    if (!this.hasReplySource) return 'no_key'
    if (resumeAt === Infinity) return this.httpAuthBlocked ? 'auth_failed' : 'no_key'
    if (performance.now() < resumeAt) return 'cooldown'
    return this.live.state
  }

  get operatorStatus(): OperatorStatus {
    // A stopped turn is no longer current, but a manual reply must wait for cutoff to finish.
    const current = this.active && !this.active.revoked && !this.active.abort.signal.aborted ? this.active.decision : null
    const resumeAt = this.resumeAt
    return {
      llm: this.llmState,
      replyFilter: this.live.replyFilter,
      ...(this.deps.getAstraStatus && { astra: this.deps.getAstraStatus() }),
      cooldownMs: Number.isFinite(resumeAt) ? Math.max(0, Math.ceil(resumeAt - performance.now())) : 0,
      lastReplyAt: this.live.lastReplyAt,
      failures: this.live.replyFailures,
      ...this.queue.snapshot(current, !!this.active || this.local.busy),
    }
  }

  private revoking = false

  publishOperatorStatus(): void {
    if (this.revoking) return
    notify('turn.operator_status', () => this.hub?.publish({ type: 'operator_status', ...this.operatorStatus }, 'operator'))
  }

  private emitSpeakDone(result: ServerPayloads['speak_done']): void {
    if (result.ok) this.deps.metrics.faults.delete('tts_sentence')
    notify('turn.speak_done', () => this.emit({ type: 'speak_done', ...result }))
  }

  notePlayback(id: string, ts: number, index?: number): void {
    const playback = this.active?.playback ?? this.local.playback
    if (playback?.id === id) playback.played(ts, index)
  }

  emit = (event: Payload<ServerPayloads>, audience: 'stage' | 'operator' | 'all' = 'all'): void => {
    const published = this.hub.publish(event, audience)
    this.deps.observe('hub', { ...event })
    if (event.type === 'playback_start') this.local.publishDemoCaption(event.id)
    return published
  }

  canTriggerFiller = (id: string): boolean => {
    if (this.lastFillerId !== null || this.pendingCutoff || this.admission('filler', performance.now(), id) !== 'start') return false
    // DeviceSink publishes FILLER_TRIGGER synchronously. A stop may arrive in that callback.
    this.lastFillerId = id
    let triggered = false
    try {
      triggered = this.deps.device.filler(id)
      return triggered
    } finally {
      if (!triggered && this.lastFillerId === id) this.lastFillerId = null
    }
  }

  private getMood(priority = 0): Mood {
    const now = performance.now()
    const q = Math.exp((-Math.LN2 * (now - this.moodAt)) / initial.halfLifeMs)
    const base = this.currentSettings.mood_baseline
    this.mood = {
      valence: base.valence + (this.mood.valence - base.valence) * q,
      arousal: base.arousal + (this.mood.arousal - base.arousal) * q,
    }
    this.moodAt = now
    if (priority > 0) {
      this.mood.arousal = Math.min(1, this.mood.arousal + 0.12)
      this.mood.valence = Math.min(1, Math.max(-1, this.mood.valence + (priority >= 3 ? 0.08 : 0.05)))
    }
    return this.mood
  }

  interrupt(reason: 'priority' | 'operator'): void {
    if (this.local.busy) return this.local.interrupt(reason)
    const turn = this.active
    if (turn) {
      // Model cancellation can synchronously admit another viewer. Claim the stop first.
      if (turn.interruptedBy) {
        if (reason === 'operator') turn.interruptedBy = reason
        return
      }
      turn.interruptedBy = reason
      // A safety cutoff can have stopped playback while the provider is still sending its tail.
      turn.modelAbort.abort()
      if (turn.abort.signal.aborted) return
      if (this.lastFillerId === turn.decision.id) this.lastFillerId = null
      void turn.playback.cutoff(turn.abort)
      if (turn.playback.isReleased) return
      if (reason === 'operator' && !turn.revoked)
        notifyTrace(this.deps.metrics.traces, turn.decision.selected, reason)
      notify('turn.interrupt', () => this.emit({ type: 'BARGE_IN', id: turn.decision.id, reason }))
      return
    }
    if (reason === 'operator' && this.lastFillerId !== null) this.stopFiller(this.lastFillerId, reason)
  }

  // Publish the stop result before calling the device. A local takeover also
  // claims its slot before dispatch, so a synchronous callback sees both IDs.
  private prepareFillerStop(id: string | null, reason: 'priority' | 'operator') {
    if (id === null || this.lastFillerId !== id) return
    this.lastFillerId = null
    this.window.detachFiller(id)
    const { result, send } = prepareDeviceStop(this.deps.device, id)
    const cutoff = result.finally(() => {
      if (this.pendingCutoff === cutoff) this.pendingCutoff = null
    })
    this.pendingCutoff = cutoff
    return () => {
      send()
      notify('filler.interrupt', () => this.emit({ type: 'BARGE_IN', id, reason }))
    }
  }

  private stopFiller(id: string, reason: 'priority' | 'operator'): void {
    this.prepareFillerStop(id, reason)?.()
  }

  private async operatorInterrupt(clear: boolean): Promise<void> {
    if (clear) {
      this.queue.clear('operator')
      this.window?.discard?.()
    }
    // A preempted, unwritten paid reply is already stopping. Only an explicit
    // queue clear may cancel its retry while the device cutoff is pending.
    if (clear || this.active?.interruptedBy !== 'priority') this.interrupt('operator')
    if (this.pendingCutoff) await this.pendingCutoff
    this.scheduleNextPending()
  }

  // Capture the requested stops now. By the time the run releases its slot
  // another turn may own the device, and no new cutoff should be issued.
  private async waitForStop(...runs: (Promise<void> | null)[]): Promise<boolean> {
    const results = await Promise.allSettled([
      ...runs, this.active?.playback.cutoffResult, this.local.playback?.cutoffResult, this.pendingCutoff,
    ])
    const failure = results.find(result => result.status === 'rejected')
    if (failure) throw failure.reason
    return results.every(result => result.status === 'fulfilled' && result.value !== false)
  }

  // Pause admission before cutting the current turn. Keep queued items, expiry and revocation live.
  async holdForModelChange(): Promise<void> {
    if (this.shuttingDown || this.pausedBeforeModelChange !== undefined) throw Error('Speech hold unavailable')
    const { device } = this.deps
    const cutting = this.active || this.local.busy || this.lastFillerId || this.pendingCutoff
    const pid = device.pid
    this.pausedBeforeModelChange = this.queue.paused
    this.queue.setPaused(true)
    this.clearIdleTimer()
    const stopped = await this.waitForStop(this.activeRun, this.local.activeRun, this.operatorInterrupt(false))
    if (!stopped) throw Error('Playback cutoff was not acknowledged')
    // A successful cutoff must still belong to the original worker.
    if (cutting && (!pid || !device.ready || device.pid !== pid)) throw Error('Audio device changed during cutoff')
  }

  resumeAfterModelChange(): void {
    if (this.pausedBeforeModelChange === undefined) return
    this.queue.setPaused(this.pausedBeforeModelChange)
    this.pausedBeforeModelChange = undefined
    if (!this.queue.paused) this.window?.changed?.()
    this.lastActivityAt = performance.now()
    this.scheduleNextPending()
  }

  // Decide before taking a queued item, detaching a filler or changing the idle topic.
  private admission(trigger: 'window' | 'pending' | 'manual' | 'idle' | 'filler', now: number, fillerId?: string) {
    if (this.shuttingDown) return 'shutdown'
    if (this.llmAuthBlocked) return 'llm_auth'
    // Pending work still needs the pause and route checks before it can challenge a live turn.
    if (this.local.busy || (this.active && trigger !== 'pending' &&
        (trigger !== 'filler' || this.active.decision.id !== fillerId))) return 'busy'
    if (this.pausedBeforeModelChange !== undefined || (this.queue.paused && trigger !== 'manual')) return 'paused'
    if (trigger !== 'pending' && trigger !== 'manual' && this.pending) return 'pending'
    if (trigger === 'idle' && (!this.hub || !this.window || this.window.hasCandidates)) return 'viewer'
    if (trigger !== 'pending' && trigger !== 'window' && !this.hasReplySource) return 'no_key'
    if (now < this.resumeAt) return 'backoff'
    return trigger === 'pending' && this.active ? 'occupied' : 'start'
  }

  private controlQueue(action: QueueAction): string | null {
    if (this.pausedBeforeModelChange !== undefined && (action.op === 'reply' || !('id' in action)))
      return '换模期间已暂停播报，请先在 VTS 页恢复原档案或完成换模。'
    if (!('id' in action)) {
      const paused = action.op === 'pause'
      if (paused === this.queue.paused) return null
      this.window?.changed?.()
      this.queue.setPaused(paused)
      if (this.queue.paused) {
        this.clearIdleTimer()
        if (!this.active && !this.local.busy) this.interrupt('operator')
      }
      this.lastActivityAt = performance.now()
      this.scheduleNextPending(paused ? undefined : 'resume', this.lastActivityAt)
      return null
    }
    const now = performance.now()
    if (action.op === 'reply') {
      const gate = this.admission('manual', now)
      if (gate === 'busy') return '请等当前播报结束'
      if (gate !== 'start') return '模型暂不可用'
    }
    return this.scheduleNextPending(action, now)?.applied ? null : '该条已处理或已过期'
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private idleAdmission() {
    if (!this.currentSettings.idleTalkEnabled) return
    const gate = this.admission('idle', performance.now())
    if (gate === 'start' || gate === 'backoff' || gate === 'no_key') return gate
  }

  resetIdleTimer(): void {
    this.clearIdleTimer()
    if (!this.idleAdmission()) return
    const intervalMs =
      this.deps.idleIntervalOverrideMs ??
      Math.max(30, Math.min(600, this.currentSettings.idleTalkIntervalSec ?? 75)) * 1000
    this.armIdleTimer(this.lastActivityAt + intervalMs)
  }

  private armIdleTimer(dueAt: number): void {
    if (dueAt === Infinity) return
    const delay = Math.min(2_147_483_647, Math.max(50, Math.ceil(dueAt - performance.now())))
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.triggerIdleTurn()
    }, delay)
    this.idleTimer.unref?.()
  }

  private triggerIdleTurn(): void {
    const gate = this.idleAdmission()
    if (!gate) return
    if (!this.deps.tts?.ready || !this.deps.device?.ready || gate === 'no_key') {
      this.lastActivityAt = performance.now()
      this.resetIdleTimer()
      return
    }
    // Only recover when a turn is due. Warmup notifies us, but quota expiry can be silent.
    if (gate === 'backoff') {
      const retryAt = this.deps.replyProvider?.recover(this.currentSettings.persona) ?? Infinity
      this.armIdleTimer(Math.min(this.resumeAt, retryAt))
      return
    }
    const topics = this.deps.config.idleTopics?.length
      ? this.deps.config.idleTopics
      : ['聊聊最近有趣的小日常']
    const topic = topics[this.idleTopicIndex++ % topics.length]
    const id = randomUUID()
    const now = performance.now()
    const idleDecision: Decision = {
      id,
      arrived: now,
      decidedAt: now,
      priority: -1,
      rank: -1,
      kind: 'idle',
      peers: [],
      selected: {
        source: 'system:idle',
        id: `idle:${id}`,
        ts: Date.now(),
        intensity: 0.15,
        tags: ['chat'],
        uid: null,
        nickname: '',
        text: topic,
      },
    }
    this.deps.metrics.count('idle.triggered')
    this.startRun(idleDecision)
    this.publishOperatorStatus()
  }

  private allowPriorityInterrupt(uid: string | null, now: number): boolean {
    if (now - this.lastPriorityInterrupt < ROOM_PREEMPT_COOLDOWN_MS) return false
    for (const [viewer, last] of this.viewerPriorityInterrupts) {
      if (now - last >= VIEWER_PREEMPT_COOLDOWN_MS) this.viewerPriorityInterrupts.delete(viewer)
    }
    if (uid !== null && this.viewerPriorityInterrupts.has(uid)) return false
    this.lastPriorityInterrupt = now
    if (uid !== null) this.viewerPriorityInterrupts.set(uid, now)
    return true
  }

  schedule = (batch: WindowBatch, revoked?: Set<string>) => {
    const now = batch.decidedAt
    const activeUid = this.active?.decision.selected.uid
    const selection = this.window.viewers.at(now, activeUid)
    const gate = this.admission('pending', now)
    const mode = gate === 'start' || gate === 'llm_auth' || gate === 'shutdown' ? gate : 'wait'
    const plan = this.queue.prepare(batch, mode, selection, revoked, this.commands.discussionStartedAt)
    const nextChange = Math.min(plan.nextChange, gate === 'backoff' ? this.resumeAt : Infinity)
    return { effective: plan.effective, nextChange, commit: () => {
      this.lastActivityAt = now
      this.clearIdleTimer()
      const stop = plan.direct ? undefined : this.prepareFillerStop(batch.id,
        mode === 'shutdown' || mode === 'llm_auth' ? 'operator' : 'priority')
      try {
        const result = plan.commit()
        if (mode !== 'shutdown') this.finishScheduling(result, selection, plan.direct ? 'direct' : 'pending',
          result.admitted ? this.pending : null)
        if (plan.direct && !result.take) this.stopFiller(batch.id, 'priority')
        return result.removed
      } finally {
        stop?.()
      }
    } }
  }

  private startRun(decision: Decision, onClaim?: () => void): void {
    // The first notification can synchronously request a drain of this very run.
    let complete!: () => void
    const run = new Promise<void>(resolve => { complete = resolve })
    this.activeRun = run
    void this.run(decision, onClaim).catch(error => {
      // The queue owns the terminal trace. A failed attempt may already be queued for retry.
      this.deps.metrics.count('turn.error')
      console.error(JSON.stringify({ type: 'turn.error', id: decision.id, message: String(error) }))
      this.deps.observe('turn', { type: 'error', id: decision.id, message: String(error) })
    }).finally(() => {
      // run() can start the next turn before this promise settles.
      if (this.activeRun === run) this.activeRun = null
      complete()
    })
    if (this.queue.count) this.armPendingTimer(this.queue.nextExpiry)
  }

  private invalidatePrompt(): boolean {
    const turn = this.active
    if (!turn || turn.interruptedBy || turn.abort.signal.aborted || turn.playback.isReleased) return false
    this.interrupt('priority')
    notifyTrace(this.deps.metrics.traces, turn.decision.selected, 'invalidated')
    return true
  }

  revokeEvents = (ids: readonly string[], kind: 'sc' | 'message' = 'sc') => {
    const outer = this.revoking
    this.revoking = true
    let result
    try {
      result = this.deps.context.revoke(ids)
      if (result.added.size) this.applyRevocation(result.added, result.removed, kind)
    } finally {
      this.revoking = outer
    }
    if (result.added.size) this.publishOperatorStatus()
    return result
  }

  private revokeActive(turn: ActiveTurn): number {
    // Stopping playback does not acknowledge a deletion. Count it once, even during cutoff.
    if (turn.revoked) return 0
    turn.revoked = true
    this.queue.recordOutcome(turn.decision.selected, 'revoked')
    this.interrupt('operator')
    return 1
  }

  private applyRevocation(idSet: Set<string>, historyRemoved: number, kind: 'sc' | 'message'): void {
    const rawIds = [...idSet]
    const corrected = this.queue.revokeReceipts(idSet)
    const matchesId = (id: string) => idSet.has(normalizeEventId(id))
    const now = performance.now()
    if (this.active) this.queue.refreshPeers(this.active.decision, matchesId)
    this.live.invalidateProvider()
    let activeRemoved = 0
    const context = this.active?.promptSources
    const stale = context && (context.unattributedSummary || [...idSet].some(id => context.events.has(id)))
    if (this.active !== null && matchesId(this.active.decision.selected.id)) {
      activeRemoved = this.revokeActive(this.active)
    } else if (this.active !== null && stale) {
      // Even an already interrupted reply can still commit its confirmed, partial audio.
      this.active.sourceRevoked = true
      if (this.invalidatePrompt()) activeRemoved = 1
    }
    // Releasing a filter can close one or more windows synchronously.
    // Let the first actual commit consume the deletion, never a preview.
    let queueRemoved: number | undefined
    const release: PrepareWindow = batch => {
      if (queueRemoved !== undefined) return this.schedule(batch)
      const plan = this.schedule(batch, idSet)
      return { ...plan, commit: () => { queueRemoved = plan.commit() } }
    }
    const windowRemoved = this.window?.revoke?.(rawIds, id => this.stopFiller(id, 'operator'), release) ?? 0
    queueRemoved ??= this.scheduleNextPending({ op: 'revoke', ids: idSet }, now)!.removed
    const removed = corrected + windowRemoved + queueRemoved + activeRemoved
    // idSet contains only newly accepted targets, including peers and deletions before arrival.
    const scDeleted = removed > 0 ? removed : historyRemoved > 0 ? 1 : 0
    const counted = kind === 'message' ? idSet.size : scDeleted
    if (counted > 0) {
      notify('turn.revoked', () => this.deps.metrics.count(kind === 'sc' ? 'sc.deleted' : 'message.revoked', counted))
      this.deps.observe('danmaku', { type: 'revoked', ids: rawIds, removed: counted })
    }
  }

  private clearPendingTimer(): void {
    clearTimeout(this.pendingWake?.timer)
    this.pendingWake = undefined
  }

  private armPendingTimer(at: number, backoff = false): void {
    this.clearPendingTimer()
    const timer = setTimeout(() => this.scheduleNextPending(backoff ? 'resume' : undefined), Math.ceil(at - performance.now()))
    timer.unref()
    this.pendingWake = { timer, backoff }
  }

  private scheduleNextPending(wake?: QueueChange | 'resume', now = performance.now()) {
    const change = wake === 'resume' ? undefined : wake
    if (this.shuttingDown && !change) return
    const gate = this.admission('pending', now)
    if (!this.pending && (!change || change.op === 'revoke')) {
      this.finishWaiting(false)
      return { applied: false, removed: 0, changed: false }
    }
    const selection = this.window.viewers.at(now, this.active?.decision.selected.uid)
    const result = this.queue.advance(selection, gate === 'start', change, this.commands.discussionStartedAt)
    // Occupancy and gate changes notify at their source. An empty refresh
    // must not spend a mixed-window check on an unchanged queue.
    if (result.changed) this.window?.changed?.()
    if (result.applied) this.finishScheduling(result, selection, change?.op === 'reply' ? 'manual' : 'pending',
      wake === 'resume' ? this.pending : null)
    return result
  }

  private finishScheduling(
    result: QueueHandoff,
    selection: Selection, trigger: 'direct' | 'pending' | 'manual', challenger: PendingReply | null
  ) {
    if (!result.current) return
    if (this.shuttingDown) return this.queue.clear('operator')
    // Reports may acquire a hold without replacing the queue. A direct launch
    // has not published anything yet. Never run a second election here.
    const gate = trigger === 'direct' ? 'start' : this.admission(trigger, selection.now)
    if (!result.take || gate !== 'start') {
      if (gate === 'occupied' && challenger) this.considerPreemption(selection.now, challenger)
      return this.finishWaiting(gate === 'backoff')
    }
    this.clearPendingTimer()
    this.lastActivityAt = selection.now
    this.clearIdleTimer()
    const { decision, onClaim } = result.take()
    this.startRun(decision, onClaim)
    this.publishOperatorStatus()
  }

  // A committed window or command has already resolved the next speaker.
  // Timers and status updates must not start another election.
  private finishWaiting(backoff: boolean): void {
    if (this.shuttingDown) return this.clearPendingTimer()
    if (this.pending) {
      const retryAt = backoff && !this.active ? this.deps.replyProvider?.recover(this.currentSettings.persona) ?? Infinity : Infinity
      const resume = Math.min(backoff ? this.resumeAt : Infinity, retryAt)
      this.armPendingTimer(Math.min(resume, this.queue.nextExpiry), backoff)
    } else this.clearPendingTimer()
    this.resetIdleTimer()
    this.publishOperatorStatus()
  }

  private get shuttingDown(): boolean {
    return this.closed || this.deps.shutdownSignal.aborted
  }

  private tryLocal(id: string, text: string, voice: string, emotion: EmotionTag, demo: boolean): Promise<boolean> | null {
    if (this.shuttingDown || this.pausedBeforeModelChange !== undefined || this.active || this.local.busy ||
        id === this.lastFillerId || !this.deps.tts.ready || !this.deps.device.ready || !this.deps.voices.includes(voice)) return null
    return this.local.play(id, text, voice, emotion, demo)
  }

  playLocal(id: string, text: string, voice: string, emotion: EmotionTag, demo = false): Promise<boolean> {
    return this.tryLocal(id, text, voice, emotion, demo) ?? Promise.resolve(false)
  }

  private run(decision: Decision, onClaim?: () => void): Promise<void> {
    const abort = new AbortController()
    const playback = new PlaybackSession(decision.id, this.deps.device, this.pendingCutoff, () => {
      // Cutoff suppresses the device's speech_end. Keep captions alive until speak_done.
      if (!abort.signal.aborted) return this.emit({ type: 'speech_end', id: decision.id, ts: Date.now() })
    }, this.deps.metrics.traces)
    const turn: ActiveTurn = {
      decision, abort, modelAbort: new AbortController(), playback,
      started: performance.now(),
      revoked: false,
    }
    this.active = turn
    onClaim?.()
    if (this.deps.shutdownSignal.aborted && !this.closed) this.close()
    return this.live.run(turn, this.window)
  }

  private settle(turn: ActiveTurn, outcome: PaidOutcome | 'retry'): void {
    const { decision } = turn
    if (this.lastFillerId === decision.id) this.lastFillerId = null
    this.active = null
    this.window?.changed?.()
    this.lastActivityAt = performance.now()
    if (outcome === 'retry') {
      this.scheduleNextPending({ op: 'retry', decision }, this.lastActivityAt)
    } else {
      this.queue.settle(decision, outcome, turn.revoked)
      this.scheduleNextPending()
    }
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
      id: string | null = this.local.id
    ): DemoReply => ({
      ok,
      message,
      id,
      devicePid: this.deps.device.pid,
      directory: this.deps.auditDirectory,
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
      if (this.local.demoId !== request.id)
        return reply(false, '该演示已结束', null)
      const target = this.local.activeRun
      this.interrupt('operator')
      const stopped = await this.waitForStop(target)
      return reply(stopped, stopped ? '已打断演示' : '设备未确认停止', request.id)
    }
    if (request.type === 'interrupt') {
      const target = this.local.activeRun ?? this.activeRun
      const stopped = await this.waitForStop(target, this.operatorInterrupt(true))
      return reply(stopped, stopped ? '已打断' : '设备未确认停止')
    }
    if (this.shuttingDown) return reply(false, '内核正在关闭')
    if (this.pausedBeforeModelChange !== undefined) return reply(false, '换模期间已暂停播报')
    if (request.type === 'status') {
      return reply(
        this.deps.tts.ready && this.deps.device.ready,
        this.local.busy || this.active !== null ? '播放中' : '就绪'
      )
    }
    const id = randomUUID()
    const playback = this.tryLocal(id, request.text.normalize('NFKC').trim(), this.currentSettings.voice, request.emotion, true)
    if (!playback) return reply(false, '设备或音色未就绪或正在播放')
    this.deps.observe('demo', { type: 'submitted', id, text: request.text, emotion: request.emotion })
    void playback.catch(error => {
      this.deps.metrics.faults.add('tts_sentence')
      this.deps.observe('demo', { type: 'error', id, message: String(error) })
    })
    return reply(true, '已提交', id)
  }

  close(): void {
    this.closed = true
    this.clearPendingTimer()
    this.clearIdleTimer()
    this.queue?.clear('operator')
    this.window?.discard?.()
    this.interrupt('operator')
  }

  async waitForActiveTurn(timeoutMs = 2000): Promise<void> {
    const runs = [this.activeRun, this.local.activeRun].filter((run): run is Promise<void> => run !== null)
    if (runs.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([Promise.all(runs), new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs) })])
    } finally {
      clearTimeout(timer)
    }
  }
}
