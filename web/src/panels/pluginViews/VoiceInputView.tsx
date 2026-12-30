import { t } from '../../locale'
import { operatorError, operatorLabel } from '../../operatorText'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Mic } from 'lucide-react'
import { SegmentedControl, StatusPill, StudioButton, StudioCard, StudioSelect } from '../../ui/primitives'
import type { PluginAdminViewProps } from './index'

const states = {
  loading: '加载模型中', error: '准备失败', ready: '麦克风关闭', opening: '正在打开',
  capturing: '正在采集', finishing: '整理定稿', closing: '正在关闭',
}
type Mode = 'talk' | 'listen'
type Engine = 'sensevoice' | 'vosk'
type Input = { index: number; name: string }
type Status = {
  state: keyof typeof states; message: string; preview: string; muted: boolean; devices: Input[]; senseVoiceError: string
}
type Outcome = 'ok' | 'failed' | 'ended' | 'stale'
type Capture = { session: string; mode: Mode; opened: Promise<Outcome>; ending: false | Promise<boolean> | 'unconfirmed' }

export function isVoiceStatus(data: unknown): data is Status {
  if (!data || typeof data !== 'object') return false
  const value = data as Partial<Status>
  return typeof value.state === 'string' && Object.hasOwn(states, value.state) &&
    typeof value.senseVoiceError === 'string' &&
    typeof value.message === 'string' && typeof value.preview === 'string' && typeof value.muted === 'boolean' &&
    Array.isArray(value.devices) && value.devices.length <= 64 && value.devices.every(device =>
      device && Number.isSafeInteger(device.index) && device.index >= 0 && typeof device.name === 'string')
}

