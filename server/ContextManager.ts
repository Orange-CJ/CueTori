import { restoreEventId } from '../contracts/chatIdentity'
import { initial } from '../contracts/index'
import type {
  MemoryChatPair,
  MemoryCounts,
  MemoryDirtyPayload,
  MemoryOp,
  MemorySnapshotPayload,
  Settings,
  WorldEvent,
} from '../contracts/index'
import type { ChatPair, Prompt } from './types'
import { clip, errorMessage, isRecord, normalizeEventId, notify, SummaryAuthError, SummaryUnavailable, viewerKind } from './types'
import { formatSummary, layeredLimit, legacySummaryLimit, parseSummary, summarySections, validSummary } from '../contracts/summary'
import { SummaryFormatError } from './Summary'
import { summaryBatch } from './SummaryFilter'
import { assemblePrompt, replyForModel, type LiveTurn, type PromptOptions, type PromptSources } from './memory/prompt'
import { ViewerProfiles, type PersistedProfile } from './memory/ViewerProfiles'

export type { PromptSources } from './memory/prompt'

function restoreSummary(text: string): string {
  const parts = parseSummary(text.trimStart().replaceAll('\r\n', '\n'))
  if (!parts) return clip(text.trimStart(), legacySummaryLimit).trimEnd()
  const repaired: string[] = []
  for (const { key, limit } of summarySections) {
    let body = clip(parts[key], limit)
    for (const { label } of summarySections) body = body.replaceAll('【' + label + '】', '［' + label + '］')
    if (body !== parts[key]) repaired.push(key)
    parts[key] = body
  }
  if (repaired.length) console.warn(JSON.stringify({ type: 'summary.repaired', sections: repaired }))
  return formatSummary(parts).trimEnd()
}
const maxSummaryEventIds = 1024
const maxSummaryBatchFailures = 3
const maxRevokedEventIds = 2048

interface ViewerProfileOptions {
  enabled: boolean
  ttlDays: number
  persistHistory?: boolean
}

export interface PersistedMemory {
  schemaVersion: 1
  summary: string
  profiles: Record<string, PersistedProfile>
  profileOrder?: string[]
  revokedEventIds?: string[]
  history?: ChatPair[]
  pendingSummary?: ChatPair[]
  summaryRetry?: { ids: string[]; failures: number }
  summarizedEventIds?: string[]
}
export class ContextManager {
  private history: ChatPair[] = []
  // These peers were never selected. They must not enter saved history, profiles or summaries.
  private liveTurns = new WeakMap<ChatPair, LiveTurn>()
  private discussionRevision = 0
  private pending: ChatPair[] = []
  private readonly profiles: ViewerProfiles
  // Keep only source IDs for live conversation keys, never the prompt or its edit callback.
  private sessions?: WeakMap<object, Pick<PromptSources, 'events' | 'unattributedSummary'>>
  private readonly revocations = new Map<string, { state: 'submitting' | 'retry' | 'pending' | 'saved' }>()
  private summary = ''
  private summarizedEventIds = new Set<string>()
  private hasUnattributedSummary = false
  private activeBatch: ChatPair[] | null = null
  private activeBatchFailures = 0
  private summaryRetryAt = 0
  private summaryRetryTimer: NodeJS.Timeout | undefined
  private summaryRequest: AbortController | null = null
  private summaryPaused = false
  private memoryVersion = 0
  droppedSummaryPairs = 0
  constructor(
    private summarize: ((old: string, batch: readonly ChatPair[], signal: AbortSignal, compact?: boolean) => Promise<string>) | null,
    private readonly onDirty?: (state: PersistedMemory, onSaved: () => void) => void,
    private readonly viewerProfiles: ViewerProfileOptions = { enabled: false, ttlDays: initial.viewerProfileTtlDays },
    private readonly shutdownSignal?: AbortSignal,
    private readonly onChange: (dirty: MemoryDirtyPayload) => void = () => {}
  ) {
    this.profiles = new ViewerProfiles(viewerProfiles)
    if (shutdownSignal?.aborted) this.stopSummaries()
    else shutdownSignal?.addEventListener('abort', this.stopSummaries, { once: true })
  }

