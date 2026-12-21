import { useEffect, useRef, useState } from 'react'
import { Bookmark, Download, History, ListFilter, Timer } from 'lucide-react'
import { paidOutcomes, timingStages } from '../../../contracts/diagnostics'
import { isRecapPage, recapLimits, type Recap, type RecapCommand, type RecapMark, type RecapPage } from '../../../contracts/recap'
import { watchOperatorResource, type ReadStatus } from '../state/operatorPolling'
import { StatusPill, StudioButton, StudioCard, StudioSelect } from '../ui/primitives'
import { stages } from './DiagnosticsPanel'
import { results } from './QueuePanel'
import type { PanelContext } from './shared'

const origins = { manual: '手动开始', input: '首条输入', idle: '首次暖场' }
const states = { active: '记录中', ended: '手动结束', exit: '退出结算', checkpoint: '仅恢复到上次保存' }
const notices: Record<ReadStatus, string> = {
  loading: '正在读取复盘…', offline: '内核已断开，重连后自动刷新。', denied: '需要重新登录操作员会话。',
  invalid: '复盘格式异常，正在重试。', failed: '暂时无法读取复盘，正在重试。',
}
const labels: Record<RecapMark['kind'], string> = {
  manual: '手动高光', gift: '礼物已回复', sc: 'SC 已回复', guard: '上舰已回复',
  quiet: '没有新输入', slow: '预计首声较慢', interrupted: '播报被打断', recovered: '打断后首次播完回复',
  timeout: '模型请求超时', astraTimeout: 'Astra 超时', fallback: '尝试备用模型',
  shortAudio: '合成音频偏短', underrun: '声卡欠载', audioError: '音频链路错误',
  failed: '回复未完成', partial: '仅确认部分播出', deviceExit: '声卡进程异常退出', ttsExit: '语音进程异常退出',
}
const filters = { all: '全部', highlights: '高光', issues: '异常', quiet: '冷场' }
const category = (kind: RecapMark['kind']) => kind === 'quiet' ? 'quiet' :
  ['manual', 'gift', 'sc', 'guard', 'recovered'].includes(kind) ? 'highlights' : 'issues'

function clock(ms: number) {
  const s = Math.floor(ms / 1000)
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, '0')).join(':')
}
function description(m: RecapMark) {
  if (m.kind === 'quiet' && m.duration !== undefined) return labels.quiet + ' · 至 ' + clock(m.ms + m.duration)
  if (m.kind === 'slow') return labels.slow + ' · ' + m.duration + ' ms' +
    (m.queue === undefined ? '' : '，排队 ' + m.queue + ' ms')
  return labels[m.kind]
}
function download(session: Recap, marks?: RecapMark[]) {
  const data = marks ? marks.map(m => clock(m.ms) + '  ' + description(m)).join('\r\n') : JSON.stringify(session, null, 2)
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([data], { type: marks ? 'text/plain;charset=utf-8' : 'application/json' }))
  link.download = 'cuetori-' + session.startedAt + (marks ? '-timeline.txt' : '-recap.json')
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

function Timeline({ session }: { session: Recap }) {
  const [filter, select] = useState<keyof typeof filters>('all')
  const marks = session.timeline.filter(m => filter === 'all' || category(m.kind) === filter)
  return <StudioCard title="高光时间线" icon={<ListFilter />} className="trace-card"
    badge={<StudioButton size="sm" disabled={!marks.length} onClick={() => download(session, marks)}>
      <Download size={14} />导出当前列表</StudioButton>}>
    <div className="queue-actions">
      {(Object.keys(filters) as (keyof typeof filters)[]).map(key =>
        <StudioButton size="sm" key={key} aria-pressed={key === filter} variant={key === filter ? 'primary' : 'default'}
          onClick={() => select(key)}>{filters[key]}</StudioButton>)}
      <span>{marks.length} 条</span>
    </div>
    <p className="m-0 text-slate-400">时间从本场记录开始算。高光包含手动标记和自动候选，冷场指连续 60 秒没有新输入。</p>
    {!!session.counts.omitted && <p role="status">已省略 {session.counts.omitted} 条较早的自动记录，手动标记保留。</p>}
    {!marks.length ? <p>这里还没有{filter === 'all' ? '' : filters[filter]}记录。</p> :
      <ol className="trace-timeline recap-list">{marks.map((m, i) =>
        <li key={i} data-alert={category(m.kind) === 'issues'} data-manual={m.kind === 'manual'}>
          <span>{clock(m.ms)}</span><div><strong>{description(m)}</strong></div>
        </li>)}</ol>}
  </StudioCard>
}

