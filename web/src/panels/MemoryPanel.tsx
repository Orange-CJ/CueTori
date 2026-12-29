import { t } from '../locale'
import { operatorLabel } from '../operatorText'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import {
  AlertTriangle,
  Archive,
  Clock,
  Database,
  Download,
  Edit3,
  MessageSquareText,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldAlert,
  Sparkles,
  Trash2,
  Users,
  X,
} from 'lucide-react'
import type { MemoryChatPair, MemoryViewerProfile } from '../../../contracts/index'
import { legacySummaryLimit, parseSummary, summarySections, validSummary, validSummaryParts } from '../../../contracts/summary'
import type {
  MemoryPairFilter,
  MemoryProfileSort,
  MemoryStore,
  MemorySubTab,
} from '../state/memoryStore'
import {
  AckBanner,
  cn,
  SegmentedControl,
  StatusPill,
  StudioButton,
  StudioCard,
  StudioInput,
  StudioSelect,
  StudioSwitch,
  StudioTextarea,
} from '../ui/primitives'

// Native maxLength counts UTF-16 units, while MEMORY_OP limits Unicode code points.
const clipTrait = (value: string) => Array.from(value).slice(0, 24).join('')

const SUB_TABS: readonly { value: MemorySubTab; label: string }[] = [
  { value: 'dialogue', label: '对话与摘要' },
  { value: 'profiles', label: '观众画像' },
  { value: 'governance', label: '治理与备份' },
]

const PAIR_FILTERS: readonly { value: MemoryPairFilter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'history', label: 'L1 热记忆' },
  { value: 'pending', label: 'L2 待压缩' },
]

const SOURCE_BADGES: Record<MemoryViewerProfile['source'], { label: string; cls: string }> = {
  bili: { label: 'B站', cls: 'text-sky-300 bg-sky-500/12 border-sky-400/25' },
  blivechat: { label: '身份码', cls: 'text-violet-300 bg-violet-500/12 border-violet-400/25' },
  plugin: { label: '插件', cls: 'text-emerald-300 bg-emerald-500/12 border-emerald-400/25' },
  external: { label: '外部', cls: 'text-cyan-300 bg-cyan-500/12 border-cyan-400/25' },
}

const ENDING_LABELS: Record<MemoryChatPair['ending'], { label: string; cls: string }> = {
  done: { label: '完成', cls: 'text-emerald-300 bg-emerald-500/10 border-emerald-500/25' },
  truncated: { label: '截断', cls: 'text-amber-300 bg-amber-500/10 border-amber-500/25' },
  interrupted: { label: '打断', cls: 'text-rose-300 bg-rose-500/10 border-rose-500/25' },
}

function MeterTile({
  label,
  valueText,
  pct,
  barColor,
}: {
  label: string
  valueText: string
  pct: number
  barColor: string
}) {
  const clamped = Math.max(0, Math.min(100, pct))
  return (
    <div className="rounded-lg bg-studio-well border border-white/[0.07] px-2.5 py-2 flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="text-[10.5px] text-slate-400">{label}</span>
        <span className="font-mono text-[11px] font-semibold tabular-nums text-slate-100">
          {valueText}
        </span>
      </div>
      <div className="h-1.5 w-full rounded-full bg-white/[0.07] overflow-hidden">
        <div
          className={cn('h-full rounded-full transition-all duration-200', barColor)}
          style={{ width: `${clamped}%` }}
        />
      </div>
    </div>
  )
}

function useArmedConfirm() {
  const [armed, setArmed] = useState<string | null>(null)
  useEffect(() => {
    if (armed === null) return
    const timer = window.setTimeout(() => setArmed(null), 4000)
    return () => clearTimeout(timer)
  }, [armed])
  const trigger = (key: string, action: () => void) => {
    if (armed === key) {
      setArmed(null)
      action()
    } else {
      setArmed(key)
    }
  }
  return { armed, trigger }
}