  // A supplied context may not share the coordinator's shutdown signal.
  readonly stopSummaries = (): void => {
    this.shutdownSignal?.removeEventListener('abort', this.stopSummaries)
    this.summarize = null
    this.clearSummaryRetry()
    this.summaryRequest?.abort()
  }

  private clearSummaryRetry(): void {
    clearTimeout(this.summaryRetryTimer)
    this.summaryRetryTimer = undefined
    this.summaryRetryAt = 0
  }

  private notifyChange(): void {
    this.memoryVersion++
    notify('memory.dirty', () => this.onChange(this.getDirtyPayload()))
  }

  get hasWriter(): boolean { return this.onDirty !== undefined }

  private persist(background?: 'commit' | 'revocation' | 'summary'): void {
    // Only records included in this snapshot can be confirmed, even after key reuse.
    const snapshot = this.exportState()
    const pending = [...this.revocations.values()].filter(mark => mark.state !== 'saved')
    const schedule = () => {
      // Reserve retries before entering the writer, just as revoke reserves new targets.
      for (const mark of pending) if (mark.state === 'retry') mark.state = 'submitting'
      try {
        const result: unknown = this.onDirty?.(snapshot, () => {
          for (const mark of pending) mark.state = 'saved'
        })
        // Scheduling is synchronous. Only onSaved confirms a completed write.
        if (result != null && typeof (result as PromiseLike<unknown>).then === 'function') {
          notify('memory.schedule.async', () => result)
          throw Error('Memory schedule must be synchronous')
        }
        for (const mark of pending) if (mark.state !== 'saved') mark.state = 'pending'
      } catch (error) {
        // A nested full snapshot may already have accepted or confirmed these records.
        for (const mark of pending) if (mark.state === 'submitting') mark.state = 'retry'
        throw error
      }
    }
    if (background) notify('memory.' + background + '.schedule', schedule)
    else schedule()
  }

  private edited(message: string, changed = true) {
    // The edit already took effect. Invalidate prompts and publish it even if scheduling failed.
    let writeError: Error | undefined
    try { this.persist() } catch (cause) {
      writeError = new Error('memory schedule failed', { cause })
    }
    if (changed) this.notifyChange()
    return { ok: true, message, writeError }
  }

  get viewerProfilesEnabled(): boolean {
    return this.viewerProfiles.enabled
  }

  setViewerProfilesEnabled(enabled: boolean): void {
    if (this.viewerProfiles.enabled === enabled) return
    this.viewerProfiles.enabled = enabled
    this.notifyChange()
  }

  getCounts(now = Date.now()): MemoryCounts {
    return {
      historyCount: this.history.length,
      historyLimit: initial.contextTurns,
      pendingCount: this.pending.length,
      activeBatchCount: this.activeBatch?.length ?? 0,
      summaryBatchSize: initial.summaryBatch,
      summaryChars: Array.from(this.summary).length,
      summaryLimit: parseSummary(this.summary) ? layeredLimit : legacySummaryLimit,
      summarizing: this.summaryRequest !== null,
      summaryFailures: this.activeBatchFailures,
      droppedSummaryPairs: this.droppedSummaryPairs,
      profileCount: this.profiles.count(now),
      profileLimit: initial.profileLimit,
      revokedCount: this.revocations.size,
      revokedLimit: maxRevokedEventIds,
    }
  }

  getDirtyPayload(now = Date.now()): MemoryDirtyPayload {
    return {
      version: this.memoryVersion,
      counts: this.getCounts(now),
      viewerProfilesEnabled: this.viewerProfiles.enabled,
      viewerProfileTtlDays: this.viewerProfiles.ttlDays,
    }
  }

  getMemorySnapshot(now = Date.now()): MemorySnapshotPayload {
    const pairs: MemoryChatPair[] = [
      ...(this.activeBatch ?? []).map(item => ({ ...item, bucket: 'active_batch' as const })),
      ...this.pending.map(item => ({ ...item, bucket: 'pending' as const })),
      ...this.history.map(item => ({ ...item, bucket: 'history' as const })),
    ]
    return {
      ...this.getDirtyPayload(now),
      summary: this.summary,
      summarizedEventCount: this.summarizedEventIds.size,
      hasUnattributedSummary: this.hasUnattributedSummary,
      pairs,
      profiles: this.profiles.snapshot(now),
    }
  }

