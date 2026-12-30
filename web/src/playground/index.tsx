import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Check, ChevronRight, CircleStop, Copy, FlaskConical, Gift, Languages, MessageSquareText,
  Pause, Play, Plus, Radio, ReceiptText, Send, Timer, X } from 'lucide-react'
import { type Action, type Kind, type Options, type Snapshot, viewers, type Viewer } from '../../../contracts/playground'
import { version } from '../../../package.json'
import mark from '../assets/cuetori.svg?inline'
import { setLocale, t, useLocale } from '../locale'
import './style.css'

declare global {
  interface Window {
    playground: {
      start(options: Options): Promise<{ id?: number; error?: string; replaced?: boolean }>
      send(id: number, action: Action): Promise<boolean>
      subscribe(cb: (id: number, snapshot: Snapshot | null, issue?: string) => void): () => void
    }
  }
}

function explain(code: string) {
  switch (code) {
    case 'model_config': return t('检查接口地址、模型名和密钥。', 'Check the endpoint, model name and key.')
    case 'audio_config': return t('请重新选择可信的本地 JSON，检查配置和路径。', 'Select a trusted local JSON again. Check the settings and paths.')
    case 'audio_tts': case 'synthesis_failed': return t('请检查 Cosy、权重和音色，或新建模拟会话。', 'Check Cosy, weights and voice, or start a simulated session.')
    case 'audio_device': case 'audio_error': case 'end_failed': return t('请检查输出设备，或新建静音会话。', 'Check the output device or start a silent session.')
    case 'audio_close': case 'worker_exit': return t('未确认安全退出。请关闭窗口，核对设备后重新进入。', 'Clean shutdown was not confirmed. Close this window and check the device before reopening.')
    case 'first_token': return t('已发送请求，首个 token 超时。换个观众再发一条。', 'First token timed out after the request was sent. Try another viewer.')
    case 'timeout': case 'llm_error': return t('模型请求失败。请检查接口、额度与密钥。', 'Model request failed. Check the endpoint, quota and key.')
    case 'invalid_action': return t('操作无效。请检查当前会话。', 'Action unavailable. Check the current session.')
    case 'blocked': return t('回复被内容过滤拦截。', 'The reply was blocked by the content filter.')
    case 'reply_failed': return t('回复未完成。请检查模型和音频。', 'Reply incomplete. Check the model and audio.')
    default: return t('无法启动独立测试。请检查运行目录后重试。', 'Could not start an isolated test. Check the runtime folder and retry.')
  }
}

function label(code?: string) {
  const names: Record<string, string> = {
    chat: t('弹幕', 'Chat'), gift: t('星星礼物', 'Star gift'), sc: t('付费留言', 'Paid chat'),
    spoken: t('全部确认', 'Full reply'), partial: t('部分确认', 'Partial'), caption_only: t('仅字幕', 'Captions only'),
    unconfirmed: t('未确认', 'Unconfirmed'), revoked: t('已撤回', 'Withdrawn'), replied: t('已回复', 'Replied'),
    failed: t('失败', 'Failed'), expired: t('过期', 'Expired'), cancelled: t('已取消', 'Cancelled'),
    interrupted: t('已打断', 'Interrupted'), overflow: t('队列已满', 'Queue full'), filtered: t('被过滤', 'Filtered'),
    playout: t('已起播', 'Started'), request_flushed: t('已发送请求', 'Request sent'), selected: t('已选中', 'Selected'),
    retry: t('重排', 'Requeued'), merged: t('已合并', 'Merged'), pending_expired: t('排队过期', 'Expired in queue'),
    received: t('已收件', 'Received'), queued: t('排队', 'Queued'), peer: t('旁观', 'Peer'),
    recent_viewer: t('观众冷却中', 'Viewer cooldown'), duplicate: t('重复', 'Duplicate'),
    auth_failed: t('认证失败', 'Authentication failed'), cooldown: t('冷却中', 'Cooldown'),
    requesting: t('请求中', 'Requesting'), receiving: t('接收中', 'Receiving'), idle: t('空闲', 'Idle'),
  }
  return code && (names[code] ?? code)
}