function formatRemainingDays(expiresAt: number, now: number): { days: number; label: string; low: boolean } {
  const remainingMs = Math.max(0, expiresAt - now)
  const days = Math.ceil(remainingMs / 86_400_000)
  return {
    days,
    label: days <= 1 ? t('不足 1 天', 'Under a day left') : t(`剩余 ${days} 天`, `${days} days left`),
    low: days <= 5,
  }
}

export function MemoryPanel({ store, active = true }: { store: MemoryStore; active?: boolean }) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const parts = parseSummary(state.summary)
  const draft = state.summaryDraft
  const draftValid = typeof draft === 'string' ? validSummary(draft) : validSummaryParts(draft)
  const { armed, trigger } = useArmedConfirm()
  const [addingTraitUid, setAddingTraitUid] = useState<string | null>(null)
  const [traitInput, setTraitInput] = useState('')
  const [newViewerUid, setNewViewerUid] = useState('')
  const [newViewerTrait, setNewViewerTrait] = useState('')
  const [pendingAdd, setPendingAdd] = useState<{ requestId: string; form: 'inline' | 'manual' } | null>(null)

  useEffect(() => {
    store.setActive(active)
    return () => store.setActive(false)
  }, [store, active])

  useEffect(() => {
    if (pendingAdd === null) return
    if (state.lastAck?.requestId !== pendingAdd.requestId) {
      if (!state.connected || !state.pendingOp) setPendingAdd(null)
      return
    }
    setPendingAdd(null)
    if (!state.lastAck.ok) return
    if (pendingAdd.form === 'inline') {
      setAddingTraitUid(null)
      setTraitInput('')
    } else {
      setNewViewerUid('')
      setNewViewerTrait('')
    }
  }, [pendingAdd, state.lastAck, state.connected, state.pendingOp])

  const counts = state.counts
  const queuedSummary = (counts?.pendingCount ?? 0) + (counts?.activeBatchCount ?? 0)
  const summaryBatchSize = counts?.summaryBatchSize ?? 8

  const filteredPairs = useMemo(() => {
    const list =
      state.pairFilter === 'all'
        ? state.pairs
        : state.pairFilter === 'history'
          ? state.pairs.filter(p => p.bucket === 'history')
          : state.pairs.filter(p => p.bucket !== 'history')
    return [...list].reverse()
  }, [state.pairs, state.pairFilter])

  const now = Date.now()
  const filteredProfiles = useMemo(() => {
    const q = state.profileQuery.trim().toLowerCase()
    const matched = q
      ? state.profiles.filter(
          p =>
            p.uid.toLowerCase().includes(q) ||
            p.traits.some(t => t.text.toLowerCase().includes(q))
        )
      : state.profiles
    const sorted = [...matched]
    if (state.profileSort === 'hits') sorted.sort((a, b) => b.hitCount - a.hitCount || b.lastSeen - a.lastSeen)
    else if (state.profileSort === 'expiring') sorted.sort((a, b) => a.expiresAt - b.expiresAt)
    else sorted.sort((a, b) => b.lastSeen - a.lastSeen)
    return sorted
  }, [state.profiles, state.profileQuery, state.profileSort])

  const disabled = !state.connected || state.pendingOp
  const inlineSaving = state.pendingOp && pendingAdd?.form === 'inline'
  const manualSaving = state.pendingOp && pendingAdd?.form === 'manual'

  function submitTrait(form: 'inline' | 'manual', uid: string, text: string): void {
    if (disabled || !uid || !text) return
    const requestId = store.runOp({ op: 'add_trait', uid, text })
    if (requestId !== null) setPendingAdd({ requestId, form })
  }

  return (
    <>
      <StudioCard
        title={t('记忆管线总览', 'Memory overview')}
        icon={<Database className="w-3.5 h-3.5" />}
        badge={
          <div className="flex items-center gap-1.5">
            {counts?.summarizing ? (
              <StatusPill label={t('摘要压缩中', 'Summarizing')} tone="info" pulse />
            ) : (
              <StatusPill
                label={state.connected ? `v${state.version}` : t('未连接', 'Disconnected')}
                tone={state.connected ? 'ok' : 'muted'}
              />
            )}
            <StudioButton
              size="xs"
              variant="ghost"
              disabled={!state.connected || state.loading}
              onClick={store.refresh}
              title={t('刷新记忆快照', 'Refresh memory snapshot')}
            >
              <RefreshCw className={cn('w-3 h-3', state.loading && 'animate-spin')} />
            </StudioButton>
          </div>
        }
      >
        <div className="grid grid-cols-2 gap-2">
          <MeterTile
            label={t('L1 短期对话窗', 'L1 Recent turns')}
            valueText={`${counts?.historyCount ?? 0} / ${counts?.historyLimit ?? 8}`}
            pct={((counts?.historyCount ?? 0) / Math.max(1, counts?.historyLimit ?? 8)) * 100}
            barColor="bg-sky-400"
          />
          <MeterTile
            label={t('L2 待压缩队列', 'L2 Pending summary')}
            valueText={`${queuedSummary} / ${summaryBatchSize}`}
            pct={(queuedSummary / Math.max(1, summaryBatchSize)) * 100}
            barColor={counts?.summarizing ? 'bg-violet-400' : 'bg-amber-400'}
          />
          <MeterTile
            label={t('L3 长期摘要', 'L3 Long-term summary')}
            valueText={t(`${counts?.summaryChars ?? 0} / ${counts?.summaryLimit ?? 200} 字`, `${counts?.summaryChars ?? 0} / ${counts?.summaryLimit ?? 200} chars`)}
            pct={((counts?.summaryChars ?? 0) / Math.max(1, counts?.summaryLimit ?? 200)) * 100}
            barColor="bg-emerald-400"
          />
          <MeterTile
            label={t('观众记忆画像', 'Viewer profiles')}
            valueText={`${counts?.profileCount ?? 0} / ${counts?.profileLimit ?? 512}`}
            pct={((counts?.profileCount ?? 0) / Math.max(1, counts?.profileLimit ?? 512)) * 100}
            barColor="bg-violet-400"
          />
        </div>

        {counts && (counts.summaryFailures > 0 || counts.droppedSummaryPairs > 0) && (
          <div className="flex items-center gap-1.5 rounded-lg bg-amber-500/10 border border-amber-500/25 px-2.5 py-1.5 text-[11px] text-amber-200">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-400" />
            <span>
              {counts.summaryFailures > 0 ? t(`当前批次重试 ${counts.summaryFailures}/3 次`, `Batch retries ${counts.summaryFailures}/3`) : ''}
              {counts.summaryFailures > 0 && counts.droppedSummaryPairs > 0 ? ' · ' : ''}
              {counts.droppedSummaryPairs > 0 ? t(`累计丢弃待摘要 ${counts.droppedSummaryPairs} 轮`, `Dropped ${counts.droppedSummaryPairs} pending turns`) : ''}
            </span>
          </div>
        )}

        <SegmentedControl
          options={SUB_TABS.map(tab => ({ ...tab, label: operatorLabel(tab.label) }))}
          value={state.subTab}
          onChange={store.setSubTab}
        />

        <AckBanner ack={state.ack} />
      </StudioCard>

      {state.subTab === 'dialogue' && (
        <>
          <StudioCard
            title={t('L3 长期对话摘要', 'L3 Long-term summary')}
            icon={<Sparkles className="w-3.5 h-3.5" />}
            badge={
              <span className="font-mono text-[10.5px] text-slate-400">
                {state.hasUnattributedSummary
                  ? t('手动/未溯源', 'Manual / untracked')
                  : state.summarizedEventCount > 0
                    ? t(`关联 ${state.summarizedEventCount} 事件`, `${state.summarizedEventCount} linked events`)
                    : t('空白', 'Empty')}
              </span>
            }
          >
            {state.editingSummary ? (
              <div className="flex flex-col gap-2">
                {typeof draft !== 'string' ? summarySections.map(({ key, label, limit }) => (
                  <label key={key} className="text-[11px] text-slate-400">
                    {operatorLabel(label)} · {Array.from(draft[key]).length} / {limit} {t('字', 'chars')}
                    <StudioTextarea
                      rows={3}
                      value={draft[key]}
                      placeholder={key === 'recent' ? t('最近的进展和结果', 'Recent developments and outcomes') : t('每行一条', 'One per line')}
                      onChange={e => store.setSummaryDraft({ ...draft, [key]: e.currentTarget.value })}
                    />
                  </label>
                )) : (
                  <label className="text-[11px] text-slate-400">
                    {t('旧版摘要 ·', 'Legacy summary ·')} {Array.from(draft).length} / {legacySummaryLimit} {t('字 · 下次压缩成功后自动分栏', 'chars · Split into sections after the next successful summary')}
                    <StudioTextarea rows={4} value={draft} onChange={e => store.setSummaryDraft(e.currentTarget.value)} />
                  </label>
                )}
                {!draftValid && <span className="text-xs text-amber-400">{t('请检查各栏字数，正文不能包含分栏标题。', 'Check each length limit and remove section headings from the text.')}</span>}
                <div className="flex items-center gap-2">
                  <StudioButton variant="primary" size="sm" disabled={disabled || !draftValid} onClick={store.saveSummaryDraft}>
                    <Save className="w-3 h-3" />
                    <span>{t('保存摘要', 'Save summary')}</span>
                  </StudioButton>
                  <StudioButton size="sm" onClick={store.cancelEditSummary}>
                    {t('取消', 'Cancel')}
                  </StudioButton>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-2.5">
                <div className="rounded-lg bg-studio-well border border-white/[0.07] p-2.5 text-[12px] leading-relaxed text-slate-200 min-h-[56px] whitespace-pre-wrap break-words">
                  {parts ? summarySections.map(({ key, label, limit }) => (
                    <div key={key} className="mb-2 last:mb-0">
                      <div className="text-[11px] text-slate-400">{operatorLabel(label)} · {Array.from(parts[key]).length} / {limit} {t('字', 'chars')}</div>
                      {parts[key] || t('暂无', 'None')}
                    </div>
                  )) : state.summary || <span className="text-slate-500">{t('当前暂无长期摘要，对话超出短期窗口后会自动分栏压缩。', 'No long-term summary yet. Older turns are summarized by section as they leave the recent window.')}</span>}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <StudioButton size="xs" disabled={!state.connected} onClick={store.startEditSummary}>
                    <Edit3 className="w-3 h-3" />
                    <span>{t('编辑摘要', 'Edit summary')}</span>
                  </StudioButton>
                  <StudioButton
                    size="xs"
                    variant="primary"
                    disabled={disabled || queuedSummary === 0 || Boolean(counts?.summarizing)}
                    onClick={() => store.runOp({ op: 'flush_summary' })}
                    title={t('立刻压缩待摘要队列中的对话', 'Summarize pending turns now')}
                  >
                    <Archive className="w-3 h-3" />
                    <span>{t('立即压缩 (', 'Summarize (')}{queuedSummary})</span>
                  </StudioButton>
                  <StudioButton
                    size="xs"
                    variant="danger"
                    disabled={disabled || !state.summary}
                    onClick={() => trigger('clear_summary', () => store.runOp({ op: 'clear_summary' }))}
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>{armed === 'clear_summary' ? t('确认清空摘要？', 'Clear summary?') : t('清空摘要', 'Clear summary')}</span>
                  </StudioButton>
                </div>
              </div>
            )}
          </StudioCard>

          <StudioCard
            title={t('对话记忆时间轴', 'Dialogue history')}
            icon={<MessageSquareText className="w-3.5 h-3.5" />}
            badge={<span className="font-mono text-[10.5px] text-slate-400">{filteredPairs.length} {t('轮', 'turns')}</span>}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex-1">
                <SegmentedControl
                  options={PAIR_FILTERS.map(tab => ({ ...tab, label: operatorLabel(tab.label) }))}
                  value={state.pairFilter}
                  onChange={store.setPairFilter}
                />
              </div>
              <StudioButton
                size="xs"
                variant="danger"
                disabled={disabled || state.pairs.length === 0}
                onClick={() => trigger('clear_history', () => store.runOp({ op: 'clear_history' }))}
              >
                {armed === 'clear_history' ? t('确认清空？', 'Confirm clear?') : t('清空', 'Clear')}
              </StudioButton>
            </div>

            {filteredPairs.length === 0 ? (
              <div className="rounded-lg bg-studio-well border border-dashed border-white/[0.08] py-6 text-center text-[11.5px] text-slate-500">
                {state.hasSnapshot ? t('当前筛选下没有对话记忆', 'No matching turns') : t('等待从内核加载记忆快照…', 'Loading memory from the core…')}
              </div>
            ) : (
              <div className="flex flex-col gap-2 max-h-[340px] overflow-y-auto studio-scroll pr-0.5">
                {filteredPairs.map(pair => {
                  const ending = ENDING_LABELS[pair.ending]
                  const bucketLabel =
                    pair.bucket === 'history'
                      ? { text: t('L1 热记忆', 'L1 Recent'), cls: 'text-sky-300 bg-sky-500/12 border-sky-400/25' }
                      : pair.bucket === 'active_batch'
                        ? { text: t('压缩中', 'Summarizing'), cls: 'text-violet-300 bg-violet-500/12 border-violet-400/25' }
                        : { text: t('L2 待压缩', 'L2 Pending'), cls: 'text-amber-300 bg-amber-500/12 border-amber-400/25' }
                  return (
                    <article
                      key={pair.id}
                      className="rounded-lg bg-studio-well border border-white/[0.07] p-2.5 flex flex-col gap-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-[11.5px] font-medium text-slate-200 truncate">
                            {pair.nickname || t('暖场/系统', 'Idle / system')}
                          </span>
                          <span className={cn('px-1.5 py-0.5 rounded border text-[10px] leading-none', bucketLabel.cls)}>
                            {bucketLabel.text}
                          </span>
                          <span className={cn('px-1.5 py-0.5 rounded border text-[10px] leading-none', ending.cls)}>
                            {operatorLabel(ending.label)}
                          </span>
                        </div>
                        <StudioButton
                          size="xs"
                          variant="ghost"
                          disabled={disabled}
                          title={t('删除该轮对话记忆', 'Forget this turn')}
                          onClick={() => store.runOp({ op: 'delete_pair', id: pair.id })}
                        >
                          <Trash2 className="w-3 h-3 text-slate-400 hover:text-rose-400" />
                        </StudioButton>
                      </div>
                      <div className="text-[11.5px] text-slate-400 break-words">
                        <span className="text-slate-500 mr-1">{t('问:', 'Q')}</span>
                        {pair.ask}
                      </div>
                      <div className="text-[11.5px] text-slate-200 break-words leading-relaxed">
                        <span className="text-sky-400/90 mr-1">
                          {pair.delivery === 'caption_only' ? t('仅字幕，未播出', 'Captions only, no playback') :
                            pair.delivery === 'unconfirmed' ? t('无确认播完的片段', 'No segments confirmed complete') :
                            pair.delivery === 'partial' ? t('已播部分', 'Partially played') : pair.delivery === 'spoken' ? t('已播', 'Played') : t('历史回复', 'Past reply')}
                          {pair.captionChars !== undefined && t(` · 已发字幕 ${pair.captionChars} 字`, ` · ${pair.captionChars} caption chars sent`)}
                          {pair.said && ' · '}
                        </span>
                        {pair.said}
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </StudioCard>
        </>
      )}

      {state.subTab === 'profiles' && (
        <>
          <StudioCard
            title={t('观众画像策略', 'Viewer profile policy')}
            icon={<Users className="w-3.5 h-3.5" />}
            badge={
              <span className="font-mono text-[10.5px] text-slate-400">
                TTL {state.viewerProfileTtlDays} {t('天', 'days')}
              </span>
            }
          >
            <StudioSwitch
              label={t('启用观众自述画像记录', 'Record details shared by viewers')}
              hint={t('热切换后持久保存至 settings.json；关闭后停止提取与注入，存量未过期画像仍可管理。', 'Saved to settings.json immediately. Turning this off stops extracting and using profiles. You can still manage unexpired entries.')}
              checked={state.viewerProfilesEnabled}
              disabled={!state.connected || state.toggleProfilesPending}
              onChange={store.toggleViewerProfiles}
            />
          </StudioCard>

          <StudioCard
            title={t('观众画像列表', 'Viewer profiles')}
            icon={<Search className="w-3.5 h-3.5" />}
            badge={<span className="font-mono text-[10.5px] text-slate-400">{filteredProfiles.length} {t('人', 'viewers')}</span>}
          >
            <div className="flex items-center gap-2">
              <div className="flex-1">
                <StudioInput
                  type="text"
                  placeholder={t('搜索 UID 或特征关键词…', 'Find a UID or trait…')}
                  value={state.profileQuery}
                  onChange={e => store.setProfileQuery(e.currentTarget.value)}
                />
              </div>
              <div className="w-[140px] shrink-0">
                <StudioSelect
                  aria-label={t('排序方式', 'Sort by')}
                  value={state.profileSort}
                  onChange={e => store.setProfileSort(e.currentTarget.value as MemoryProfileSort)}
                >
                  <option value="recent">{t('最近互动', 'Most recent')}</option>
                  <option value="hits">{t('互动最多', 'Most active')}</option>
                  <option value="expiring">{t('即将过期', 'Expiring soon')}</option>
                </StudioSelect>
              </div>
            </div>

            {filteredProfiles.length === 0 ? (
              <div className="rounded-lg bg-studio-well border border-dashed border-white/[0.08] py-6 text-center text-[11.5px] text-slate-500">
                {state.profiles.length === 0 ? t('暂无活跃观众画像', 'No active profiles') : t('没有匹配的观众记录', 'No matching profiles')}
              </div>
            ) : (
              <div className="flex flex-col gap-2 max-h-[340px] overflow-y-auto studio-scroll pr-0.5">
                {filteredProfiles.map(profile => {
                  const src = SOURCE_BADGES[profile.source]
                  const ttl = formatRemainingDays(profile.expiresAt, now)
                  const ttlPct = Math.min(100, (ttl.days / Math.max(1, state.viewerProfileTtlDays)) * 100)
                  const isAdding = addingTraitUid === profile.uid
                  return (
                    <article
                      key={profile.uid}
                      className="rounded-lg bg-studio-well border border-white/[0.07] p-2.5 flex flex-col gap-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className={cn('px-1.5 py-0.5 rounded border text-[10px] leading-none shrink-0', src.cls)}>
                            {operatorLabel(src.label)}
                          </span>
                          <span className="font-mono text-[11.5px] text-slate-200 truncate" title={profile.uid}>
                            {profile.uid}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className="font-mono text-[10.5px] text-slate-400">
                            {profile.hitCount} {t('次', '')}
                          </span>
                          <StudioButton
                            size="xs"
                            variant="ghost"
                            disabled={disabled}
                            title={t('遗忘该观众画像', 'Forget this viewer profile')}
                            onClick={() => store.runOp({ op: 'delete_profile', uid: profile.uid })}
                          >
                            <Trash2 className="w-3 h-3 text-slate-400 hover:text-rose-400" />
                          </StudioButton>
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <Clock className={cn('w-3 h-3 shrink-0', ttl.low ? 'text-amber-400' : 'text-slate-500')} />
                        <div className="flex-1 h-1 rounded-full bg-white/[0.07] overflow-hidden">
                          <div
                            className={cn('h-full rounded-full', ttl.low ? 'bg-amber-400' : 'bg-emerald-400/75')}
                            style={{ width: `${ttlPct}%` }}
                          />
                        </div>
                        <span className={cn('font-mono text-[10px] shrink-0', ttl.low ? 'text-amber-300' : 'text-slate-400')}>
                          {ttl.label}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {profile.traits.length === 0 && !isAdding && (
                          <span className="text-[11px] text-slate-500">{t('暂无提取特征', 'No traits yet')}</span>
                        )}
                        {profile.traits.map((trait, idx) => (
                          <span
                            key={`${trait.text}-${idx}`}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/[0.05] border border-white/[0.09] text-[11px] text-slate-200"
                          >
                            <span>{trait.text}</span>
                            <button
                              type="button"
                              disabled={disabled}
                              onClick={() => store.runOp({
                                op: 'delete_trait', uid: profile.uid, text: trait.text, eventId: trait.eventId,
                              })}
                              className="text-slate-400 hover:text-rose-400 cursor-pointer disabled:opacity-40"
                              title={t('移除该特征', 'Remove this trait')}
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </span>
                        ))}
                        {!isAdding && (
                          <button
                            type="button"
                            disabled={disabled}
                            onClick={() => {
                              setAddingTraitUid(profile.uid)
                              setTraitInput('')
                            }}
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md border border-dashed border-white/[0.16] text-[10.5px] text-slate-400 hover:text-sky-300 hover:border-sky-400/40 cursor-pointer disabled:opacity-40"
                          >
                            <Plus className="w-3 h-3" />
                            <span>{t('备注', 'Notes')}</span>
                          </button>
                        )}
                      </div>

                      {isAdding && (
                        <form
                          className="flex items-center gap-1.5 pt-1"
                          onSubmit={e => {
                            e.preventDefault()
                            submitTrait('inline', profile.uid, traitInput.trim())
                          }}
                        >
                          <StudioInput
                            type="text"
                            placeholder={t('新增特征（≤24字）', 'New trait (up to 24 chars)')}
                            value={traitInput}
                            readOnly={inlineSaving}
                            onChange={e => setTraitInput(clipTrait(e.currentTarget.value))}
                          />
                          <StudioButton
                            type="submit"
                            size="xs"
                            variant="primary"
                            disabled={disabled || !traitInput.trim()}
                          >
                            {t('保存', 'Save')}
                          </StudioButton>
                          <StudioButton size="xs" variant="ghost" disabled={inlineSaving} onClick={() => setAddingTraitUid(null)}>
                            {t('取消', 'Cancel')}
                          </StudioButton>
                        </form>
                      )}
                    </article>
                  )
                })}
              </div>
            )}

            <form
              className="pt-2 border-t border-white/[0.06] flex flex-col gap-2"
              onSubmit={e => {
                e.preventDefault()
                submitTrait('manual', newViewerUid.trim(), newViewerTrait.trim())
              }}
            >
              <span className="text-[11px] font-medium text-slate-400">{t('手动登记观众特征', 'Add a viewer trait')}</span>
              <div className="grid grid-cols-2 gap-1.5">
                <StudioInput
                  type="text"
                  placeholder={t('观众 UID / open_id', 'Viewer UID / open_id')}
                  value={newViewerUid}
                  readOnly={manualSaving}
                  onChange={e => setNewViewerUid(e.currentTarget.value)}
                />
                <StudioInput
                  type="text"
                  placeholder={t('特征（≤24字）', 'Trait (up to 24 chars)')}
                  value={newViewerTrait}
                  readOnly={manualSaving}
                  onChange={e => setNewViewerTrait(clipTrait(e.currentTarget.value))}
                />
              </div>
              <div>
                <StudioButton
                  type="submit"
                  size="xs"
                  variant="primary"
                  disabled={disabled || !newViewerUid.trim() || !newViewerTrait.trim()}
                >
                  <Plus className="w-3 h-3" />
                  <span>{t('写入画像', 'Add to profile')}</span>
                </StudioButton>
              </div>
            </form>
          </StudioCard>
        </>
      )}

      {state.subTab === 'governance' && (
        <>
          <StudioCard
            title={t('撤回隔离与快照备份', 'Revocations and backups')}
            icon={<Download className="w-3.5 h-3.5" />}
            hint={t('已撤回事件 ID 会持久化隔离，避免被删弹幕重新进入摘要或画像。', 'Revoked event IDs stay blocked so deleted messages cannot reappear in summaries or profiles.')}
          >
            <div className="flex items-center justify-between rounded-lg bg-studio-well border border-white/[0.07] px-3 py-2">
              <span className="text-[11.5px] text-slate-300">{t('撤回事件隔离名单', 'Blocked event IDs')}</span>
              <span className="font-mono text-[11.5px] tabular-nums text-slate-200">
                {counts?.revokedCount ?? 0} / {counts?.revokedLimit ?? 2048}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11.5px] text-slate-400">{t('导出当前记忆快照 JSON', 'Export the current memory snapshot as JSON')}</span>
              <StudioButton size="sm" disabled={!state.canExport} onClick={store.exportSnapshot}>
                <Download className="w-3.5 h-3.5" />
                <span>{t('导出快照', 'Export snapshot')}</span>
              </StudioButton>
            </div>
          </StudioCard>

          <StudioCard
            title={t('分层精准遗忘', 'Clear memory by layer')}
            icon={<ShieldAlert className="w-3.5 h-3.5" />}
            hint={t('所有清空操作需在 4 秒内二次点击确认；全量重置仍保留撤回隔离黑名单。', 'Click again within 4 seconds to confirm. A full reset keeps the blocked event IDs.')}
          >
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11.5px] text-slate-300">{t('仅清空 L1/L2 对话与待摘要队列', 'Clear only L1/L2 dialogue and pending summaries')}</span>
                <StudioButton
                  size="xs"
                  variant="danger"
                  disabled={disabled}
                  onClick={() => trigger('gov_history', () => store.runOp({ op: 'clear_history' }))}
                >
                  {armed === 'gov_history' ? t('再次点击确认', 'Click to confirm') : t('清空对话', 'Clear dialogue')}
                </StudioButton>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11.5px] text-slate-300">{t('仅清空 L3 长期摘要', 'Clear only the L3 summary')}</span>
                <StudioButton
                  size="xs"
                  variant="danger"
                  disabled={disabled}
                  onClick={() => trigger('gov_summary', () => store.runOp({ op: 'clear_summary' }))}
                >
                  {armed === 'gov_summary' ? t('再次点击确认', 'Click to confirm') : t('清空摘要', 'Clear summary')}
                </StudioButton>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11.5px] text-slate-300">{t('仅清空全部观众画像', 'Clear only viewer profiles')}</span>
                <StudioButton
                  size="xs"
                  variant="danger"
                  disabled={disabled}
                  onClick={() => trigger('gov_profiles', () => store.runOp({ op: 'clear_profiles' }))}
                >
                  {armed === 'gov_profiles' ? t('再次点击确认', 'Click to confirm') : t('清空画像', 'Clear profiles')}
                </StudioButton>
              </div>
              <div className="pt-2 border-t border-white/[0.06] flex items-center justify-between gap-2">
                <span className="text-[11.5px] font-medium text-rose-300">{t('全量重置所有记忆层', 'Reset all memory layers')}</span>
                <StudioButton
                  size="sm"
                  variant="danger"
                  disabled={disabled}
                  onClick={() => trigger('gov_reset_all', () => store.runOp({ op: 'reset_all' }))}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>{armed === 'gov_reset_all' ? t('确认全量重置？', 'Confirm full reset?') : t('全量重置', 'Reset all')}</span>
                </StudioButton>
              </div>
            </div>
          </StudioCard>
        </>
      )}
    </>
  )
}