  private invalidateInFlightSummary(): void {
    this.summaryRequest?.abort()
    this.activeBatchFailures = 0
  }

  applyMemoryOp(command: MemoryOp): { ok: boolean; message: string; writeError?: Error } {
    const now = Date.now()
    switch (command.op) {
      case 'set_summary': {
        if (command.baseSummary !== this.summary) {
          return { ok: false, message: '摘要已变更，旧草稿未保存。请取消编辑后重新核对。' }
        }
        if (!validSummary(command.summary) || !validSummary(command.summary.trim())) {
          return { ok: false, message: '摘要格式错误或超过字数限制，原摘要未修改。' }
        }
        const next = command.summary.trim()
        // A previous edit may have changed memory without reaching the writer.
        if (next === this.summary) return this.edited('摘要未变更', false)
        this.invalidateInFlightSummary()
        this.summary = next
        this.summarizedEventIds.clear()
        this.hasUnattributedSummary = Boolean(next)
        return this.edited(next ? '长期摘要已更新' : '长期摘要已清空')
      }
      case 'clear_summary': {
        this.invalidateInFlightSummary()
        this.summary = ''
        this.summarizedEventIds.clear()
        this.hasUnattributedSummary = false
        return this.edited('长期摘要已清空')
      }
      case 'flush_summary': {
        if (!this.summarize) return { ok: false, message: '未配置 LLM 密钥，无法压缩摘要' }
        if (this.summaryRequest) return { ok: false, message: '摘要正在压缩中，请稍候' }
        if (this.activeBatch === null && this.pending.length === 0) {
          return { ok: false, message: '暂无待压缩对话' }
        }
        if (this.activeBatch === null) {
          this.activeBatch = this.pending.splice(0, Math.min(this.pending.length, initial.summaryBatch))
          this.activeBatchFailures = 0
        }
        this.clearSummaryRetry()
        this.summaryPaused = false
        this.notifyChange()
        void this.drain()
        return { ok: true, message: '已触发摘要压缩' }
      }
      case 'delete_pair': {
        const idxHistory = this.history.findIndex(item => item.id === command.id)
        if (idxHistory !== -1) {
          this.history.splice(idxHistory, 1)
          return this.edited('已删除该轮对话记忆')
        }
        const idxPending = this.pending.findIndex(item => item.id === command.id)
        if (idxPending !== -1) {
          this.pending.splice(idxPending, 1)
          return this.edited('已删除该轮待压缩对话')
        }
        if (this.activeBatch !== null) {
          if (this.activeBatch.some(item => item.id === command.id)) {
            const remaining = this.activeBatch.filter(item => item.id !== command.id)
            this.activeBatch = remaining.length > 0 ? remaining : null
            this.invalidateInFlightSummary()
            const result = this.edited('已删除压缩批次中的该轮对话')
            void this.drain()
            return result
          }
        }
        return { ok: false, message: '未找到对应对话记录' }
      }
      case 'clear_history': {
        this.invalidateInFlightSummary()
        this.history = []
        this.pending = []
        this.activeBatch = null
        this.summaryPaused = false
        this.clearSummaryRetry()
        return this.edited('已清空短期对话与待摘要队列')
      }
      case 'add_trait':
      case 'delete_trait':
      case 'delete_profile':
      case 'clear_profiles': {
        const result = this.profiles.apply(command, now)
        return result.ok ? this.edited(result.message) : result
      }
      case 'reset_all': {
        this.invalidateInFlightSummary()
        this.history = []
        this.pending = []
        this.activeBatch = null
        this.summaryPaused = false
        this.clearSummaryRetry()
        this.summary = ''
        this.summarizedEventIds.clear()
        this.hasUnattributedSummary = false
        this.profiles.clear()
        return this.edited('已全量重置对话、摘要与观众画像')
      }
    }
  }

