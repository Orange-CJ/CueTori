import { randomUUID } from 'node:crypto'
import { initial } from '../contracts/index'
import type {
  MemoryOp,
  EmotionTag,
  Mood,
  OperatorDiagnostics,
  OperatorStatus,
  PaidOutcome,
  QueueAction,
  Payload,
  ServerPayloads,
  Settings,
} from '../contracts/index'
import { LiveReply } from './turn/LiveReply'
import { LocalSpeech } from './turn/LocalSpeech'
import type { ActiveTurn, TurnDeps, TurnSettings, PlaybackHost } from './turn/types'
import { PlaybackSession, prepareDeviceStop, type PlaybackStream } from './PlaybackSession'
import { Window, type PrepareWindow, type WindowBatch } from './Window'
import { priority, type Decision, type PendingReply, type Selection } from './ReplyCandidates'
import { ReplyQueue, type QueueChange, type QueueHandoff } from './ReplyQueue'
import { errorMessage, normalizeEventId, notify, notifyTrace, type Submit } from './types'

const ROOM_PREEMPT_COOLDOWN_MS = 8_000
const VIEWER_PREEMPT_COOLDOWN_MS = 30_000

/** Owns admission, preemption and queue settlement across live replies, previews and demos. */
export class TurnCoordinator<Hub extends { publish: Submit } = { publish: Submit }> {
  protected hub!: Hub
  private window!: Window
  private queue!: ReplyQueue
  private lastPriorityInterrupt = -Infinity
  private viewerPriorityInterrupts = new Map<string, number>()
  private active: ActiveTurn | null = null
  private activeRun: Promise<void> | null = null
  private readonly local: LocalSpeech
  private mutedUntil = 0
  private completionAuthBlocked = false
  private filler: PlaybackStream | null = null
  private releaseHold?: () => void
  private pendingCutoff: Promise<boolean> | null = null
  private pendingWake?: { timer: ReturnType<typeof setTimeout>; backoff: boolean }
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false
  private lastActivityAt = performance.now()
  private idleTopicIndex = 0
  private mood: Mood
  private moodAt = performance.now()
  private readonly live: LiveReply
  protected readonly deps: TurnDeps

  constructor(input: TurnDeps, private readonly state: TurnSettings) {
    const deps: TurnDeps = {
      ...input,
      observe: (source, event) => notify('turn.observe.' + source, () => input.observe(source, event)),
    }
    this.deps = deps
    this.mood = { ...state.settings.mood_baseline }
    const playback: PlaybackHost = {
      emit: (event, audience) => this.emit(event, audience),
      emitSpeakDone: result => this.emitSpeakDone(result),
      getMood: priority => this.getMood(priority),
    }
    this.local = new LocalSpeech(deps, state, {
      ...playback,
      takeFiller: () => {
        const stop = this.prepareFillerStop(this.filler?.id, 'operator')
        return { previousStop: this.pendingCutoff, stop }
      },
      publishStatus: () => this.publishOperatorStatus(),
      settled: () => {
        this.lastActivityAt = performance.now()
        this.window?.changed?.()
        this.scheduleNextPending()
      },
    })
    this.live = new LiveReply(deps, state, {
      ...playback,
      openCompletion: (...args) => {
        if (this.completionAuthBlocked || performance.now() < this.mutedUntil) return
        const engine = deps.completion.open(...args)
        if (!engine && !deps.replyProvider) deps.metrics.faults.add('llm_http')
        return engine
      },
      refreshInputs: turn => {
        const peers = this.queue.refreshPeers(turn.decision)
        if (deps.context.isEventRevoked(turn.decision.selected.id)) this.revokeActive(turn)
        return peers
      },
      authFailed: () => {
        this.completionAuthBlocked = true
        if (this.llmAuthBlocked) {
          this.queue.clear('llm_auth')
          this.clearPendingTimer()
        }
      },
      backoff: until => { this.mutedUntil = until },
      canRetryPaid: () => !this.shuttingDown && !this.llmAuthBlocked,
      hasFiller: id => this.filler?.id === id,
      settled: (turn, outcome) => this.settle(turn, outcome),
    })
  }

  private get pending(): PendingReply | null { return this.queue.head }