export function VoiceInputView({ locked, callAdmin, visible = true }: PluginAdminViewProps & { visible?: boolean }) {
  const [status, setStatus] = useState<Status>()
  const [selected, setSelected] = useState('')
  const [mode, setMode] = useState<Mode>('talk')
  const [preferred, setPreferred] = useState<Record<Mode, Engine>>({ talk: 'sensevoice', listen: 'sensevoice' })
  const [error, setError] = useState('')
  const [phase, setPhase] = useState<'idle' | 'held' | 'stopping' | 'unconfirmed'>('idle')
  const holding = phase !== 'idle'
  const polling = visible || holding
  const current = useRef<Capture | null>(null)
  const revision = useRef(0)
  const device = status?.devices.find(d => String(d.index) === selected)
  const engine = status?.senseVoiceError ? 'vosk' : preferred[mode]
  const ready = !locked && !holding && !!device && status?.state === 'ready' && !status.muted

  const request = useCallback(async (action: string, payload?: object): Promise<Outcome> => {
    const version = ++revision.current
    const result = await callAdmin(action, payload)
    if (version !== revision.current) return 'stale'
    if (!result.ok || !isVoiceStatus(result.data)) {
      const ended = !result.ok && result.code === 'session_ended'
      const message = result.ok ? '语音插件返回格式异常。' : result.error
      // A best-effort cancel may find no session after a rejected begin or a failed pulse.
      setError(previous => ended && action === 'cancel' && previous ? previous : message)
      return ended ? 'ended' : 'failed'
    }
    setStatus(result.data)
    if (action === 'status' && current.current?.ending === 'unconfirmed' && result.data.state === 'ready') {
      current.current = null
      setError('')
      setPhase('idle')
    }
    return 'ok'
  }, [callAdmin])

  const end = useCallback((action: 'finish' | 'cancel' | 'refresh') => {
    const capture = current.current
    if (!capture) return
    if (capture.ending && capture.ending !== 'unconfirmed') return capture.ending
    // Keep the slot occupied so polling cannot supersede the release.
    if (capture.ending === 'unconfirmed') setError('')
    setPhase('stopping')
    // A fast release must not overtake begin on a second HTTP connection.
    capture.ending = capture.opened.then(async opened => {
      if (action !== 'refresh' && opened !== 'ended') {
        const result = await request(opened === 'ok' ? action : 'cancel', { session: capture.session })
        if (capture.mode === 'listen' && result === 'failed') {
          // Keep the stop control, but never renew a lease the operator tried to cancel.
          capture.ending = 'unconfirmed'
          setPhase('unconfirmed')
          return false
        }
        if (result !== 'ended') return result === 'ok'
      }
      // Keep device choices visible and block duplicate releases while refreshing.
      setStatus(previous => previous && { ...previous, state: 'closing', message: '', preview: '' })
      await request('status')
      return true
    }).finally(() => {
      if (capture.ending === 'unconfirmed') return
      current.current = null
      setPhase('idle')
    })
    return capture.ending
  }, [request])

  const begin = useCallback(() => {
    if (!ready || current.current || document.hidden) return
    setError('')
    setPhase('held')
    const session = crypto.randomUUID()
    const opened = request('begin', { session, device, mode, engine })
    const capture: Capture = { session, mode, opened, ending: false }
    current.current = capture
    void opened.then(result => {
      if (result !== 'ok' && current.current === capture) end('cancel')
    })
  }, [ready, device, mode, engine, request, end])

  useEffect(() => {
    if (!visible && current.current?.mode === 'talk') end('cancel')
  }, [visible, end])

  useEffect(() => {
    if (!polling) {
      // Forget the idle snapshot and ignore any status reply still in flight.
      revision.current++
      setStatus(undefined)
      return
    }
    let disposed = false
    let timer: number
    async function poll() {
      const capture = current.current
      if (capture && capture.ending !== 'unconfirmed') {
        if (await capture.opened === 'ok' && current.current === capture && !capture.ending && !disposed) {
          const result = await request('pulse', { session: capture.session })
          if (current.current === capture && !capture.ending && !disposed) {
            if (result === 'ended') end('refresh')
            else if (result === 'failed') end('cancel')
          }
        }
      } else await request('status')
      if (!disposed) timer = window.setTimeout(poll, 650)
    }
    void poll()
    const cancel = () => end('cancel')
    const desktopClose = (event: Event) => {
      const release = cancel()
      if (event instanceof CustomEvent && event.detail) event.detail.release = release
    }
    const blur = () => { if (current.current?.mode === 'talk') cancel() }
    const hide = () => { if (document.hidden) blur() }
    window.addEventListener('blur', blur)
    window.addEventListener('desktop-control-close', desktopClose)
    window.addEventListener('pagehide', cancel)
    document.addEventListener('visibilitychange', hide)
    return () => {
      disposed = true
      clearTimeout(timer)
      window.removeEventListener('blur', blur)
      window.removeEventListener('desktop-control-close', desktopClose)
      window.removeEventListener('pagehide', cancel)
      document.removeEventListener('visibilitychange', hide)
      cancel()
    }
  }, [polling, request, end])

  const state = status?.state ?? 'loading'
  const enginePending = state === 'loading' || state === 'error'
  const active = state === 'capturing'
  const frozen = holding || locked || state !== 'ready'
  const header = holding && mode === 'listen' && document.getElementById('studio-listen-status')
  const monitor = header && createPortal(<div className="studio-replies">
    <Mic size={15} aria-hidden="true" />
    <span role={phase === 'unconfirmed' ? 'alert' : 'status'}><StatusPill tone={phase === 'unconfirmed' ? 'err' : 'warn'}
      pulse={active && !status?.muted && phase === 'held'}
      label={phase === 'unconfirmed' ? t('停止失败，麦克风可能仍在采集', 'Stop failed. The microphone may still be recording.') : phase === 'stopping' ? t('正在停止监听', 'Stopping listener') : !active ? t('正在打开麦克风', 'Opening microphone') :
        status?.muted ? t('语音监听 · 回放避让中', 'Listening · Ignoring playback') : t('语音监听中', 'Listening')} /></span>
    <button type="button" className="reply-toggle" disabled={phase === 'stopping'}
      onClick={() => end('cancel')}>{phase === 'unconfirmed' ? t('重试停止', 'Retry stop') : t('停止监听', 'Stop listening')}</button>
  </div>, header)
  if (!visible) return monitor || null
  return <>{monitor}<StudioCard title={t('麦克风与对话', 'Mic and chat')} icon={<Mic />} badge={
    <StatusPill label={active && status?.muted ? t('回放避让中', 'Ignoring playback') : operatorLabel(states[state])}
      tone={state === 'error' ? 'err' : active ? 'warn' : 'muted'} />
  }>
    <StudioSelect aria-label={t('输入麦克风', 'Microphone')} value={selected} disabled={frozen}
      onChange={event => setSelected(event.currentTarget.value)}>
      <option value="">{t('选择 WASAPI 麦克风', 'Select a WASAPI microphone')}</option>
      {status?.devices.map(d => <option key={d.index} value={d.index}>{d.name} · #{d.index}</option>)}
    </StudioSelect>
    <SegmentedControl<Mode> value={mode} onChange={setMode} options={[
      { value: 'talk', label: t('按键对话', 'Push to talk'), disabled: frozen },
      { value: 'listen', label: t('仅监听', 'Listen only'), disabled: frozen },
    ]} />
    <StudioSelect aria-label={mode === 'talk' ? t('按键识别引擎', 'Push-to-talk engine') : t('监听识别引擎', 'Listening engine')}
      value={enginePending ? '' : engine} disabled={frozen || !!status?.senseVoiceError}
      onChange={event => setPreferred({ ...preferred, [mode]: event.currentTarget.value === 'vosk' ? 'vosk' : 'sensevoice' })}>
      {enginePending && <option value="">{state === 'loading' ? t('正在检查识别引擎…', 'Checking recognition engine…') : t('识别引擎不可用', 'Recognition engine unavailable')}</option>}
      <option value="sensevoice" disabled={!!status?.senseVoiceError}>SenseVoice Small · INT8 + VAD</option>
      <option value="vosk">{t('Vosk Small · 流式', 'Vosk Small · Streaming')}</option>
    </StudioSelect>
    {status?.senseVoiceError && <p className="plugin-help">{operatorError(status.senseVoiceError)}</p>}
    {mode === 'talk' ? <>
      <StudioButton variant={holding ? 'danger' : 'primary'} disabled={!ready && !holding}
        className="touch-none select-none" aria-pressed={holding}
        onPointerDown={e => {
          if (e.isPrimary && e.button === 0 && ready) {
            e.currentTarget.setPointerCapture(e.pointerId)
            begin()
          }
        }}
        onPointerUp={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) end('finish') }}
        onPointerCancel={() => end('cancel')} onLostPointerCapture={() => end('cancel')}
        onKeyDown={e => {
          if (e.key === 'Escape') { e.preventDefault(); end('cancel') }
          if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) begin() }
        }}
        onKeyUp={e => { if (e.code === 'Space') { e.preventDefault(); end('finish') } }}
        onBlur={() => end('cancel')}>
        {holding ? active ? t('松开提交', 'Release to send') : t('准备中…', 'Preparing…') : t('按住说话', 'Hold to talk')}
      </StudioButton>
      <p className="plugin-help">{t('按住按钮或聚焦后按住空格，显示「正在采集」后说话。松开按普通弹幕提交，Esc 取消，最长 30 秒。', 'Hold the button or focus it and hold Space. Speak when Recording appears. Release to send as a regular chat message. Esc cancels. Limit 30 seconds.')}</p>
    </> : <>
      <StudioButton variant={holding ? 'danger' : 'primary'} disabled={phase === 'stopping' || (!ready && !holding)}
        onClick={() => holding ? end('cancel') : begin()}>{holding ? t('停止监听', 'Stop listening') : t('开始监听', 'Start listening')}</StudioButton>
      <p className="plugin-help">{engine === 'sensevoice' ? t('连续说话时合并最近四段。', 'Combines up to four recent segments during continuous speech. ') : t('只保留最近一句。', 'Keeps the latest sentence only. ')}
        {t('定稿保留 15 秒，仅作回复背景，不触发接话。切换面板或最小化后仍会监听，点击控制台顶部「停止监听」可关闭并清空定稿。', 'Final transcripts provide context for 15 seconds without triggering replies. Listening continues across tabs and when minimized. Select Stop listening at the top to stop and clear transcripts.')}</p>
    </>}
    {error && <p role="alert" className="studio-error">{operatorError(error)}</p>}
    {status?.preview && <p className="plugin-help break-words">{t('最近定稿 ·', 'Latest transcript ·')} {status.preview}</p>}
    {status?.message && status.message !== error && <p role="status" className={state === 'error' ? 'studio-error' : 'plugin-help'}>{operatorError(status.message)}</p>}
    <p className="plugin-help">{t('请使用独立麦克风和耳机。角色播放时忽略输入。关闭或刷新控制台会停止采集。原始音频仅本地处理，转写文字可发送给当前回复模型。', 'Use a separate mic and headphones. Input is ignored during avatar playback. Closing or refreshing the console stops capture. Audio stays local. Transcripts may go to the current reply model.')}</p>
  </StudioCard></>
}