  exportState(): PersistedMemory {
    return {
      schemaVersion: 1,
      summary: this.summary,
      ...this.profiles.exportState(),
      ...(this.revocations.size > 0 ? { revokedEventIds: [...this.revocations.keys()] } : {}),
      ...(!this.hasUnattributedSummary && this.summarizedEventIds.size > 0
        ? { summarizedEventIds: [...this.summarizedEventIds] }
        : {}),
      ...(this.viewerProfiles.persistHistory
        ? {
            history: this.history.map(item => ({ ...item })),
            pendingSummary: [...(this.activeBatch ?? []), ...this.pending].map(item => ({ ...item })),
            ...(this.activeBatch && this.activeBatchFailures > 0
              ? { summaryRetry: { ids: this.activeBatch.map(pair => pair.id), failures: this.activeBatchFailures } }
              : {}),
          }
        : {}),
    }
  }
  private restoreSummaryEventIds(raw: unknown): void {
    this.summarizedEventIds.clear()
    this.hasUnattributedSummary = Boolean(this.summary)
    if (!this.summary || !Array.isArray(raw) || raw.length === 0 || raw.length > maxSummaryEventIds) return
    if (!raw.every((id): id is string => typeof id === 'string' && id.length > 0)) return
    this.summarizedEventIds = new Set(raw.map(id => normalizeEventId(restoreEventId(id))))
    this.hasUnattributedSummary = false
  }
  private restorePairs(rows: unknown[], limit: number): ChatPair[] {
    const restored: ChatPair[] = []
    for (const item of rows) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
      const row = item as Record<string, unknown>
      if (
        typeof row.id !== 'string' ||
        !row.id ||
        typeof row.ask !== 'string' ||
        typeof row.said !== 'string' ||
        (row.ending !== 'done' && row.ending !== 'truncated' && row.ending !== 'interrupted')
      )
        continue
      const { delivery, captionChars, kind } = row
      if (delivery === undefined) {
        if (!row.said.trim() || captionChars !== undefined) continue
      } else {
        if (delivery !== 'spoken' && delivery !== 'partial' && delivery !== 'caption_only' && delivery !== 'unconfirmed') continue
        if (typeof captionChars !== 'number' || !Number.isSafeInteger(captionChars) ||
          captionChars < 1 || captionChars > initial.maxReplyChars) continue
        if (row.ending === 'done' && delivery !== 'spoken') continue
        if (delivery === 'spoken' || delivery === 'partial' ? !row.said.trim() : row.said !== '') continue
      }
      const eventId = typeof row.eventId === 'string' && row.eventId ? normalizeEventId(restoreEventId(row.eventId)) : undefined
      if (eventId && this.isEventRevoked(eventId)) continue
      restored.push({
        id: row.id,
        ...(kind === 'chat' || kind === 'gift' || kind === 'guard' || kind === 'sc' || kind === 'idle' ? { kind } : {}),
        ...(eventId !== undefined ? { eventId } : {}),
        ask: clip(row.ask, 256),
        ...(typeof row.nickname === 'string' && row.nickname ? { nickname: clip(row.nickname, 32) } : {}),
        said: clip(row.said, 384),
        ...(delivery !== undefined ? { delivery, captionChars: Number(captionChars) } : {}),
        ending: row.ending,
      })
    }
    return restored.slice(-limit)
  }
  importState(raw: unknown, options: { autoDrain?: boolean } = {}): void {
    this.summaryPaused = options.autoDrain === false
    if (!isRecord(raw) || raw.schemaVersion !== 1) {
      if (!this.summaryPaused) void this.drain()
      return
    }
    const data = raw
    if (Array.isArray(data.revokedEventIds)) {
      const restored = new Set<string>()
      const available = maxRevokedEventIds - this.revocations.size
      for (let i = data.revokedEventIds.length - 1; i >= 0 && restored.size < available; i--) {
        const rawId = data.revokedEventIds[i]
        if (typeof rawId !== 'string' || !rawId) continue
        const id = normalizeEventId(restoreEventId(rawId))
        if (!this.revocations.has(id)) restored.add(id)
      }
      for (const id of [...restored].reverse()) this.revocations.set(id, { state: 'saved' })
    }
    if (typeof data.summary === 'string') {
      this.summary = restoreSummary(data.summary)
      this.restoreSummaryEventIds(data.summarizedEventIds)
    } else if (Array.isArray(data.summarizedEventIds) && this.summary && !this.hasUnattributedSummary) {
      this.restoreSummaryEventIds(data.summarizedEventIds)
    }
    if ([...this.summarizedEventIds].some(id => this.isEventRevoked(id))) {
      this.summary = ''
      this.summarizedEventIds.clear()
      this.hasUnattributedSummary = false
    }
    if (Array.isArray(data.history)) {
      this.history = this.restorePairs(data.history, initial.contextTurns)
    }
    if (Array.isArray(data.pendingSummary)) {
      this.invalidateInFlightSummary()
      this.activeBatch = null
      this.pending = this.restorePairs(data.pendingSummary, initial.summaryBatch * 3)
      this.clearSummaryRetry()
      const retry = data.summaryRetry
      if (retry && typeof retry === 'object' && 'ids' in retry && 'failures' in retry &&
          Array.isArray(retry.ids) && retry.ids.length > 0 && retry.ids.length <= initial.summaryBatch &&
          retry.ids.every((id, i) => typeof id === 'string' && id === this.pending[i]?.id) &&
          typeof retry.failures === 'number' && Number.isInteger(retry.failures) &&
          retry.failures > 0 && retry.failures < maxSummaryBatchFailures) {
        // A manual flush can seal a partial batch. Newer pairs have their own retry budget.
        this.activeBatch = this.pending.splice(0, retry.ids.length)
        this.activeBatchFailures = retry.failures
      } else if (this.pending.length >= initial.summaryBatch) {
        this.activeBatch = this.pending.splice(0, initial.summaryBatch)
      }
    }
    this.profiles.restore(data, this.isEventRevoked)
    this.notifyChange()
    if (!this.summaryPaused) void this.drain()
  }
  resetDiscussion(revision: number): void {
    // Deleting a warm-up or an intervening chat must never undo a topic boundary.
    this.liveTurns = new WeakMap()
    this.discussionRevision = revision
  }

  clearPromptSessions(): void { this.sessions = undefined }

  attachPromptSession(session: object, reused: boolean, prompt: PromptSources, selectedId: string): PromptSources | undefined {
    const prior = this.sessions?.get(session)
    if (reused && !prior) return
    const events = new Set(prior?.events)
    for (const id of prompt.events) events.add(id)
    events.add(normalizeEventId(selectedId))
    const sources = { events, unattributedSummary: prompt.unattributedSummary || !!prior?.unattributedSummary }
    this.sessions ??= new WeakMap()
    this.sessions.set(session, sources)
    return { ...prompt, ...sources }
  }

  assemble(
    selected: WorldEvent, others: readonly WorldEvent[], settings: Readonly<Settings>, options?: PromptOptions,
  ): Prompt {
    return assemblePrompt({
      history: this.history, liveTurns: this.liveTurns, profiles: this.profiles,
      getSummary: () => this.summary, summarizedEventIds: this.summarizedEventIds,
      hasUnattributedSummary: this.hasUnattributedSummary,
    }, selected, others, settings, options)
  }

  commit(pair: ChatPair, viewerUid: string | null = null,
    live?: { settings: Readonly<Settings>; others: readonly WorldEvent[]; selectedInDiscussion?: boolean }): void {
    if (!pair.said.trim() && pair.delivery !== 'caption_only' && pair.delivery !== 'unconfirmed') return
    if (pair.eventId && this.isEventRevoked(pair.eventId)) return
    const eventId = pair.eventId ? normalizeEventId(pair.eventId) : null
    const saved = {
      ...pair,
      ...(eventId !== null ? { eventId } : {}),
      ask: clip(pair.ask, 256),
      said: clip(pair.said, 384),
    }
    this.history.push(saved)
    if (live && live.settings.revision >= this.discussionRevision && pair.ending === 'done' && pair.delivery === 'spoken') {
      if (pair.kind === 'idle') this.resetDiscussion(live.settings.revision)
      else this.liveTurns.set(saved, {
        at: Date.now(), topic: live.settings.streamTopic, activity: live.settings.streamActivity,
        includesReply: live.selectedInDiscussion ?? true,
        questions: live.others
          .filter(e => viewerKind(e) === 'chat' && /[?？吗呢]\s*$/u.test(e.text) && !this.isEventRevoked(e.id))
          .map(e => ({ id: normalizeEventId(e.id), text: e.text })),
      })
    }
    if (this.history.length > initial.contextTurns) this.pending.push(this.history.shift()!)
    if (this.summaryPaused && this.activeBatch === null && this.pending.length >= initial.summaryBatch) {
      this.activeBatch = this.pending.splice(0, initial.summaryBatch)
    }
    while (this.pending.length > initial.summaryBatch * 2) {
      this.pending.shift()
      this.droppedSummaryPairs++
    }
    const recordViewer = this.viewerProfiles.enabled && pair.ending === 'done' && viewerUid !== null
    if (recordViewer) this.profiles.record(viewerUid, pair.ask, eventId)
    if (recordViewer || this.viewerProfiles.persistHistory) this.persist('commit')
    this.notifyChange()
    void this.drain()
  }

  revocationStatus(id: string): 'pending' | 'saved' | undefined {
    const mark = this.revocations.get(normalizeEventId(id))
    return mark && (mark.state === 'saved' ? 'saved' : 'pending')
  }

  isEventRevoked = (id: string): boolean => this.revocationStatus(id) !== undefined

  revoke(eventIds: Iterable<string>) {
    const targets = new Set<string>()
    for (const id of eventIds) if (id) targets.add(normalizeEventId(id))

    // Reserve existing targets for the entire batch. Scan the eviction order at most once.
    const evictable: string[] = []
    if (this.revocations.size + targets.size > maxRevokedEventIds) {
      for (const [id, mark] of this.revocations)
        if (mark.state === 'saved' && !targets.has(id)) evictable.push(id)
    }
    let next = 0
    let needsSave = false
    let retry = false
    const added = new Set<string>()
    const rejected = new Set<string>()
    for (const id of targets) {
      const known = this.revocations.get(id)
      if (known) {
        this.revocations.delete(id)
        this.revocations.set(id, known)
        needsSave ||= known.state !== 'saved'
        retry ||= known.state === 'retry'
        continue
      }
      if (this.revocations.size === maxRevokedEventIds) {
        const oldest = evictable[next++]
        if (oldest === undefined) {
          rejected.add(id)
          continue
        }
        this.revocations.delete(oldest)
      }
      this.revocations.set(id, { state: 'submitting' })
      added.add(id)
      needsSave = true
    }
    const removed = added.size ? this.removeRevoked(added) : 0
    if (added.size || retry) this.persist('revocation')
    if (added.size) this.notifyChange()
    return { added, rejected, needsSave, removed }
  }

  private removeRevoked(normalizedIds: ReadonlySet<string>): number {
    // Abort and memory change listeners can synchronously start the next prompt.
    this.clearPromptSessions()
    const keep = (item: ChatPair) => item.eventId === undefined || !normalizedIds.has(item.eventId)
    const before = this.history.length + this.pending.length
    this.history = this.history.filter(keep)
    for (const pair of this.history) {
      const live = this.liveTurns.get(pair)
      if (live) live.questions = live.questions.filter(q => !normalizedIds.has(q.id))
    }
    this.pending = this.pending.filter(keep)
    let removed = before - (this.history.length + this.pending.length)

    removed += this.profiles.revoke(normalizedIds)

    const summaryCleared = Boolean(this.summary) && (
      this.hasUnattributedSummary || [...normalizedIds].some(id => this.summarizedEventIds.has(id))
    )
    if (summaryCleared) {
      this.summary = ''
      this.summarizedEventIds.clear()
      this.hasUnattributedSummary = false
      removed++
    }

    if (this.activeBatch !== null) {
      const cleanBatch = this.activeBatch.filter(keep)
      const removedFromActive = this.activeBatch.length - cleanBatch.length
      if (removedFromActive > 0 || summaryCleared) {
        removed += removedFromActive
        const requeued = [...cleanBatch, ...this.pending]
        this.activeBatch = requeued.length >= initial.summaryBatch ? requeued.splice(0, initial.summaryBatch) : null
        this.pending = requeued
        // An abort listener can synchronously withdraw another member of this batch.
        this.invalidateInFlightSummary()
        void this.drain()
      }
    }

    return removed
  }

  resumePendingSummary(): void {
    this.summaryPaused = false
    void this.drain()
  }
  private async drain(): Promise<void> {
    if (!this.summarize || performance.now() < this.summaryRetryAt) return
    if (this.summaryPaused || this.shutdownSignal?.aborted || this.summaryRequest || (this.activeBatch === null && this.pending.length < initial.summaryBatch)) return
    this.clearSummaryRetry()
    if (this.activeBatch === null) this.activeBatchFailures = 0
    const batch = this.activeBatch ?? this.pending.splice(0, initial.summaryBatch)
    // Apply trusted delivery markers after filtering the conversation itself.
    const forModel = summaryBatch(batch).map(pair => ({ ...pair, said: replyForModel(pair) }))
    if (!forModel.length) {
      this.activeBatch = null
      this.activeBatchFailures = 0
      this.persist('summary')
      this.notifyChange()
      void this.drain()
      return
    }
    const request = new AbortController()
    this.activeBatch = batch
    this.summaryRequest = request
    this.notifyChange()
    let text: string | undefined
    try {
      request.signal.throwIfAborted()
      const old = this.summary
      let result: string
      try {
        result = (await this.summarize(old, forModel, request.signal)).trim()
        // A layered no-op is valid for idle chatter. A frozen legacy prefix needs a rewrite.
        if (!validSummary(result) || (!parseSummary(result) && result === old && Array.from(old).length >= 160)) {
          throw new SummaryFormatError()
        }
      } catch (error) {
        if (!(error instanceof SummaryFormatError)) throw error
        request.signal.throwIfAborted()
        this.shutdownSignal?.throwIfAborted()
        result = (await this.summarize(old, forModel, request.signal, true)).trim()
        if (!validSummary(result)) throw new Error('summary exceeds character limit')
      }
      if (!result) throw new Error('empty summary')
      text = result
    } catch (error) {
      if (this.shutdownSignal?.aborted) return
      if (!request.signal.aborted) {
        console.error(JSON.stringify({ type: 'summary.failed', message: errorMessage(error) }))
        if (error instanceof SummaryAuthError) {
          // Preserve this batch until an explicit flush or a new session with updated credentials.
          this.summaryRetryAt = Infinity
          return
        }
        if (error instanceof SummaryUnavailable) {
          this.summaryRetryAt = performance.now() + error.retryAfterMs
          this.summaryRetryTimer = setTimeout(() => {
            this.clearSummaryRetry()
            void this.drain()
          }, error.retryAfterMs)
          this.summaryRetryTimer.unref()
          return
        }
        this.activeBatchFailures++
        if (this.activeBatchFailures >= maxSummaryBatchFailures) {
          this.droppedSummaryPairs += batch.length
          this.activeBatch = null
          this.activeBatchFailures = 0
          console.error(
            JSON.stringify({
              type: 'summary.dropped',
              count: batch.length,
              attempts: maxSummaryBatchFailures,
              message: errorMessage(error),
            })
          )
        }
        if (this.viewerProfiles.persistHistory) this.persist('summary')
        if (this.activeBatch !== null) return
      }
    } finally {
      this.summaryRequest = null
      // A completion observer can revoke a source. Publish only after the batch is settled.
      if (text !== undefined && !request.signal.aborted && !this.shutdownSignal?.aborted) {
        this.activeBatch = null
        this.activeBatchFailures = 0
        this.summary = text
        if (!this.hasUnattributedSummary) {
          for (const item of forModel) {
            if (item.eventId) this.summarizedEventIds.add(item.eventId)
            if (!item.eventId || this.summarizedEventIds.size > maxSummaryEventIds) {
              this.summarizedEventIds.clear()
              this.hasUnattributedSummary = true
              break
            }
          }
        }
        this.persist('summary')
      }
      this.notifyChange()
    }
    void this.drain()
  }
}
