import { getLocale, t } from '../locale'
import { operatorLabel } from '../operatorText'
import { useEffect, useState } from 'react'
import { Activity, MessagesSquare, Timer } from 'lucide-react'
import { timingStages, type TimingStage } from '../../../contracts/diagnostics'
import type { ExternalRejection, ExternalSourceStatus, HttpDiagnostics } from '../../../contracts/externalSources'
import type { StageModel } from '../bus'
import { inputStateLabel, llmLabels, watchDiagnostics } from '../state/diagnostics'
import { TracePanel } from './TracePanel'
import { StatusPill, StudioButton, StudioCard, StudioSelect } from '../ui/primitives'
import type { PanelContext } from './shared'

export const stages: Record<TimingStage, string> = {
  window: '弹幕窗口', queue: '轮次排队', request: '发送请求', token: '首 Token', reasoning: '首正文',
  sentence: '首句准备', synthesis: '首个 PCM', buffer: '音频缓冲', submit: '提交设备', device: '等待起播', total: '总计',
}
const outcomes = { ok: '完成', interrupted: '已打断', incomplete: '未完成' }
const sources = { web: 'Web 直连', blivechat: 'BliveChat', replay: '录制回放' }
const dropNames: Record<string, string> = {
  'drop.revoked': '已撤回', 'drop.duplicate_id': '重复消息', 'drop.recent_viewer': '观众冷却',
  'drop.pending_expired': '排队过期', 'drop.pending_lower_priority': '优先级较低',
  'input.blivechat_backpressure': '桥接背压断连次数', 'drop.plugin_filter': '插件过滤',
  'drop.pending_replaced': '候选被替换（轮）', 'drop.operator': '导播取消（轮）',
  'drop.window_cancelled': '取消聚合（条）', 'drop.window_overflow': '聚合窗口已满（条）',
  'queue.discarded_inputs': '队列丢弃（同题去重，付费另计）',
  'drop.llm_auth': '模型鉴权失败', 'bili.dropped': '直连队列丢弃', 'input.delivery_failed': '输入投递失败',
}
const messages = {
  loading: '正在读取诊断数据…', offline: '内核已断开，重连后自动刷新。', denied: '操作员会话已失效，请重新连接。',
  failed: '暂时无法读取诊断，正在重试。', invalid: '诊断数据格式异常，正在重试。',
}
const refreshLabels = { loading: '刷新中', failed: '刷新失败，重试中', invalid: '数据异常，重试中' }

function ms(value: number | null) {
  return value === null ? '—' : value > 0 && value < 1 ? '<1' : String(Math.round(value))
}

type Selection = { setTrace?: (id: string) => void; pin: string; setPin: (id: string) => void; external?: boolean }
type Snapshot = { data: HttpDiagnostics; notice?: string }

function ExternalInputs({ rows, stale }: { rows: ExternalSourceStatus[]; stale: boolean }) {
  const time = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'short', timeStyle: 'medium', hour12: false })
  const reasons: Record<ExternalRejection, string> = {
    400: t('格式错误', 'Invalid message'), 403: t('来源或权限不符', 'Source or permission mismatch'),
    413: t('请求过大', 'Payload too large'), 415: t('内容类型错误', 'Unsupported content type'),
    422: t('不支持的事件', 'Unsupported event'), 429: t('本机限流', 'Local rate limit'),
    503: t('正在关停或容量不足', 'Shutting down or at capacity'),
  }
  return (
    <StudioCard title={t('外部输入', 'External inputs')} icon={<MessagesSquare />}
      badge={stale ? <StatusPill label={t('上次数据', 'Previous data')} tone="warn" />
        : <StatusPill label={t(`已启用 ${rows.length} 个来源`, `${rows.length} enabled`)} />}
      hint={t('适配器在线状态未知。本机受理后仍可能去重、过滤或跳过。',
        'Adapter connectivity is unknown. Accepted events may still be deduplicated, filtered or skipped.')}>
      {rows.map(({ source, lastAcceptedAt, lastRejected }) => (
        <div key={source} className="rounded-xl bg-[var(--well)] p-3">
          <strong className="font-mono [overflow-wrap:anywhere]">{source}</strong>
          <dl className="diagnostic-status mt-2">
            <dt>{t('最近受理', 'Last accepted')}</dt>
            <dd>{lastAcceptedAt === null ? t('尚未受理', 'None yet') : time.format(lastAcceptedAt)}</dd>
            <dt>{t('最近拒绝', 'Last rejected')}</dt>
            <dd>{lastRejected === null ? '—' : <>
              {time.format(lastRejected.at)}
              <div>{lastRejected.status} · {reasons[lastRejected.status]}</div>
            </>}</dd>
          </dl>
        </div>
      ))}
    </StudioCard>
  )
}

