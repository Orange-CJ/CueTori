import { getLocale, t } from '../locale'
import { operatorError, operatorLabel } from '../operatorText'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ListOrdered, ReceiptText, ShieldCheck } from 'lucide-react'
import { basicReplyWords } from '../../../contracts/replyWords'
import { settingsWrite, type PanelContext } from './shared'
import { replyLimits, type OperatorStatus, type PaidOutcome, type ReplyItem } from '../../../contracts/diagnostics'
import type { TelemetryStore } from '../state/telemetryStore'
import { StatusPill, StudioButton, StudioCard, StudioSwitch } from '../ui/primitives'

const kinds = { chat: '弹幕', gift: '礼物', guard: '上舰', sc: 'SC' }
export const results: Record<PaidOutcome, string> = {
  replied: '已回复', failed: '回复失败', expired: '已过期', cancelled: '手动取消',
  revoked: '已撤回', overflow: '队列已满', filtered: '已过滤', interrupted: '已打断',
}

function Message({ item }: { item: ReplyItem }) {
  return <p><b>{operatorLabel(kinds[item.kind])}</b> {item.nickname || t('匿名观众', 'Anonymous')}　{item.text}</p>
}

function ClearQueue({ store, paid, paidKey }: { store: TelemetryStore; paid: number; paidKey: string }) {
  const [armedKey, setArmedKey] = useState<string | null>(null)
  const confirm = armedKey === paidKey
  useEffect(() => {
    if (armedKey === null) return
    if (armedKey !== paidKey) {
      setArmedKey(null)
      return
    }
    const timer = window.setTimeout(() => setArmedKey(null), 5000)
    return () => window.clearTimeout(timer)
  }, [armedKey, paidKey])
  const clear = () => {
    setArmedKey(null)
    store.bargeIn('all')
  }
  return <div className="ml-auto flex flex-wrap gap-2">
    {confirm && <StudioButton variant="danger" size="sm" onClick={clear}>{t('确认清空全部', 'Confirm clear all')}{paid > 0 && t(`（含 ${paid} 条付费）`, ` (including ${paid} paid)`)}</StudioButton>}
    {/* The snapshot cannot see payments still in filters or the aggregation window. */}
    <StudioButton className="min-w-20" variant={confirm ? 'ghost' : 'danger'} size="sm"
      onClick={() => setArmedKey(confirm ? null : paidKey)}
      title={confirm ? t('保留当前播报与待回复消息', 'Keep the current reply and queue') : t('停止当前播报，取消待回复和聚合中的消息，保留接话开关状态', 'Stop the current reply and clear queued and aggregating messages. Keep the pause setting.')}>
      {confirm ? t('取消', 'Cancel') : t('紧急清空', 'Stop and clear')}
    </StudioButton>
  </div>
}

const filterLabels = {
  off: '未启用', basic: '基础词表', custom: '自定义词表', combined: '基础 + 自定义',
}

function ReplyFilter({ ctx, mode }: { ctx: PanelContext; mode: OperatorStatus['replyFilter'] }) {
  const request = useRef<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => ctx.bus.on('ack', ack => {
    if (ack.requestId !== request.current) return
    request.current = null
    setSaving(false)
    setError(ack.ok ? '' : ack.message)
  }), [ctx.bus])

  function toggle(enabled: boolean) {
    if (request.current) return
    request.current = settingsWrite(ctx, { basicReplyFilter: enabled })
    setSaving(!!request.current)
    setError(request.current ? '' : '等待内核同步设置后再试。')
  }

  return <StudioCard title={t('AI 回复关键词过滤', 'AI reply filter')} icon={<ShieldCheck size={16} />}
    badge={<StatusPill label={mode ? operatorLabel(filterLabels[mode]) : t('状态未知', 'Unknown')} tone={!mode || mode === 'off' ? 'muted' : 'info'} />}
    hint={t('只检查 AI 回复和口播文本。弹幕仍会发给模型，改写或谐音也可能漏过。', 'Checks AI replies and spoken text only. Chat still goes to the model. Paraphrases and homophones may slip through.')}>
    <StudioSwitch label={t('启用基础词表', 'Use basic word list')} checked={mode === 'basic' || mode === 'combined'}
      disabled={!mode || saving} onChange={toggle}
      hint={saving ? t('正在保存…', 'Saving…') : t('自动保存，下一轮生效。关闭后保留自定义词表。', 'Saves automatically and applies from the next turn. Turning this off keeps the custom list.')} />
    {error && <p role="alert" className="studio-error">{operatorError(error)}</p>}
    <details>
      <summary className="cursor-pointer">{t('查看基础词表（', 'View basic word list (')}{basicReplyWords.length} {t('条）', 'entries)')}</summary>
      <p className="mt-2 leading-relaxed">{basicReplyWords.join(t('、', ', '))}</p>
    </details>
    <p>{t('无人值守时可能误播。离开前请暂停接话，正在播报的内容需另点「打断」。', 'Unattended playback can say the wrong thing. Pause replies before stepping away. Click Interrupt to stop the current reply.')}</p>
  </StudioCard>
}

