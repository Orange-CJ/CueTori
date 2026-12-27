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
import { PlaybackSession } from './PlaybackSession'
import { finishPeers, priority, prunePeers, sealGift, type Decision, type Window } from './Window'
import { ReplyQueue } from './ReplyQueue'
import type { StandaloneWSServer } from './StandaloneWSServer'
import { normalizeEventId } from './types'

export { parseRetryAfterMs } from './retryAfter'
export type { CoordinatorDeps } from './turn/types'

const ROOM_PREEMPT_COOLDOWN_MS = 8_000
const VIEWER_PREEMPT_COOLDOWN_MS = 30_000

/** Owns admission, preemption and queue settlement across live replies, previews and demos. */
export class TurnCoordinator {
  private readonly commands: OperatorCommands
  private hub!: Pick<StandaloneWSServer, 'publish' | 'updateSettings' | 'updateStageState'>
  private window!: Window
  private readonly queue: ReplyQueue
  private lastPriorityInterrupt = -Infinity
  private viewerPriorityInterrupts = new Map<string, number>()
  private active: ActiveTurn | null = null
  private activeRun: Promise<void> | null = null
  private readonly local: LocalSpeech
  private mutedUntil = 0
  private httpAuthBlocked = false
  private lastFillerId: string | null = null
  private pausedBeforeModelChange?: boolean
  private pendingCutoff: Promise<void> | null = null
  private pendingTimer: ReturnType<typeof setTimeout> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false
  private lastActivityAt = performance.now()
  private idleTopicIndex = 0
  private mood: Mood
  private moodAt = performance.now()
  private readonly live: LiveReply
  private readonly getLlmKey: () => string | undefined