function App() {
  const english = useLocale() === 'en'
  const [viewer, setViewer] = useState<Viewer>('Ava')
  const [kind, setKind] = useState<Kind>('chat')
  const [draft, setDraft] = useState('')
  const [state, setState] = useState<Snapshot>()
  const [issue, setIssue] = useState('')
  const [busy, setBusy] = useState(false)
  const [setupIssue, setSetupIssue] = useState('')
  const [advanced, setAdvanced] = useState(false)
  const [audio, setAudio] = useState(false)
  const [scenario, setScenario] = useState('CT-01')
  const [copied, setCopied] = useState(false)
  const session = useRef(0)
  const setup = useRef<HTMLDialogElement>(null)
  const feedback = useRef<HTMLDialogElement>(null)
  const preview = useRef<HTMLTextAreaElement>(null)
  const [report, setReport] = useState('')

  function detach() {
    session.current = 0
    setState(undefined)
  }

  async function start(options: Options) {
    setBusy(true)
    setSetupIssue('')
    setReport('')
    try {
      const result = await window.playground.start(options)
      if (result.id) {
        // The first snapshot can arrive on either side of the IPC response.
        if (session.current !== result.id) detach()
        setCopied(false)
        setDraft('')
        setViewer('Ava')
        setKind('chat')
        setScenario(options.model || options.audio ? 'Custom' : 'CT-01')
        setup.current?.close()
      } else {
        if (result.replaced) detach()
        if (result.error === 'cancelled') return
        const error = result.error || 'start_failed'
        if (!result.replaced && setup.current?.open) setSetupIssue(error)
        else setIssue(error)
      }
    } catch { setIssue('start_failed') }
    finally { setBusy(false) }
  }
  useEffect(() => {
    const unsubscribe = window.playground.subscribe((id, snapshot, error) => {
      if (id < session.current) return
      if (snapshot) {
        if (id !== session.current) setIssue('')
        session.current = id
        setState(snapshot)
      }
      if (error === 'worker_exit') {
        detach()
        setup.current?.close()
      }
      if (error) setIssue(error)
    })
    void start({})
    return unsubscribe
  }, [])
  useEffect(() => { document.title = 'CueTori · ' + t('交互式测试', 'Interactive test') }, [english])

  async function send(action: Action) {
    const id = session.current
    if (!id) return
    try {
      if (await window.playground.send(id, action)) {
        if (id !== session.current) return
        setIssue('')
        if (action.op === 'timeout') setScenario('CT-02')
        if (action.op === 'chat' || action.op === 'sc') setDraft(current => current === action.text ? '' : current)
        return
      }
    } catch { /* handled below */ }
    if (id === session.current) setIssue('invalid_action')
  }
  const status = state?.status
  const error = state?.error === 'audio_close' ? state.error : issue || state?.error
  const unsafe = error === 'worker_exit' || error === 'audio_close'
  const mode = state?.mode
  const live = mode?.model || !!mode?.audio
  const active = !busy && !!state && !unsafe
  const current = status?.current
  const last = state?.memory[0]
  const receipt = state?.segments.findLast(s => s.started)
  const reportText = 'CueTori ' + version + ' / ' + scenario + '\n' +
    (scenario === 'CT-01' ? 'Send chat. Stop current after segment 2 starts. Expect partial delivery of segment 1 only.'
      : scenario === 'CT-02' ? 'Arm timeout, send chat, then retry with another viewer. Expect first_token, then recovery.'
        : 'Describe your steps and expected result manually.') + '\n' + report
  const simulated = t('模拟', 'Simulated')

  return <main>
    <header>
      <strong className="brand"><img src={mark} width={34} height={34} alt="" />CueTori</strong>
      <span>{t('交互式测试', 'Interactive test')}</span>
      <nav>
        <button onClick={() => setLocale(english ? 'zh-CN' : 'en')}><Languages/>{english ? '中文' : 'English'}</button>
        <button disabled={busy || !state} onClick={() => {
          setCopied(false); setReport(state?.feedback ?? ''); feedback.current?.showModal()
        }}><ReceiptText/>{t('预览反馈', 'Preview feedback')}</button>
        <button disabled={busy || unsafe} onClick={() => setup.current?.showModal()}><Plus/>{t('新建会话', 'New session')}</button>
      </nav>
    </header>
    {mode ? <div className="mode">
      <strong><FlaskConical/>{live ? t('独立测试', 'Isolated test') : t('离线 · 静音', 'Offline · Silent')}</strong>
      <span>{t('模型', 'Model')} · {mode.model ? t('用户接口', 'User endpoint') : simulated}</span>
      <span>TTS · {state?.ttsReady === false ? t('不可用', 'Unavailable') : mode.audio ? 'Cosy' : simulated}</span>
      <span>{t('播放', 'Playback')} · {state?.deviceReady === false ? t('不可用', 'Unavailable') : mode.audio === 'audible' ? t('真实出声', 'Audible') : simulated}</span>
    </div> : <div className="mode">{t('当前无会话', 'No active session')}</div>}
    {mode && <section className="guide">
      <div><small>{t('动手试试', 'TRY IT')}</small>
      <h1>{live ? t('查看真实回执', 'Inspect playback receipts') : t('打断第二句', 'Stop the second sentence')}</h1></div>
      <p>{live ? t('输入仅用于当前会话。服务可能收费，英语发音未验证。', 'Inputs stay in this session and go to selected services. Charges may apply. English speech is unverified.') :
        t('发条弹幕，等第 2 段起播后点「只停当前」。再看看记忆里留下了哪一句。', 'Send a chat. When segment 2 starts, choose Stop current. Check which sentence made it into memory.')}</p>
    </section>}
    {busy && <p role="status">{t('正在准备独立会话…', 'Preparing an isolated session…')}</p>}
    {error && <p role="alert">{explain(error)} <code>{error}</code></p>}
    <div className="columns">
      <div>
        <section>
          <h2><MessageSquareText/>{t('虚构观众', 'Fictional viewers')}</h2>
          <div className="viewers">{viewers.map(name => <button key={name} aria-pressed={viewer === name} onClick={() => setViewer(name)}>
            <b>{name[0]}</b>{name}
          </button>)}</div>
          <form onSubmit={e => { e.preventDefault(); if (active) void send({ op: kind, viewer, text: draft }) }}>
            <div className="kinds">{(['chat', 'gift', 'sc'] as const).map(k => <button type="button" key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>
              {k === 'gift' && <Gift/>}{label(k)}
            </button>)}</div>
            {kind === 'gift' ? <p className="star">★ Star × 1</p> :
              <input aria-label={label(kind)} autoComplete="off" value={draft} onChange={e => setDraft(e.target.value)} maxLength={240}
                placeholder={t('输入任意测试消息…', 'Type a message…')}/>}
            <div className="row">
              <small>{kind === 'chat' ? t('换个观众可避开冷却', 'Switch viewers during cooldown') :
                t('虚构金额，不扣费', 'Fictional amount, no payment') + (kind === 'sc' ? ' · 30' : '')}</small>
              <button className="primary" disabled={!active || (kind !== 'gift' && !draft.trim())}><Send/>{t('发送', 'Send')}</button>
            </div>
          </form>
          <button className="plain" disabled={!active || mode?.model || state?.timeout} onClick={() => send({ op: 'timeout' })}>
            <Timer/>{state?.timeout ? t('下次请求将超时', 'Timeout armed') : t('模拟下一次模型超时', 'Timeout next request')}
          </button>
          {state?.inputs.length ? <ul className="scroll">{state.inputs.map(row =>
            <li key={row.id}><div><strong>{row.viewer}</strong> · {label(row.kind)} · {label(row.last)}
              <p>{row.kind === 'gift' ? 'Star × 1' : row.text}</p></div>
              <button disabled={!active} onClick={() => send({ op: 'revoke', id: row.id })}>{t('撤回', 'Withdraw')}</button></li>)}</ul> : null}
        </section>
      </div>
      <div>
        <section className="play">
          <div className="row"><h2><Radio/>{t('回复分段', 'Reply segments')}</h2>
            <span className="pill">{current?.nickname ?? label(status?.llm) ?? '…'}</span></div>
          <div className="segments" aria-live="polite">
            {state?.segments.length ? state.segments.map(seg => <div key={seg.index} className={seg.started ? 'started' : ''}>
              <b>{seg.index + 1}</b><div><small>{seg.started ? t('已起播', 'Started') : t('等待起播回执', 'Awaiting start receipt')}</small>{seg.text}</div>
            </div>) : <p>{status?.busy ? t('正在等待模型…', 'Waiting for the model…') : t('发出消息后，在这里跟踪起播回执。', 'Send a message to see actual start receipts here.')}</p>}
          </div>
          <div className="row">
            <small>{current && receipt ? t('最近起播段 ', 'Last start · segment ') + (receipt.index + 1) : t('起播不代表播完', 'Started does not mean finished')}</small>
            <button className="stop" disabled={!active} onClick={() => send({ op: 'current' })}><CircleStop/>{t('只停当前', 'Stop current')}</button>
          </div>
        </section>
        <section className="memory" aria-live="polite">
          <div className="row"><h2><Check/>{t('本次记忆', 'Session memory')}</h2><strong>{label(last?.delivery)}</strong></div>
          <p>{last ? last.said || t('没有确认的正文', 'No confirmed text') : t('回复结束后显示内核确认的正文。', 'Confirmed words appear when a turn ends.')}</p>
          {state && state.memory.length > 1 && <details><summary>{t('更早记录', 'Earlier replies')}</summary>
            {state.memory.slice(1).map((m, i) => <p key={i}>{m.nickname} · {label(m.delivery)} · {m.said}</p>)}</details>}
        </section>
        <section>
          <div className="row"><h2>{t('回复队列', 'Reply queue')} · {status?.waiting.length ?? 0}</h2>
            <button disabled={!active} onClick={() => send({ op: status?.paused ? 'resume' : 'pause' })}>
              {status?.paused ? <Play/> : <Pause/>}{status?.paused ? t('恢复', 'Resume') : t('暂停出队', 'Pause queue')}</button></div>
          <small>{status?.paused ? t('暂停中，等待项仍会过期', 'Paused. Waiting items can still expire.') :
              current ? t('正在回复 ', 'Replying to ') + current.nickname + ' · ' + label(current.kind) : label(status?.llm)}</small>
          {current && !status?.paused && <small>{state?.accepted ? t(' · 设备已接收音频', ' · Audio accepted') :
            t(' · 设备尚未接收音频', ' · Awaiting audio acceptance')}</small>}
          <ol>{status?.waiting.map((q, i) => <li key={q.id}>
            <div>{i + 1}. {q.nickname} · {label(q.kind)} · {q.kind === 'gift' ? 'Star' : q.text}
              {state?.requeued.includes(q.id) && <small> · {label('retry')}</small>}</div>
            {Math.ceil(q.remainingMs / 1000)}s</li>)}</ol>
          {status?.recentPaid.length ? <details open><summary>{t('虚构付费回执', 'Fictional paid receipts')}</summary>
            <ul className="scroll">{status.recentPaid.map(q => <li key={q.id}>{q.nickname} · {label(q.kind)}<strong>{label(q.outcome)}</strong></li>)}</ul></details> : null}
          <button className="plain" disabled={!active} onClick={() => send({ op: 'all' })}>{t('打断并清空队列与候选', 'Stop and clear queue and candidates')}</button>
        </section>
      </div>
    </div>
    <dialog ref={setup} onClose={() => { setup.current?.querySelector('form')?.reset(); setSetupIssue(''); setAdvanced(false); setAudio(false) }}>
      <form onSubmit={e => {
        e.preventDefault()
        const fields = new FormData(e.currentTarget)
        const read = (key: string) => String(fields.get(key) ?? '').trim()
        void start({
          ...(advanced && { model: { url: read('url'), name: read('model'), key: read('key') } }),
          ...(audio && { audio: fields.has('audible') ? 'audible' : 'silent' }),
        })
      }}>
        <div className="row"><h2>{t('新建会话', 'New session')}</h2><button type="button" aria-label={t('取消', 'Cancel')} disabled={busy} onClick={() => setup.current?.close()}><X/></button></div>
        <p>{t('将停止当前回复，清空等待、记忆和故障设置。默认全模拟，静音且不联网。', 'This stops the current reply and clears the queue, memory and injected faults. Defaults are simulated, silent and offline.')}</p>
        <label><input type="checkbox" checked={advanced} onChange={e => setAdvanced(e.target.checked)}/>{t('接入真实模型', 'Use a real model')}</label>
        {advanced && <>
          <p>{t('接口会收到提示词、输入和会话历史，可能收费。只使用可信地址。', 'The endpoint receives prompts, inputs and session history. Charges may apply. Use a trusted address.')}</p>
          <label>OpenAI Chat Completions<input type="url" name="url" placeholder="https://…/v1/chat/completions" required autoComplete="off"/></label>
          <label>{t('模型 ID', 'Model ID')}<input name="model" required maxLength={128} autoComplete="off"/></label>
          <label>API key<input type="password" name="key" required autoComplete="off"/></label>
        </>}
        <label><input type="checkbox" checked={audio} onChange={e => setAudio(e.target.checked)}/>{t('真实合成 · 本地 Cosy', 'Real synthesis · local Cosy')}</label>
        {audio && <>
          <p>{t('下一步选择可信的配置文件。将运行本地程序。英语发音和数字读法未验证。', 'Choose a trusted configuration file next. This runs local programs. English speech and number reading are unverified.')}</p>
          <label><input type="checkbox" name="audible"/>{t('在所选设备出声，注意直播误播', 'Play on the selected device. Check your live routing first.')}</label>
        </>}
        {(setupIssue || issue) && <p role="alert">{explain(setupIssue || issue)}</p>}
        <button className="primary" disabled={busy || unsafe}>{busy ? t('准备中…', 'Preparing…') : advanced || audio ? t('检查并确认', 'Review and confirm') : t('重置为离线模拟', 'Reset to offline')}<ChevronRight/></button>
      </form>
    </dialog>
    <dialog ref={feedback} onClose={() => setReport('')}>
      <div className="row"><h2>{t('英文反馈预览', 'Feedback preview')}</h2><button aria-label={t('关闭', 'Close')} onClick={() => feedback.current?.close()}><X/></button></div>
      <p>{t('仅含模拟角色、操作和结果代码。不含原文或密钥。不会自动上传。', 'Only fictional roles, actions and result codes. No message text or keys. Nothing is uploaded.')}</p>
      <select aria-label={t('场景', 'Scenario')} value={scenario} onChange={e => { setScenario(e.target.value); setCopied(false) }}>
        <option value="CT-01">CT-01 · Stop current</option><option value="CT-02">CT-02 · First token timeout</option><option>Custom</option>
      </select>
      <textarea ref={preview} readOnly rows={12} value={reportText}/>
      <button className="primary" onClick={async () => {
        preview.current?.select()
        try { await navigator.clipboard.writeText(reportText); setCopied(true) }
        catch { setCopied(document.execCommand('copy')) }
      }}><Copy/>{copied ? t('已复制', 'Copied') : t('复制反馈', 'Copy feedback')}</button>
      <p>{t('请检查后自行提交。英文入门附有故障与硬件反馈链接。', 'Review before posting. See the English guide for bug and hardware report links.')}</p>
    </dialog>
  </main>
}
createRoot(document.getElementById('app')!).render(<App/>)
