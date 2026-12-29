import { getLocale, t } from '../locale'
import { operatorLabel } from '../operatorText'
import { useEffect, useState } from 'react'
import { Activity, ChevronRight, Download } from 'lucide-react'
import { traceFilters, type EventTrace, type TraceCode, type TraceStep, type TraceSummary } from '../../../contracts/trace'
import { llmLabels } from '../state/diagnostics'
import { watchOperatorResource, type ReadStatus } from '../state/operatorPolling'
import { isTracePage, traceJsonl, type TracePage } from '../state/trace'
import { StatusPill, StudioButton, StudioCard } from '../ui/primitives'
import type { PanelContext } from './shared'

const labels: Record<TraceCode, string> = {
  received: '收到消息', duplicate: '重复消息', recent_viewer: '观众冷却', compressed: '聚合压缩',
  merged: '并入礼物连击', gift_merge: '合并礼物', peer: '同窗候选', selected: '选中消息',
  filter_start: '开始插件过滤', filter_pass: '通过输入过滤', filter_overflow: '过滤队列溢出',
  filter_error: '插件过滤出错', filtered: '已过滤', queued: '进入队列', paused: '暂停接话',
  resumed: '恢复接话', pin: '置顶', unpin: '取消置顶', reply: '指定回复', skip: '手动跳过',
  clear: '清空队列', dequeued: '自动出队', pending_replaced: '候选被替换',
  pending_lower_priority: '优先级较低', pending_expired: '超过排队时限', llm_auth: '模型鉴权失败',
  preempt: '抢占其他轮次', priority: '被高优先级消息打断', operator: '操作员取消',
  invalidated: '上下文已失效', cooldown: '模型限流冷却', retry: '准备重新入队', started: '开始回复',
  references: '请求插件参考资料', references_done: '参考资料处理完成', astra: 'Astra 路由', http: 'HTTP 路由',
  fallback: '尝试备用路由', no_key: '未配置密钥', request: '模型请求', request_flushed: '请求已写出',
  response_headers: '收到响应头', first_bytes: '首批响应数据', transport_error: '传输错误',
  tool_tail: '收到工具调用', tools_start: '执行工具', tools_done: '工具处理完成',
  first_token: '首 Token', first_text: '首段正文', content_finished: '模型正文结束',
  turn_deadline: '轮次超时', request_not_sent: '请求写出超时', stream_idle: '流式响应停滞',
  timeout_token: '首 Token 超时', timeout_text: '正文超时', llm_error: '模型请求失败',
  incomplete: '模型输出不完整', blocked: '安全过滤', clamped: '达到回复长度上限',
  synthesis: '开始分句合成', raw_pcm: '收到首块 PCM', synthesis_failed: '分句合成失败',
  submit: '提交首块音频', accepted: '设备接受音频', playout: '收到预计起播时间',
  audio_error: '音频管线异常', cutoff: '请求截断', cutoff_done: '设备确认截断', ended: '设备确认结束',
  end_failed: '未确认播放结束', committed: '已提交记忆', skipped: '跳过记忆提交',
  saved: '记忆已写入磁盘', save_failed: '记忆写入失败', replied: '已回复', failed: '回复失败',
  expired: '排队过期', cancelled: '已取消', revoked: '已撤回', overflow: '队列淘汰', interrupted: '已打断',
}
const memoryLabels = {
  spoken: '完整播报', partial: '部分播报', caption_only: '仅字幕', unconfirmed: '未确认播放',
  retry: '等待重试', revoked: '已撤回', blocked: '触发过滤', no_caption: '无字幕',
}
const kinds = { chat: '弹幕', gift: '礼物', guard: '上舰', sc: 'SC' }
const filters = { recent: '最近', paid: '付费', issues: '异常' }
const messages = {
  loading: '读取中…', invalid: '追踪格式异常', denied: '操作员会话已失效',
  failed: '读取失败，正在重试…', offline: '内核已断开',
}
const refreshLabels = { loading: '刷新中', failed: '刷新失败，重试中', invalid: '数据异常，重试中' }
type Snapshot = { page: TracePage; notice?: string }
const time = (trace: TraceSummary) => new Date(trace.startedAt).toLocaleTimeString(getLocale(), { hour12: false })
type Change = (id: string) => void