export function RecapReadout({ session }: { session: Recap }) {
  const { counts: c, paid, timing } = session
  const totals = [
    ['收到输入', c.chat + c.gift + c.guard + c.sc], ['选中', c.selected], ['确认播完', c.spoken],
    ['跳过或未回复', c.skipped], ['礼物合并', c.merged], ['暖场播完 / 触发', c.idleSpoken + ' / ' + c.idle],
  ]
  return <>
    <StudioCard title="互动概览" icon={<History />}
      badge={<StudioButton size="sm" onClick={() => download(session)}><Download size={14} />导出 JSON</StudioButton>}>
      <div className="diagnostic-summary recap-totals">
        {totals.map(([name, value]) => <div key={name}><span>{name}</span><strong>{value}</strong></div>)}
      </div>
      <p className="m-0">弹幕 {c.chat}　礼物 {c.gift}　上舰 {c.guard}　SC {c.sc}</p>
      <p className="m-0 text-slate-400">按输入事件统计，含重复消息。播完依据设备回执，暖场单列。仅字幕 {c.captionOnly} 轮。</p>
      <details><summary>付费互动结算 · {paid.replied} 次已回复</summary>
        <div className="recap-breakdown">{paidOutcomes.map(k => <span key={k}>{results[k]} {paid[k]}</span>)}</div>
      </details>
      <details><summary>播报与故障 · 打断 {c.interrupted} 次，恢复 {c.recovered} 次</summary>
        <div className="recap-breakdown">
          <span>模型超时 {c.timeout}</span><span>Astra 超时 {c.astraTimeout}</span><span>尝试回退 {c.fallback}</span>
          <span>短音频 {c.shortAudio}</span><span>声卡欠载 {c.underrun}</span><span>音频错误 {c.audioError}</span>
          <span>声卡进程退出 {c.deviceExit}</span><span>语音进程退出 {c.ttsExit}</span>
          <span>部分播出 {c.partial}</span><span>未完成 {c.failed}</span>
        </div>
        <p className="text-slate-400">按场次时间统计进程故障、欠载、短音频和 Astra 超时，可能包含试听或预热。</p>
      </details>
    </StudioCard>
    <StudioCard title="全场首声" icon={<Timer />} badge={<StatusPill label={timing.total.n + ' 个有效样本'} />}>
      <table className="diagnostic-timings" aria-label="全场各阶段耗时，单位毫秒">
        <thead><tr><th>环节 · ms</th><th>P50</th><th>P95</th><th>样本</th></tr></thead>
        <tbody>{timingStages.map(key => <tr key={key}>
          <th scope="row">{stages[key]}</th><td>{timing[key].p50 ?? '—'}</td><td>{timing[key].p95 ?? '—'}</td><td>{timing[key].n}</td>
        </tr>)}</tbody>
      </table>
      <p className="m-0 text-slate-400">总计从聚合窗口创建到设备预计起播。缺失阶段不计入样本，暖场和试听不计入耗时。</p>
    </StudioCard>
    <Timeline key={session.id} session={session} />
  </>
}