  constructor(private readonly deps: CoordinatorDeps) {
    this.queue = new ReplyQueue(
      deps.metrics,
      event => this.window.releasePaid(event),
      event => this.window.effectivePriority(event, performance.now(), this.active?.decision.selected.uid),
    )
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
      canPreview: voice => this.pausedBeforeModelChange === undefined && this.active === null && !this.local.busy &&
        deps.tts.ready && deps.device.ready && deps.voices.includes(voice),
      preview: voice => this.playLocal(randomUUID(), '你好，这是当前音色的试听。', voice, 'neutral'),
      memoryChanged: op => {
        this.deps.replyProvider?.invalidate()
        if (!this.active?.promptSealed && this.active?.promptSources?.invalidatedBy(op)) this.invalidatePrompt()
      },
      settingsChanged: () => {
        this.deps.replyProvider?.invalidate()
        this.lastActivityAt = performance.now()
        this.resetIdleTimer()
      },
    })
    const playback: PlaybackHost = {
      emit: (event, audience) => this.emit(event, audience),
      emitSpeakDone: result => this.emitSpeakDone(result),
      getMood: priority => this.getMood(priority),
      pendingCutoff: () => this.pendingCutoff,
    }
    this.local = new LocalSpeech(deps, this.commands, {
      ...playback,
      shuttingDown: () => this.shuttingDown,
      stopFiller: () => {
        if (this.lastFillerId !== null) this.stopFiller(this.lastFillerId, 'operator')
      },
      publishStatus: () => this.publishOperatorStatus(),
      settled: () => {
        this.lastActivityAt = performance.now()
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
      refreshPeers: decision => this.refreshPeers(decision),
      authFailed: turn => {
        this.httpAuthBlocked = true
        if (this.llmAuthBlocked) {
          this.queue.clear('llm_auth')
          if (this.pendingTimer !== null) {
            clearTimeout(this.pendingTimer)
            this.pendingTimer = null
          }
        }
        if (this.lastFillerId !== turn.decision.id) return null
        this.lastFillerId = null
        return turn.playback.cutoff()
      },
      backoff: until => { this.mutedUntil = until },
      canRetryPaid: () => !this.shuttingDown && !this.llmAuthBlocked,
      hasFiller: id => this.lastFillerId === id,
      settled: (turn, outcome, requeue) => this.settle(turn, outcome, requeue),
    })
  }

  private get pending(): Decision | null { return this.queue.head }

  attach(hub: Pick<StandaloneWSServer, 'publish' | 'updateSettings' | 'updateStageState'>, window: Window): void {
    this.hub = hub
    this.window = window
    this.window.onActivity?.(this.noteViewerActivity, () => this.resetIdleTimer(), (event, reason) => {
      if (reason === 'cancelled') this.deps.metrics.count('drop.window_cancelled')
      this.queue.recordOutcome(event, reason)
      if ((reason === 'filtered' || reason === 'expired') && priority(event) >= 3) this.publishOperatorStatus()
    })
  }

  // Only the SSE tail remains after device acknowledgement or filtering without a fallback.
  // Keep automatic preemption separate from explicit cancellation and SC revocation.
  private get preemptibleTurn(): ActiveTurn | null {
    const turn = this.active
    return turn && !turn.abort.signal.aborted && !turn.playback.ended && !turn.filteredWithoutReply ? turn : null
  }

  private preemptIdle(now: number): void {
    const turn = this.preemptibleTurn
    if (!turn?.decision.proactive || this.shuttingDown || this.llmAuthBlocked || this.queue.paused || now < this.resumeAt) return
    this.deps.metrics.count('idle.preempted')
    this.interrupt('priority')
  }

  noteViewerActivity = (): boolean => {
    this.lastActivityAt = performance.now()
    this.clearIdleTimer()
    this.preemptIdle(this.lastActivityAt)
    return !this.pendingCutoff && this.admission('window', this.lastActivityAt) === 'start'
  }

  get currentSettings(): Settings {
    return this.commands.settings
  }

  get currentStageState(): StageSync {
    return this.commands.stageState
  }

  get pendingCount(): number {
    return this.queue.count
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
    this.scheduleNextPending()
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
      ...(this.deps.getAstraStatus && { astra: this.deps.getAstraStatus() }),
      cooldownMs: Number.isFinite(resumeAt) ? Math.max(0, Math.ceil(resumeAt - performance.now())) : 0,
      lastReplyAt: this.live.lastReplyAt,
      failures: this.live.replyFailures,
      ...this.queue.snapshot(current, !!this.active || this.local.busy),
    }
  }

  publishOperatorStatus(): void {
    this.hub?.publish({ type: 'operator_status', ...this.operatorStatus }, 'operator')
  }

  private emitSpeakDone(result: ServerPayloads['speak_done']): void {
    if (result.ok) this.deps.metrics.faults.delete('tts_sentence')
    this.emit({ type: 'speak_done', ...result })
  }

  notePlayback(id: string, ts: number, index?: number): void {
    if (this.active?.decision.id === id && !this.active.abort.signal.aborted)
      this.active.playback.played(ts, index)
  }

  emit = (event: Payload<ServerPayloads>, audience: 'stage' | 'operator' | 'all' = 'all'): void => {
    if (event.type === 'playback_start') this.notePlayback(event.id, event.ts, event.index)
    this.hub.publish(event, audience)
    this.deps.observe('hub', { ...event })
    if (event.type === 'playback_start') this.local.onPlaybackStart(event.id)
  }

  canTriggerFiller = (id: string): boolean => {
    const triggered = !this.pendingCutoff && this.admission('filler', performance.now(), id) === 'start' &&
      this.deps.device.filler(id)
    if (triggered) this.lastFillerId = id
    return triggered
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
    if (reason === 'operator' && this.active !== null) {
      this.active.retryUnplayedPaid = false
    }
    if (this.local.busy) return this.local.interrupt(reason)
    if (this.active !== null) {
      if (this.active.abort.signal.aborted) {
        this.active.tailAbort?.abort()
        return
      }
      if (reason === 'operator' && !this.active.revoked)
        this.deps.metrics.traces.note(this.active.decision.selected, reason)
      if (this.lastFillerId === this.active.decision.id) this.lastFillerId = null
      this.active.abort.abort()
      void this.active.playback.cutoff()
      this.emit({ type: 'BARGE_IN', id: this.active.decision.id, reason })
      return
    }
    if (reason === 'operator' && this.lastFillerId !== null) this.stopFiller(this.lastFillerId, reason)
  }

  private stopFiller(id: string, reason: 'priority' | 'operator'): boolean {
    if (this.lastFillerId !== id) return false
    this.lastFillerId = null
    this.window.detachFiller(id)
    const cutoff = Promise.resolve(this.deps.device.cutoff(id)).finally(() => {
      if (this.pendingCutoff === cutoff) this.pendingCutoff = null
    })
    this.pendingCutoff = cutoff
    this.emit({ type: 'BARGE_IN', id, reason })
    return true
  }

  private async operatorInterrupt(clear: boolean): Promise<void> {
    if (clear) {
      this.queue.clear('operator')
      this.window?.discard?.()
    }
    // A preempted, unwritten paid reply is already stopping. Only an explicit
    // queue clear may cancel its retry while the device cutoff is pending.
    if (clear || !this.active?.abort.signal.aborted || !this.active.retryUnplayedPaid) this.interrupt('operator')
    if (this.pendingCutoff !== null) await this.pendingCutoff
    this.scheduleNextPending()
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
    // A failed run must not release the hold while another cutoff is still pending.
    const results = await Promise.allSettled([this.activeRun, this.local.activeRun, this.operatorInterrupt(false)])
    const failure = results.find(result => result.status === 'rejected')
    if (failure) throw failure.reason
    // A lost device also resolves pending cutoff promises. Only the original worker can confirm this cut.
    if (cutting && (!pid || !device.ready || device.pid !== pid)) throw Error('Audio device changed during cutoff')
  }

  resumeAfterModelChange(): void {
    if (this.pausedBeforeModelChange === undefined) return
    this.queue.setPaused(this.pausedBeforeModelChange)
    this.pausedBeforeModelChange = undefined
    this.lastActivityAt = performance.now()
    this.scheduleNextPending()
  }

  // Decide before taking a queued item, detaching a filler or changing the idle topic.
  private admission(trigger: 'window' | 'pending' | 'manual' | 'idle' | 'filler', now: number, fillerId?: string) {
    if (this.shuttingDown) return 'shutdown'
    if (this.llmAuthBlocked) return 'llm_auth'
    if (this.local.busy || (this.active && (trigger !== 'filler' || this.active.decision.id !== fillerId))) return 'busy'
    if (this.pausedBeforeModelChange !== undefined || (this.queue.paused && trigger !== 'manual')) return 'paused'
    if (trigger !== 'pending' && trigger !== 'manual' && this.pending) return 'pending'
    if (trigger === 'idle' && (!this.hub || !this.window || this.window.hasCandidates)) return 'viewer'
    if (trigger !== 'pending' && trigger !== 'window' && !this.hasReplySource) return 'no_key'
    if (now < this.resumeAt) return 'backoff'
    return 'start'
  }

  private refreshPending(now: number): void {
    this.queue.expire(now)
    if (this.pending) this.queue.removeRevoked(this.deps.context.isEventRevoked)
  }

  private controlQueue(action: QueueAction): string | null {
    if (this.pausedBeforeModelChange !== undefined && (action.op === 'reply' || !('id' in action)))
      return '换模期间已暂停播报，请先在 VTS 页恢复原档案或完成换模。'
    if (!('id' in action)) {
      this.queue.setPaused(action.op === 'pause')
      if (this.queue.paused) {
        this.clearIdleTimer()
        if (!this.active && !this.local.busy) this.interrupt('operator')
      }
      this.lastActivityAt = performance.now()
      this.scheduleNextPending()
      return null
    }
    const now = performance.now()
    this.refreshPending(now)
    const item = this.queue.find(action.id)
    if (!item) return '该条已处理或已过期'
    if (action.op === 'reply') {
      const gate = this.admission('manual', now)
      if (gate === 'busy') return '请等当前播报结束'
      if (gate !== 'start') return '模型暂不可用'
      this.deps.metrics.traces.note(item.selected, 'reply')
      this.queue.take(item)
      this.startRun(item)
    } else if (action.op === 'skip') {
      this.deps.metrics.traces.note(item.selected, 'skip')
      this.queue.discard(item, 'operator')
    } else {
      this.queue.pin(item, action.op === 'pin')
    }
    this.scheduleNextPending()
    return null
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
      priority: -1,
      rank: -1,
      proactive: true,
      idleTopic: topic,
      others: [],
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

  // Persist removals on the decision so an evicted revocation cannot resurface on retry or in idle questions.
  private refreshPeers(decision: Decision) {
    if (decision.others.length)
      prunePeers(decision, this.deps.context.isEventRevoked, this.deps.metrics)
    return decision.others
  }

  schedule = (decision: Decision): void => {
    const now = performance.now()
    this.refreshPending(now)
    const gate = this.admission('window', now)
    if (!decision.proactive) {
      this.lastActivityAt = now
      this.clearIdleTimer()
    }
    if (gate === 'shutdown' || gate === 'llm_auth') {
      this.stopFiller(decision.id, 'operator')
      if (gate === 'llm_auth') this.deps.metrics.count('drop.llm_auth')
      if (decision.priority < 3) finishPeers(decision, this.deps.metrics)
      for (const event of [decision.selected, ...decision.others.filter(other => priority(other) >= 3)]) {
        if (gate === 'llm_auth') this.deps.metrics.traces.note(event, 'llm_auth')
        this.queue.settle(event, gate === 'llm_auth' ? 'failed' : 'cancelled')
      }
      if (gate !== 'shutdown' && decision.priority >= 3) this.publishOperatorStatus()
      return
    }
    const paidOthers = decision.others.filter(event => priority(event) >= 3)
    if (paidOthers.length) decision = { ...decision, others: decision.others.filter(event => priority(event) < 3) }
    const enqueuePaidOthers = () => {
      for (const paidEvent of paidOthers) {
        const prio = priority(paidEvent)
        const peer: Decision = {
          id: randomUUID(), selected: paidEvent, others: [],
          arrived: decision.arrived, ...this.window.paidTiming(paidEvent), decidedAt: decision.decidedAt,
          priority: prio, rank: prio,
        }
        if (this.queue.admitWindow(peer, now, this.deps.context.isEventRevoked)) this.queue.enqueue(peer)
      }
    }
    const candidate = this.queue.admitWindow(decision, now, this.deps.context.isEventRevoked)
    if (!candidate) {
      this.stopFiller(decision.id, 'priority')
      enqueuePaidOthers()
      this.scheduleNextPending()
      return
    }
    decision = candidate
    if (gate !== 'start') {
      // The device and stage reject stopped playback IDs. Keep the original event for revocation.
      if (this.stopFiller(decision.id, 'priority')) decision = { ...decision, id: randomUUID() }
      const admitted = this.queue.enqueue(decision)
      enqueuePaidOthers()
      const head = this.pending
      const turn = this.preemptibleTurn
      if (!this.queue.paused && admitted && head !== null && now >= this.resumeAt && turn !== null) {
        if (turn.decision.proactive && head.priority >= 0) {
          this.preemptIdle(now)
        } else if (
          head.priority > turn.decision.priority &&
          now - turn.started < 4000 &&
          !(turn.decision.priority >= 3 && turn.playback.firstAccepted !== null)
        ) {
          if (this.allowPriorityInterrupt(head.selected.uid, now)) {
            this.deps.metrics.traces.preempt(turn.decision.selected, head.selected)
            turn.retryUnplayedPaid = true
            this.interrupt('priority')
          } else {
            this.deps.metrics.count('priority.interrupt_rate_limited')
          }
        }
      }
      this.scheduleNextPending()
      return
    }
    enqueuePaidOthers()
    const ready = this.autoSelection(decision, now)
    if (!ready) {
      this.stopFiller(decision.id, 'priority')
      finishPeers(decision, this.deps.metrics)
      this.deps.metrics.traces.finish(decision.selected, 'recent_viewer')
      this.deps.metrics.count('drop.recent_viewer')
      this.scheduleNextPending()
      return
    }
    this.startRun(ready)
    this.publishOperatorStatus()
  }

  // The previous reply can settle while this decision is still in the window or queue.
  private autoSelection(decision: Decision, now: number): Decision | null {
    return this.queue.autoSelection(decision, event =>
      priority(event) === 0 && this.window.isCoolingDown(event.uid, now) ? null : this.window.effectivePriority(event, now))
  }

  private startRun(decision: Decision): void {
    sealGift(decision.selected, this.deps.metrics)
    if (decision.priority < 3) {
      const now = performance.now()
      finishPeers(decision, this.deps.metrics, event => this.window.effectivePriority(event, now), this.commands.discussionStartedAt)
    }
    const run = this.run(decision).catch(error => {
      // The queue owns the terminal trace. A failed attempt may already be queued for retry.
      this.deps.metrics.count('turn.error')
      console.error(JSON.stringify({ type: 'turn.error', id: decision.id, message: String(error) }))
      try {
        this.deps.observe('turn', { type: 'error', id: decision.id, message: String(error) })
      } catch (reportError) {
        // The observer itself may have failed during setup. Keep the tracked run awaitable.
        console.error('turn.observe', decision.id, String(reportError))
      }
    }).finally(() => {
      // run() can start the next turn before this promise settles.
      if (this.activeRun === run) this.activeRun = null
    })
    this.activeRun = run
    if (this.queue.count) this.armPendingTimer(this.queue.nextExpiry)
  }

  private invalidatePrompt(): void {
    if (!this.active || this.active.abort.signal.aborted) return
    // The selected event is still eligible for a fresh prompt under the paid queue guards.
    this.deps.metrics.traces.note(this.active.decision.selected, 'invalidated')
    this.active.retryUnplayedPaid = true
    this.interrupt('priority')
  }

  revokeEvents = (ids: readonly string[]): void => {
    const idSet = new Set(ids.filter(Boolean))
    if (idSet.size === 0) return
    const rawIds = [...idSet]
    for (const id of rawIds) idSet.add(normalizeEventId(id))
    const matchesId = (id: string) => idSet.has(normalizeEventId(id))
    const windowRemoved = this.window?.revoke?.(rawIds, id => this.stopFiller(id, 'operator')) ?? 0
    const now = performance.now()
    this.queue.expire(now)
    const queueRemoved = this.queue.revoke(idSet, this.deps.context.isEventRevoked)
    if (this.active) prunePeers(this.active.decision, matchesId, this.deps.metrics)
    const historyRemoved = this.deps.context.revoke(idSet)
    this.deps.replyProvider?.invalidate()
    let activeRemoved = 0
    const context = this.active?.promptSources
    const stale = context && (context.unattributedSummary || [...idSet].some(id => context.events.has(id)))
    if (this.active !== null && matchesId(this.active.decision.selected.id)) {
      if (!this.active.revoked) this.queue.recordOutcome(this.active.decision.selected, 'revoked')
      this.active.revoked = true
      if (!this.active.abort.signal.aborted) activeRemoved = 1
      this.interrupt('operator')
    } else if (this.active !== null && stale) {
      // Even an already interrupted reply can still commit its confirmed, partial audio.
      this.active.sourceRevoked = true
      if (!this.active.abort.signal.aborted) {
        this.invalidatePrompt()
        activeRemoved = 1
      }
    }
    const removed = windowRemoved + queueRemoved + activeRemoved
    const counted = removed > 0 ? removed : historyRemoved > 0 ? 1 : 0
    for (let i = 0; i < counted; i++) this.deps.metrics.count('sc.deleted')
    if (counted > 0) this.deps.observe('danmaku', { type: 'revoked', ids: rawIds, removed: counted })
    this.scheduleNextPending()
  }

  private armPendingTimer(at: number): void {
    if (this.pendingTimer !== null) clearTimeout(this.pendingTimer)
    this.pendingTimer = setTimeout(() => this.scheduleNextPending(), Math.ceil(at - performance.now()))
    this.pendingTimer.unref()
  }

  private scheduleNextPending(): void {
    if (this.pendingTimer !== null) { clearTimeout(this.pendingTimer); this.pendingTimer = null }
    if (this.shuttingDown) return
    const now = performance.now()
    this.refreshPending(now)
    if (this.llmAuthBlocked) this.queue.clear('llm_auth')
    while (this.pending !== null) {
      const gate = this.admission('pending', now)
      if (gate !== 'start') {
        const retryAt = gate === 'backoff' ? this.deps.replyProvider?.recover(this.currentSettings.persona) ?? Infinity : Infinity
        this.armPendingTimer(Math.min(gate === 'backoff' ? this.resumeAt : Infinity, retryAt, this.queue.nextExpiry))
        break
      }
      const next = this.pending
      const ready = this.autoSelection(next, now)
      if (!ready) {
        this.queue.discard(next, 'recent_viewer')
        continue
      }
      if (ready.selected !== next.selected || ready.rank !== next.rank) {
        this.queue.replace(next, ready)
        continue // Promotion can change the queue order.
      }
      this.deps.metrics.traces.note(next.selected, 'dequeued')
      this.queue.take(next)
      this.lastActivityAt = now
      this.clearIdleTimer()
      this.startRun(ready)
      break
    }
    this.resetIdleTimer()
    this.publishOperatorStatus()
  }

  private get shuttingDown(): boolean {
    return this.closed || this.deps.shutdownSignal.aborted
  }

  playLocal(id: string, text: string, voice: string, emotion: EmotionTag, demo = false): Promise<boolean> {
    if (this.pausedBeforeModelChange !== undefined) return Promise.resolve(false)
    return this.local.play(id, text, voice, emotion, demo)
  }

  private run(decision: Decision): Promise<void> {
    const abort = new AbortController()
    const playback = new PlaybackSession(decision.id, this.deps.device, () => {
      // Cutoff suppresses the device's speech_end. Keep captions alive until speak_done.
      if (!abort.signal.aborted) this.emit({ type: 'speech_end', id: decision.id, ts: Date.now() })
    }, this.deps.metrics.traces)
    const turn: ActiveTurn = {
      decision, abort, playback,
      started: performance.now(),
      revoked: false,
      retryUnplayedPaid: false,
    }
    this.active = turn
    return this.live.run(turn, this.window)
  }

  private settle(turn: ActiveTurn, paidOutcome: PaidOutcome, requeue: boolean): void {
    const { decision } = turn
    if (this.lastFillerId === decision.id) this.lastFillerId = null
    this.active = null
    this.lastActivityAt = performance.now()
    if (requeue) {
      this.deps.metrics.traces.note(decision.id, 'retry')
      this.refreshPeers(decision)
      this.queue.requeue({ ...decision, id: randomUUID() }, this.lastActivityAt)
    } else if (turn.revoked) this.window.releasePaid(decision.selected)
    else this.queue.settle(decision.selected, paidOutcome)
    this.scheduleNextPending()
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
      await target
      return reply(true, '已打断演示', request.id)
    }
    if (request.type === 'interrupt') {
      const target = this.local.activeRun ?? this.activeRun
      await this.operatorInterrupt(true)
      await target
      return reply(true, '已打断')
    }
    if (this.shuttingDown) return reply(false, '内核正在关闭')
    if (this.pausedBeforeModelChange !== undefined) return reply(false, '换模期间已暂停播报')
    if (request.type === 'status') {
      return reply(
        this.deps.tts.ready && this.deps.device.ready,
        this.local.busy || this.active !== null ? '播放中' : '就绪'
      )
    }
    if (!this.deps.tts.ready || !this.deps.device.ready || this.active !== null || this.local.busy) {
      return reply(false, '设备未就绪或正在播放')
    }
    const id = randomUUID()
    this.deps.observe('demo', { type: 'submitted', id, text: request.text, emotion: request.emotion })
    void this.playLocal(
      id,
      request.text.normalize('NFKC').trim(),
      this.currentSettings.voice,
      request.emotion,
      true
    ).catch(error => {
      this.deps.metrics.faults.add('tts_sentence')
      this.deps.observe('demo', { type: 'error', id, message: String(error) })
    })
    return reply(true, '已提交', id)
  }

  close(): void {
    this.closed = true
    if (this.pendingTimer !== null) clearTimeout(this.pendingTimer)
    this.pendingTimer = null
    this.clearIdleTimer()
    this.queue.clear('operator')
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