function download(trace: EventTrace) {
  const file = new Blob([traceJsonl(trace)], { type: 'application/x-ndjson' })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(file)
  link.download = 'cuetori-' + trace.traceId + '.jsonl'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

function Step({ step, change }: { step: TraceStep; change: Change }) {
  const { state, relatedTraceId, segmentIndex, status, delayMs } = step
  return <li data-alert={!!state}>
    <span>+{step.ms} ms</span>
    <div>
      <strong>{operatorLabel(labels[step.code])}</strong>
      {step.memory && <span> · {operatorLabel(memoryLabels[step.memory])}</span>}
      {step.code === 'started' && <span title={step.turnId}> {t('· 第', '· Attempt')} {step.attempt} {t('次 ·', '·')} {step.turnId?.slice(0, 8)}</span>}
      {step.code === 'request' && <span> {t('· 第', '· Round')} {step.round} {t('轮 · 请求', '· Request')} {step.requestAttempt}</span>}
      {segmentIndex !== undefined && <span> {t('· 第', '· Segment')} {segmentIndex + 1} {t('段', '')}</span>}
      {status !== undefined && <span> · HTTP {status}</span>}
      {delayMs !== undefined && <span> · {delayMs} ms{step.code === 'playout' ? t(' 后', ' later') : ''}</span>}
      {relatedTraceId && <button type="button" onClick={() => change(relatedTraceId)}>{t('关联', 'Related')} {relatedTraceId.slice(0, 8)} ›</button>}
      {state && <details>
        <summary>{t('当时状态', 'Status then')}</summary>
        {state.route && <>{operatorLabel(labels[state.route])} · </>}{t('排队', 'Queued')} {state.pending} {t('· 模型', '· Model ')}{operatorLabel(llmLabels[state.llm])} {t('· 合成', '· TTS ')}{state.ttsReady ? t('就绪', 'Ready') : t('未就绪', 'Not ready')} {t('· 设备', '· Audio ')}{state.deviceReady ? t('就绪', 'Ready') : t('未就绪', 'Not ready')} {t('· 缓冲', '· Buffer')} {state.bufferedMs ?? '—'} {t('ms · 欠载', 'ms · Underruns')} {state.underruns} {t('次', '')}
      </details>}
    </div>
  </li>
}

export function TraceTimeline({ trace, change }: { trace: EventTrace; change: Change }) {
  return <>
    <div className="queue-actions">
      <span title={trace.traceId}>{time(trace)} · {operatorLabel(kinds[trace.kind])} · {trace.traceId.slice(0, 8)}</span>
      <StatusPill label={trace.outcome ? operatorLabel(labels[trace.outcome]) : t('处理中', 'Working')} tone={trace.issue ? 'warn' : 'info'} />
      <StudioButton size="sm" onClick={() => download(trace)}><Download size={14} />{t('导出 JSONL', 'Export JSONL')}</StudioButton>
    </div>
    <p className="m-0 text-slate-400">{t('回复尝试', 'Reply attempts')} {trace.attempts} {t('次 · 时间从内核收到消息算起。预计起播未经回环测量。', '· Time starts when the core receives the message. Playback start is estimated without loopback measurement.')}</p>
    {!!trace.omitted && <p role="status">{t('已省略收到消息后的', 'Omitted')} {trace.omitted} {t('条较早记录。', 'earlier records after arrival.')}</p>}
    <ol className="trace-timeline">{trace.steps.map(step => <Step key={step.seq} step={step} change={change} />)}</ol>
  </>
}

export function TracePanel({ ctx, view, change }: { ctx: PanelContext; view: string; change: Change }) {
  const [state, setState] = useState<Snapshot | ReadStatus>(ctx.connected ? 'loading' : 'offline')
  const filter = traceFilters.find(f => f === view)
  const url = filter ? '/metrics?traces=' + filter : '/metrics?trace=' + encodeURIComponent(view)
  useEffect(() => {
    setState(ctx.connected ? 'loading' : 'offline')
    return watchOperatorResource(ctx, url, isTracePage, next => {
      if (typeof next !== 'string') setState({ page: next })
      else if (next === 'offline' || next === 'denied') setState(next)
      else setState(prev => typeof prev === 'string' ? next : { page: prev.page, notice: refreshLabels[next] })
    }).dispose
  }, [ctx, url])
  const page = typeof state === 'string' ? null : state.page
  const notice = typeof state === 'string' ? undefined : state.notice
  return <StudioCard title={t('事件追踪', 'Event traces')} icon={<Activity />} className="trace-card"
    badge={<StudioButton size="sm" variant="ghost" onClick={() => change('')}>{t('返回诊断', 'Back to diagnostics')}</StudioButton>}>
    <div className="queue-actions">
      {traceFilters.map(f => <StudioButton key={f} size="sm" aria-pressed={filter === f}
        variant={filter === f ? 'primary' : 'default'} onClick={() => change(f)}>{operatorLabel(filters[f])}</StudioButton>)}
      {notice && <StatusPill label={operatorLabel(notice)} tone="warn" />}
    </div>
    {page === null ? <p role="status">{operatorLabel(messages[state as ReadStatus])}</p>
      : 'traces' in page ? <>
        <p className="m-0 text-slate-400">{t('按最后活动排序，最多显示 50 条。仅保留本次运行近 15 分钟，容量满时提前淘汰。', 'Up to 50 events by latest activity. This run keeps the last 15 minutes. Older entries may expire sooner when full.')}</p>
        {!page.traces.length && <p role="status">{t('暂无匹配的消息。', 'No matching messages.')}</p>}
        <div className="trace-list">{page.traces.map(t =>
          <button type="button" key={t.traceId} onClick={() => change(t.traceId)}>
            <span>{time(t)} · {operatorLabel(kinds[t.kind])} · {t.traceId.slice(0, 8)}</span>
            <StatusPill tone={t.issue ? 'warn' : 'info'} label={operatorLabel(labels[t.outcome ?? t.last])} />
            <ChevronRight size={15} />
          </button>)}</div>
      </> : page.trace ? <TraceTimeline trace={page.trace} change={change} />
        : <p role="status">{t('追踪已过期或未记录，请查看最近事件。', 'Trace expired or unavailable. Check recent events.')}</p>}
  </StudioCard>
}