export function DiagnosticsReadout({ data, stage, pin, setPin, notice, setTrace, external }: Snapshot & Selection & { stage: StageModel | null }) {
  const { timing: { turns, percentiles }, input, tts, device, memory } = data
  const latest = turns.at(-1)
  const pinned = turns.find(turn => turn.id === pin)
  const turn = pinned ?? latest
  let longest: TimingStage | null = null
  if (turn) {
    for (const key of timingStages) {
      const value = turn.stages[key]
      if (key !== 'total' && value !== null && value > (longest ? turn.stages[longest]! : 0)) longest = key
    }
  }
  const drops = Object.entries(input.drops)
  const saved = memory.lastSavedAt === null ? t('本次未写入', 'No writes this run') :
    t('上次 ', 'Last write ') + new Date(memory.lastSavedAt).toLocaleTimeString(getLocale(), { hour12: false })
  return (
    <>
      <StudioCard title={t('首声耗时', 'Time to first audio')} icon={<Timer />} badge={
        notice ? <StatusPill label={operatorLabel(notice)} tone="warn" /> : <StatusPill label={t(`最近 ${turns.length} / 100 轮`, `Last ${turns.length} / 100 turns`)} />
      }>
        {setTrace && <div className="queue-actions">
          <StudioButton size="sm" onClick={() => setTrace('recent')}>{t('事件追踪', 'Event traces')}</StudioButton>
          {turn && <StudioButton size="sm" onClick={() => setTrace(turn.id)}>{t('查看本轮追踪', 'Trace this turn')}</StudioButton>}
        </div>}
        {turn && latest ? (
          <>
            <StudioSelect aria-label={t('查看轮次', 'View turn')} title={turn.id} value={pinned?.id ?? ''} onChange={e => setPin(e.currentTarget.value)}>
              <option value="">{t('跟随最新 ·', 'Latest ·')} {latest.id.slice(0, 8)} · {operatorLabel(outcomes[latest.outcome])}</option>
              {turns.map((item, index) => (
                <option key={item.id} value={item.id}>{index + 1} · {item.id.slice(0, 8)} · {operatorLabel(outcomes[item.outcome])}</option>
              ))}
            </StudioSelect>
            <div className="diagnostic-summary">
              <div>
                <span>{t('预计首声', 'Est. first audio')}</span>
                <strong>{turn.stages.total === null ? '—' : ms(turn.stages.total) + ' ms'}</strong>
              </div>
              <div>
                <span>{t('最长环节', 'Slowest step')}</span>
                <b>{longest ? `${operatorLabel(stages[longest])} · ${ms(turn.stages[longest])} ms` : '—'}</b>
              </div>
            </div>
            <table className="diagnostic-timings" aria-label={t('各阶段耗时，单位毫秒', 'Timing by step in milliseconds')}>
              <thead><tr><th>{t('环节 · ms', 'Step · ms')}</th><th>{t('本轮', 'Turn')}</th><th>P50</th><th>P95</th><th>{t('样本', 'Samples')}</th></tr></thead>
              <tbody>
                {timingStages.map(key => {
                  const { p50, p95, n } = percentiles[key]
                  return (
                    <tr key={key} data-longest={key === longest}>
                      <th scope="row">{operatorLabel(stages[key])}</th>
                      <td>{ms(turn.stages[key])}</td><td>{ms(p50)}</td><td>{ms(p95)}</td><td>{n}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            <p className="m-0 text-slate-400">{t('总计从窗口创建到设备预计起播，未经回环测量。缺测项显示 —。', 'Total spans window creation to estimated playback start. No loopback measurement. Missing values appear as —.')}</p>
          </>
        ) : <p className="m-0 text-slate-400">{t('等待首轮对话结束。', 'Waiting for the first turn to finish.')}</p>}
      </StudioCard>

      <StudioCard title={t('实时运行状态', 'Live status')} icon={<Activity />} badge={
        notice ? <StatusPill label={t('上次数据', 'Previous data')} tone="warn" /> : <StatusPill label={t('内核已连接', 'Core connected')} tone="ok" />
      }>
        <dl className="diagnostic-status">
          <dt>{t('LLM 请求', 'LLM request')}</dt><dd>{operatorLabel(llmLabels[data.llm])}</dd>
          <dt>{t('语音合成', 'Speech synthesis')}</dt><dd>{tts.ready ? t('就绪', 'Ready') : t('未就绪', 'Not ready')} · PID {tts.pid || '—'} {t('· 重启', '· Restarts')} {tts.restarts} {t('次', '')}</dd>
          <dt>{t('音频设备', 'Audio device')}</dt><dd>{device.ready ? t('就绪', 'Ready') : t('未就绪', 'Not ready')} · PID {device.pid || '—'} {t('· 欠载', '· Underruns')} {device.underruns} {t('次', '')}</dd>
          <dt>{t('在途音频', 'Buffered audio')}</dt><dd>{device.bufferedMs === null ? '—' : t(`约 ${ms(device.bufferedMs)} ms`, `~${ms(device.bufferedMs)} ms`)}</dd>
          <dt>{t('B 站 / 回放', 'Bilibili / replay')}</dt><dd>{operatorLabel(sources[input.source])} · {operatorLabel(inputStateLabel(input.state, input.source))}</dd>
          {data.externalSources?.length === 0 && <><dt>{t('外部输入', 'External inputs')}</dt><dd>{t('未启用', 'Disabled')}</dd></>}
          <dt>{t('共用队列', 'Shared queue')}</dt><dd>{t(`待处理 ${input.pending} 轮`, `Pending turns · ${input.pending}`)}</dd>
          <dt>{t('丢弃统计', 'Dropped events')}</dt>
          <dd>{drops.length === 0 ? '0' : drops.map(([key, count]) => (
            <div key={key}>{Object.hasOwn(dropNames, key) ? operatorLabel(dropNames[key]) : key} · {count}</div>
          ))}</dd>
          <dt>{t('记忆写入', 'Memory writes')}</dt><dd>{saved}{memory.pending && t(' · 待写入', ' · Unsaved')} {t('· 失败', '· Failures')} {memory.failures} {t('次', '')}</dd>
          {external ? <><dt>{t('渲染端', 'Renderer')}</dt><dd>{t('VTube Studio · 连接状态见 VTS 页', 'VTube Studio · Check the VTS tab for connection status')}</dd></> : <>
            <dt>{t('内核目标', 'Target model')}</dt><dd className="diagnostic-path studio-scroll">{data.modelUrl || t('未设置', 'Unset')}</dd>
            <dt>{t('本机舞台', 'Local stage')}</dt><dd className="diagnostic-path studio-scroll">{stage ? stage.renderedUrl || t('未加载模型', 'No model loaded') : t('尚未确认', 'Unconfirmed')}</dd>
            {stage?.failedUrl && <><dt>{t('加载失败', 'Load failed')}</dt><dd className="diagnostic-path studio-scroll text-rose-300">{stage.failedUrl}</dd></>}
          </>}
          <dt>{t('OBS 页面', 'OBS pages')}</dt><dd>{t('自报连接', 'Reported connections')} {data.obsConnections} {t('个 · 首帧未知', '· First frame unknown')}</dd>
        </dl>
      </StudioCard>
      {data.externalSources && data.externalSources.length > 0 &&
        <ExternalInputs rows={data.externalSources} stale={!!notice} />}
    </>
  )
}

export function DiagnosticsPanel({ ctx, trace, setTrace, ...selection }: {
  ctx: PanelContext; trace?: string
} & Selection) {
  return trace && setTrace ? <TracePanel key={trace} ctx={ctx} view={trace} change={setTrace} />
    : <LiveDiagnostics ctx={ctx} {...selection} setTrace={setTrace} />
}

function LiveDiagnostics({ ctx, ...selection }: { ctx: PanelContext } & Selection) {
  const [state, setState] = useState<Snapshot | keyof typeof messages>(ctx.connected ? 'loading' : 'offline')
  const [stage, setStage] = useState(ctx.stageModel ?? null)
  useEffect(() => watchDiagnostics(ctx, next => {
    if (typeof next !== 'string') setState({ data: next })
    else if (next === 'offline' || next === 'denied') setState(next)
    else setState(prev => typeof prev === 'string' ? next : { data: prev.data, notice: refreshLabels[next] })
  }), [ctx])
  useEffect(() => {
    setStage(ctx.stageModel ?? null)
    return ctx.bus.on('stage_model', setStage)
  }, [ctx])
  if (typeof state !== 'string') return <DiagnosticsReadout {...state} {...selection} stage={stage} />
  return (
    <StudioCard title={t('运行诊断', 'Diagnostics')} icon={<Activity />}>
      <p role="status" className="m-0 text-slate-400">{operatorLabel(messages[state])}</p>
    </StudioCard>
  )
}