  attach(hub: Hub): Window {
    if (this.window || this.closed) throw new Error('Turn coordinator already attached or closed')
    const { metrics, context, device } = this.deps
    const window = new Window(metrics, this.schedule, this.canTriggerFiller, context.isEventRevoked, this.deps.beforeEvent)
    this.hub = hub
    this.window = window
    this.queue = new ReplyQueue(metrics, window.inputs, window.viewers, context.isEventRevoked)
    const currentPlayback = (id: string) => {
      const playback = this.active?.playback ?? this.local.playback
      return playback?.id === id ? playback : undefined
    }
    device?.bindPlayback?.(
      (id, ts, index) => {
        const playback = currentPlayback(id)
        if (playback && playback.firstPcm !== null && playback.played(ts, index))
          this.local.publishDemoCaption(playback)
      },
      (id, at) => currentPlayback(id)?.limitPlayout(at),
    )
    this.window.onActivity(this.noteViewerActivity, () => this.resetIdleTimer(), (event, reason, reports) => {
      if (priority(event) < 3) return
      this.queue.recordReceipt(event, reason, reports)
      if (reason === 'filtered' || reason === 'expired') return () => this.publishOperatorStatus()
    })
    return window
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
      notify('priority.rateLimited', () => this.deps.metrics.count('priority.interrupt_rate_limited'))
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
    return this.state.settings
  }

  protected memoryChanged(op: MemoryOp): void {
    this.live.invalidateProvider()
    if (!this.active?.promptSealed && this.active?.promptSources?.invalidatedBy(op)) this.invalidatePrompt()
  }

  protected settingsChanged(filterChanged: boolean, refreshPrompt: boolean): void {
    if (refreshPrompt) {
      this.live.invalidateProvider()
      this.lastActivityAt = performance.now()
      this.resetIdleTimer()
    }
    if (filterChanged) this.publishOperatorStatus()
  }

  // Copy only the current reply's receipts. A consumer cannot alter the playback or the queue.
  get replyPlayback() {
    if (!this.active) return null
    const { decision, playback } = this.active
    return {
      eventId: decision.selected.id, accepted: playback.firstAccepted !== null,
      starts: new Map(playback.startedSegments()),
    }
  }

  get pendingCount(): number {
    return this.queue?.count ?? 0
  }

  // Only a single-provider setup can permanently reject every queued decision.
  private get llmAuthBlocked(): boolean {
    return this.completionAuthBlocked && !this.deps.replyProvider
  }

  private get hasReplySource(): boolean {
    return !!this.deps.replyProvider || this.deps.completion.ready
  }

  private get resumeAt(): number {
    const provider = this.deps.replyProvider
    if (provider?.ready) return 0
    // With no default route, only provider recovery or the queue expiry can make progress.
    if (this.completionAuthBlocked || (provider && !this.deps.completion.ready)) return Infinity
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
    if (resumeAt === Infinity) return this.completionAuthBlocked ? 'auth_failed' : 'no_key'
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
    this.emit({ type: 'speak_done', ...result })
  }

  emit = (event: Payload<ServerPayloads>, audience: 'stage' | 'operator' | 'all' = 'all'): void => {
    notify('turn.' + event.type, () => this.hub.publish(event, audience))
    this.deps.observe('hub', { ...event })
  }

  canTriggerFiller = (id: string): boolean => {
    if (this.filler || this.pendingCutoff || this.admission('filler', performance.now(), id) !== 'start') return false
    const playback = this.active?.playback
    // A turn taking over a previous stop must not open another filler ahead of its PCM.
    if (playback && (!playback.canCutoff || playback.firstPcm !== null || playback.cutoffResult)) return false
    // The window can start a filler before the turn, or a slow model can start it mid-turn.
    // Claim it before the device publishes its synchronous notification.
    const stream: PlaybackStream = playback?.stream ?? { id }
    stream.generation = this.deps.device.generation
    this.filler = stream
    let triggered = false
    try {
      triggered = this.deps.device.filler(id)
      return triggered
    } catch (error) {
      // An optional filler must not strand an admitted input before its window is armed.
      console.error('device.filler', errorMessage(error))
      return false
    } finally {
      if (!triggered && this.filler === stream) {
        this.filler = null
        stream.generation = undefined
      }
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
      if (turn.abort.signal.aborted) return turn.modelAbort.abort()
      if (this.filler === turn.playback.stream) this.filler = null
      // Reserve the stop before a provider's abort handler can request a model change.
      void turn.playback.cutoff(turn.abort)
      turn.modelAbort.abort()
      if (turn.playback.isReleased) return
      if (reason === 'operator' && !turn.revoked)
        notifyTrace(this.deps.metrics.traces, turn.decision.selected, reason)
      this.emit({ type: 'BARGE_IN', id: turn.decision.id, reason })
      return
    }
    if (reason === 'operator' && this.filler) this.stopFiller(this.filler.id, reason)
  }