export function RecapPanel({ ctx }: { ctx: PanelContext }) {
  const [page, setPage] = useState<RecapPage>()
  const [notice, setNotice] = useState('正在读取复盘…')
  const [pin, setPin] = useState('')
  const [pending, setPending] = useState(false)
  const [marked, setMarked] = useState<{ id: string; ms: number }>()
  const poll = useRef<ReturnType<typeof watchOperatorResource> | null>(null)
  const action = useRef<RecapCommand | null>(null)
  useEffect(() => {
    const reader = watchOperatorResource(ctx, '/metrics?recap=1', isRecapPage, (data, error) => {
      const op = action.current
      action.current = null
      setPending(false)
      if (typeof data === 'string') {
        setNotice(error === 409 ? '场次已变化或高光已满，请刷新后重试。' : notices[data])
        if (data === 'offline' || data === 'denied') {
          setPage(undefined)
          setMarked(undefined)
        }
        return
      }
      setNotice('')
      setPage(data)
      const latest = data.sessions[0]
      if (op?.action === 'mark' && latest?.id === op.id) {
        const last = latest.timeline.findLast(m => m.kind === 'manual')
        if (last) setMarked({ id: latest.id, ms: last.ms })
      }
    })
    poll.current = reader
    return () => { reader.dispose(); poll.current = null }
  }, [ctx])
  const latest = page?.sessions[0]
  const current = latest?.status === 'active'
  const session = page?.sessions.find(r => r.id === pin) ?? latest
  const send = (op: RecapCommand['action']) => {
    const command = { action: op, id: latest?.id ?? null }
    if (poll.current?.post(command)) {
      action.current = command
      setPin('')
      setMarked(undefined)
      setPending(true)
    }
  }
  const disabled = !page || !!notice || pending
  const full = latest && latest.timeline.filter(m => m.kind === 'manual').length >= recapLimits.manual
  return <>
    <StudioCard title="直播复盘" icon={<History />} className="trace-card" badge={current ?
      <StatusPill tone="ok" pulse label={'记录中 · ' + clock(latest.elapsed)} /> : <StatusPill label="未记录" />}>
      {notice && <p role="status">{notice}</p>}
      {page && page.storage !== 'ok' && <p className="studio-error" role="alert">{page.storage === 'invalid' ?
        '原有存档无法读取，已保留原文件。本次只在内存中记录，请在退出前导出。' :
        '本地保存失败，请检查运行目录并在退出前导出。'}</p>}
      {page && <div className="queue-actions">{current ? <>
        <StudioButton size="sm" variant="primary" disabled={disabled || full} onClick={() => send('mark')}>
          <Bookmark size={14} />{full ? '高光已满' : '标记本场高光'}</StudioButton>
        <StudioButton size="sm" disabled={disabled} onClick={() => send('end')}>结束本场记录</StudioButton>
      </> : <StudioButton size="sm" variant="primary" disabled={disabled} onClick={() => send('start')}>开始记录</StudioButton>}</div>}
      {session?.status === 'active' && marked?.id === session.id &&
        <p className="m-0" role="status">高光已标记于 {clock(marked.ms)}，3 秒内重复标记会合并。</p>}
      {page && <p className="m-0 text-slate-400">{current ? '内核正常退出时自动结算。结束记录不会停止直播。' :
        page.automatic ? '首条输入或首次暖场会自动开始。需要对齐回放时，请在 OBS 开录时点「开始记录」。' :
        '已停止自动记录。下一场请手动开始，或重启内核。'} 本地保留最近 {recapLimits.sessions} 场。</p>}
      {session && page && <>
        <StudioSelect aria-label="查看场次" value={session.id} onChange={e => setPin(e.currentTarget.value)}>
          {page.sessions.map(s => <option key={s.id} value={s.id}>
            {s.replay ? '回放 · ' : ''}{new Date(s.startedAt).toLocaleString('zh-CN', { hour12: false })} · {states[s.status]}
          </option>)}
        </StudioSelect>
        <p className="m-0">计时起点 · {origins[session.origin]}　场次时长 · {clock(session.elapsed)}</p>
      </>}
    </StudioCard>
    {session && <RecapReadout session={session} />}
  </>
}