export function QueuePanel({ store, ctx, openTrace }: { store: TelemetryStore; ctx: PanelContext; openTrace?: (id: string) => void }) {
  const getOperator = () => store.getSnapshot().operator
  const live = useSyncExternalStore(store.subscribe, getOperator, getOperator)
  if (!live) return <StudioCard title={t('待回复', 'Queued')}><p>{t('等待内核同步队列…', 'Waiting for the queue…')}</p></StudioCard>
  const paid = live.waiting.filter(item => item.kind !== 'chat')
  const paidIds = paid.map(item => item.id)
  if (live.current && live.current.kind !== 'chat') paidIds.push(live.current.id)
  const canReply = !live.busy && !live.cooldownMs && live.llm !== 'auth_failed' && live.llm !== 'no_key'
  return <>
    <StudioCard title={t(`待回复 · ${live.waiting.length} / ${replyLimits.pending}`, `Queue · ${live.waiting.length} / ${replyLimits.pending}`)} icon={<ListOrdered size={16} />}
      badge={<StatusPill tone={live.paused ? 'warn' : 'ok'} label={live.paused ? t('已暂停接话', 'Replies paused') : t('自动接话', 'Auto replies')} />}
      hint={t('暂停期间保留当前播报，继续接收消息。普通候选保留 15 秒，付费互动保留 60 秒。置顶在同类队列内生效，付费优先。', 'Pausing keeps the current reply and incoming chat. Chat expires in 15 seconds and paid events in 60. Pins apply within a category. Paid events take priority.')}>
      <div className="queue-actions">
        <StudioButton variant="primary" size="sm" onClick={() => store.controlQueue({ op: live.paused ? 'resume' : 'pause' })}>
          {live.paused ? t('恢复接话', 'Resume replies') : t('暂停接话', 'Pause replies')}
        </StudioButton>
        <ClearQueue store={store} paid={paidIds.length} paidKey={JSON.stringify(paidIds.sort())} />
      </div>
      <p>{t(`队列中有 ${paid.length} 条付费互动。确认清空会停止当前播报，并取消全部消息，包括尚未显示的付费互动。`, `${paid.length} paid ${paid.length === 1 ? 'event' : 'events'} queued. Clearing stops the current reply and cancels all messages, including paid events that have yet to appear.`)}</p>
      <div className="queue-list">
        {live.busy && <div className="queue-item queue-current">
          <strong>{t('当前播报', 'Current reply')}</strong>
          {live.current ? <Message item={live.current} /> : <p>{t('暖场、试听或正在停止播报', 'Idle chat, preview or stopping playback')}</p>}
        </div>}
        {live.waiting.map(item => <div className="queue-item" key={item.id}>
          <Message item={item} />
          <div className="queue-actions">
            <span>{item.pinned && t('已置顶 · ', 'Pinned · ')}{t('剩', 'Time left')} {Math.ceil(item.remainingMs / 1000)} {t('秒', 's')}</span>
            <StudioButton size="xs" variant="ghost" onClick={() => store.controlQueue({ op: item.pinned ? 'unpin' : 'pin', id: item.id })}>
              {item.pinned ? t('取消置顶', 'Unpin') : t('置顶', 'Pin')}
            </StudioButton>
            <StudioButton size="xs" variant="ghost" onClick={() => store.controlQueue({ op: 'skip', id: item.id })}>{t('跳过', 'Skip')}</StudioButton>
            <StudioButton size="xs" disabled={!canReply} title={t('空闲时只回复这一条，不改变暂停状态', 'Reply to this item when idle. Keep the pause setting.')}
              onClick={() => store.controlQueue({ op: 'reply', id: item.id })}>{t('指定回复', 'Reply once')}</StudioButton>
          </div>
        </div>)}
        {!live.waiting.length && <p>{t('暂无待回复消息', 'Queue empty')}</p>}
      </div>
    </StudioCard>
    <ReplyFilter ctx={ctx} mode={live.replyFilter} />
    <StudioCard title={t('付费互动记录', 'Paid events')} icon={<ReceiptText size={16} />}
      hint={t(`本次运行最近 ${replyLimits.history} 条已处理记录，合并礼物按一条计算。撤回后隐藏观众和内容。`, `Last ${replyLimits.history} processed events this session. Merged gifts count once. Revocation hides the viewer and content.`)}>
      <div className="queue-list">
        {live.recentPaid.map(item => <div key={item.id} className="queue-item">
          <div className="queue-actions">
            <span>{new Date(item.at).toLocaleTimeString(getLocale(), { hour12: false })}</span>
            {openTrace && <StudioButton size="sm" variant="ghost" onClick={() => openTrace(item.id)}>{t('查看追踪', 'View trace')}</StudioButton>}
            <StatusPill label={operatorLabel(results[item.outcome])} tone={item.outcome === 'replied' ? 'ok' : item.outcome === 'failed' ? 'err' : 'warn'} />
          </div>
          {item.outcome !== 'revoked' && <Message item={item} />}
        </div>)}
        {!live.recentPaid.length && <p>{t('还没有付费互动记录', 'No paid events yet')}</p>}
      </div>
    </StudioCard>
  </>
}