  // Publish the stop result before calling the device. A local takeover also
  // claims its slot before dispatch, so a synchronous callback sees both IDs.
  private prepareFillerStop(id: string | undefined, reason: 'priority' | 'operator') {
    const stream = this.filler
    if (!stream || stream.id !== id) return
    this.filler = null
    this.window.detachFiller(id)
    const { result, send } = prepareDeviceStop(this.deps.device, stream, this.deps.onUnconfirmedStop)
    const cutoff = result.finally(() => {
      if (this.pendingCutoff === cutoff) this.pendingCutoff = null
    })
    this.pendingCutoff = cutoff
    return () => {
      send()
      this.emit({ type: 'BARGE_IN', id, reason })
    }
  }

  private stopFiller(id: string, reason: 'priority' | 'operator'): void {
    this.prepareFillerStop(id, reason)?.()
  }

  protected async operatorInterrupt(clear: boolean): Promise<void> {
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

  // Only the caller that stopped the current turn can release this hold.
  async holdSpeech(): Promise<() => void> {
    if (this.shuttingDown || this.speechHeld) throw Error('Speech hold unavailable')
    const { device } = this.deps
    const cutting = this.active || this.local.busy || this.filler || this.pendingCutoff
    const generation = device.generation
    const paused = this.queue.paused
    const release = () => {
      if (this.releaseHold !== release) return
      this.releaseHold = undefined
      if (this.shuttingDown) return
      this.queue.setPaused(paused)
      if (!paused) this.window.changed()
      this.lastActivityAt = performance.now()
      this.scheduleNextPending()
    }
    this.releaseHold = release
    this.queue.setPaused(true)
    this.clearIdleTimer()
    try {
      const stopped = await this.waitForStop(this.activeRun, this.local.activeRun, this.operatorInterrupt(false))
      if (!stopped) throw Error('Playback cutoff was not acknowledged')
      if (this.shuttingDown) throw Error('Speech hold unavailable')
      if (cutting && (!device.ready || device.generation !== generation)) throw Error('Audio device changed during cutoff')
      return release
    } catch (error) {
      release()
      throw error
    }
  }

  // Decide before taking a queued item, detaching a filler or changing the idle topic.
  private admission(trigger: 'window' | 'pending' | 'manual' | 'idle' | 'filler', now: number, fillerId?: string) {
    if (this.shuttingDown) return 'shutdown'
    if (this.llmAuthBlocked) return 'llm_auth'
    // Pending work still needs the pause and route checks before it can challenge a live turn.
    if (this.local.busy || (this.active && trigger !== 'pending' &&
        (trigger !== 'filler' || this.active.decision.id !== fillerId))) return 'busy'
    if (this.speechHeld || (this.queue.paused && trigger !== 'manual')) return 'paused'
    if (trigger !== 'pending' && trigger !== 'manual' && this.pending) return 'pending'
    if (trigger === 'idle' && (!this.hub || !this.window || this.window.hasCandidates)) return 'viewer'
    if (trigger !== 'pending' && trigger !== 'window' && !this.hasReplySource) return 'no_key'
    if (now < this.resumeAt) return 'backoff'
    return trigger === 'pending' && this.active ? 'occupied' : 'start'
  }

  protected controlQueue(action: QueueAction): string | null {
    if (this.speechHeld && (action.op === 'reply' || !('id' in action)))
      return '播报已暂停，请先完成当前操作。'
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
    this.startRun(idleDecision, () => notify('idle.triggered', () => this.deps.metrics.count('idle.triggered')))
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

  private schedule = (batch: WindowBatch, revoked?: Set<string>) => {
    const now = batch.decidedAt
    const activeUid = this.active?.decision.selected.uid
    const selection = this.window.viewers.at(now, activeUid)
    const gate = this.admission('pending', now)
    const mode = gate === 'start' || gate === 'llm_auth' || gate === 'shutdown' ? gate : 'wait'
    const plan = this.queue.prepare(batch, mode, selection, revoked, this.state.discussionStartedAt)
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
      notify('turn.error', () => this.deps.metrics.count('turn.error'))
      const message = errorMessage(error)
      console.error(JSON.stringify({ type: 'turn.error', id: decision.id, message }))
      this.deps.observe('turn', { type: 'error', id: decision.id, message })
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
    const result = this.queue.advance(selection, gate === 'start', change, this.state.discussionStartedAt)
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

  protected get shuttingDown(): boolean {
    return this.closed || this.deps.shutdownSignal.aborted
  }

  protected tryLocal(id: string, text: string, voice: string, emotion: EmotionTag, demo: boolean): Promise<boolean> | null {
    if (this.shuttingDown || this.speechHeld || this.active || this.local.busy ||
        id === this.filler?.id || !this.deps.tts.ready || !this.deps.device.ready || !this.deps.voices.includes(voice)) return null
    return this.local.play(id, text, voice, emotion, demo)
  }

  playLocal(id: string, text: string, voice: string, emotion: EmotionTag, demo = false): Promise<boolean> {
    return this.tryLocal(id, text, voice, emotion, demo) ?? Promise.resolve(false)
  }

  private run(decision: Decision, onClaim?: () => void): Promise<void> {
    const abort = new AbortController()
    const stream = this.filler?.id === decision.id ? this.filler : decision.id
    const playback = new PlaybackSession(stream, this.deps.device, this.pendingCutoff, () => {
      // Cutoff suppresses the device's speech_end. Keep captions alive until speak_done.
      if (!abort.signal.aborted) return this.emit({ type: 'speech_end', id: decision.id, ts: Date.now() })
    }, this.deps.metrics.traces, this.deps.onUnconfirmedStop)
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
    if (this.filler === turn.playback.stream) this.filler = null
    this.active = null
    this.window?.changed?.()
    this.lastActivityAt = performance.now()
    if (outcome === 'retry') {
      this.scheduleNextPending({ op: 'retry', decision }, this.lastActivityAt)
    } else {
      this.queue.settle(decision, outcome, turn.revoked)
      this.scheduleNextPending()
    }
    if (decision.kind === 'paid' && this.deps.metrics.paidFact) notify('turn.paid', async () => {
      const { playback } = turn
      // Only a confirmed segment is positive evidence. A stop can include a prior filler.
      const started = playback.startedSegments().next().done ? null : true
      const stop = playback.cutoffResult
      const cut = !stop ? 'none' : await stop ? 'confirmed' : 'unconfirmed'
      return this.deps.metrics.paidFact?.({
        type: 'attempt', source: decision.selected.source, keys: this.window.inputs.memberIds(decision.selected),
        turn: decision.id, retry: outcome === 'retry', accepted: playback.firstAccepted !== null,
        started, ended: playback.ended, cut,
      })
    })
  }

  protected get localId() { return this.local.id }
  protected get busy() { return this.local.busy || this.active !== null }
  protected get speechHeld() { return this.releaseHold !== undefined }

  protected stopDemo(id: string): Promise<boolean> | null {
    if (this.local.demoId !== id) return null
    const target = this.local.activeRun
    this.interrupt('operator')
    return this.waitForStop(target)
  }

  protected interruptAll(): Promise<boolean> {
    const target = this.local.activeRun ?? this.activeRun
    return this.waitForStop(target, this.operatorInterrupt(true))
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.deps.context.stopSummaries()
    this.clearPendingTimer()
    this.clearIdleTimer()
    this.queue?.clear('operator')
    this.window?.discard?.()
    this.interrupt('operator')
  }

  async waitForActiveTurn(timeoutMs = 2000): Promise<boolean> {
    if (!this.activeRun && !this.local.activeRun && !this.pendingCutoff) return true
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        this.waitForStop(this.activeRun, this.local.activeRun),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs) }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
}
