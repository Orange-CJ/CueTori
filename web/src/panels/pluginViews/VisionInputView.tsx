import { t } from '../../locale'
import { operatorError } from '../../operatorText'
import { useEffect, useState } from 'react'
import { Monitor } from 'lucide-react'
import { StatusPill, StudioButton, StudioCard, StudioSelect } from '../../ui/primitives'
import type { PluginAdminViewProps } from './index'

type WindowChoice = { id: string; name: string }
type Backend = 'cpu' | 'gpu' | 'astra'
type Status = {
  backend: Backend
  window: string; stopping: boolean; paused: boolean; message: string
  preview: string; ageMs: number | null; count: number
}

function isStatus(data: unknown): data is Status {
  if (!data || typeof data !== 'object') return false
  const s = data as Partial<Status>
  return (s.backend === 'cpu' || s.backend === 'gpu' || s.backend === 'astra') &&
    typeof s.window === 'string' && typeof s.stopping === 'boolean' && typeof s.paused === 'boolean' &&
    typeof s.message === 'string' && typeof s.preview === 'string' && Number.isSafeInteger(s.count) &&
    (s.ageMs === null || Number.isSafeInteger(s.ageMs))
}

type VisionProps = Pick<PluginAdminViewProps, 'locked' | 'callAdmin'> & { cloud?: boolean }

export function VisionInputView({ locked, callAdmin, cloud = false }: VisionProps) {
  const [windows, setWindows] = useState<WindowChoice[]>([])
  const [selected, setSelected] = useState('')
  const [device, setDevice] = useState<'cpu' | 'gpu'>('cpu')
  const backend = cloud ? 'astra' : device
  const [allowAstra, setAllowAstra] = useState(false)
  const [status, setStatus] = useState<Status | null>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [readError, setReadError] = useState('')

  useEffect(() => {
    if (pending) return
    const controller = new AbortController()
    let timer: number
    async function poll() {
      const result = await callAdmin('status', undefined, controller.signal)
      if (controller.signal.aborted) return
      const data = result.ok ? result.data : null
      if (data && typeof data === 'object' && 'session' in data && 'backends' in data &&
          Array.isArray(data.backends) && (data.session === null || isStatus(data.session))) {
        setAllowAstra(data.backends.includes('astra'))
        setStatus(data.session)
        setReadError('')
      } else {
        setStatus(undefined)
        setReadError(result.ok ? '识图状态格式异常。' : result.error)
      }
      timer = window.setTimeout(poll, 500)
    }
    void poll()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [callAdmin, pending])

  async function request(action: 'windows' | 'begin' | 'stop') {
    setPending(true)
    setError('')
    const result = await callAdmin(action, action === 'begin' ? { id: selected, backend } : undefined)
    if (!result.ok) setError(result.error)
    else if (action === 'windows') {
      setSelected('')
      const items = result.data
      if (Array.isArray(items) && items.length <= 64 &&
          items.every(w => w && typeof w.id === 'string' && typeof w.name === 'string')) {
        setWindows(items)
        if (!items.length) setError('没有可选的窗口，请确认游戏未最小化。')
      } else setError('窗口列表格式异常。')
    } else if (isStatus(result.data)) {
      setStatus(result.data)
      setSelected('')
      setWindows([])
    }
    setPending(false)
  }

  const running = !!status?.window
  const inUse = running && (status.backend === 'astra') !== cloud
  const disabled = locked || pending || status === undefined || status?.stopping
  return <StudioCard title={cloud ? t('Astra · 云端看图', 'Astra · Cloud vision') : t('窗口与识图', 'Window and vision')} icon={<Monitor />} badge={
    <StatusPill tone={running ? 'info' : 'muted'} label={status?.stopping ? t('正在停止', 'Stopping') :
      inUse ? t('采集中', 'Capturing') : running ? status?.paused ? t('避让 Cosy 中', 'Yielding to Cosy') : cloud ? t('云端看图已开启', 'Cloud vision on') : t('识图已开启', 'Vision on') : t('未采集', 'Capture off')} />
  }>
    {inUse ? <p className="plugin-help">{cloud
      ? t('本地识图正在使用窗口。请先在「插件 → 本地识图」停止识图，再开启云端看图。', 'Local vision is using the window. Stop it under Plugins → Local vision before starting cloud vision.')
      : t('Astra 正在使用窗口。请先在「路由 → Astra · 云端看图」停止采集，再开启本地识图。', 'Astra is using the window. Stop capture under Routing → Astra · Cloud vision before starting local vision.')}</p>
    : running ? <>
      <p className="break-words">{status.backend.toUpperCase()} · {status.window}</p>
      <StudioButton variant="danger" disabled={disabled} onClick={() => void request('stop')}>
        {cloud ? t('停止云端看图', 'Stop cloud vision') : t('停止识图', 'Stop vision')}
      </StudioButton>
      <p className="plugin-help break-words">{cloud ? t('游戏弹幕按需发送画面给 OpenAI，普通弹幕只发文字。', 'Game-related chat sends frames to OpenAI as needed. Other chat sends text only.') : status.preview && status.ageMs !== null
        ? t(`画面摘要 · ${status.ageMs} ms 前采集 · ${status.preview}`, `Frame summary · ${status.ageMs} ms ago · ${status.preview}`) : t('暂无有效摘要', 'No current summary')}</p>
    </> : cloud && !allowAstra ? <p className="plugin-help">{status === undefined
      ? t('正在确认采集状态…', 'Checking capture status…') : t('当前内核未开放云端看图，请核对 Astra 设置并重启内核。', 'Cloud vision unavailable. Check Astra settings and restart the core.')}</p> : <>
      {!cloud && <StudioSelect aria-label={t('识图设备', 'Vision device')} value={device} disabled={disabled}
        onChange={event => setDevice(event.currentTarget.value === 'gpu' ? 'gpu' : 'cpu')}>
        <option value="cpu">{t('CPU · 384×216 · 每 3 秒一帧', 'CPU · 384×216 · 1 frame every 3 seconds')}</option>
        <option value="gpu">{t('GPU 独显 · 640×360 · 每秒一帧', 'Dedicated GPU · 640×360 · 1 frame per second')}</option>
      </StudioSelect>}
      <p className="plugin-help">{cloud
        ? t('开始后，判定为游戏相关的弹幕会把所选窗口的 1–2 张画面发给 OpenAI。请避开敏感信息。', 'Once enabled, chat classified as game-related sends 1–2 images of the selected window to OpenAI. Keep sensitive information out of view.')
        : backend === 'cpu'
        ? t('低优先级，4 线程，摘要最多保留 4 秒。', 'Low priority, 4 threads. Summaries expire in 4 seconds.')
        : t('需至少 1480 MiB 空闲显存，摘要最多保留 2 秒。', 'Requires 1480 MiB free VRAM. Summaries expire in 2 seconds.')}</p>
      <StudioSelect aria-label={t('游戏窗口', 'Game window')} value={selected} disabled={disabled}
        onChange={event => setSelected(event.currentTarget.value)}>
        <option value="">{t('请先刷新并选择游戏窗口', 'Refresh and select a game window')}</option>
        {windows.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
      </StudioSelect>
      <div className="plugin-actions">
        <StudioButton disabled={disabled} onClick={() => void request('windows')}>{t('刷新窗口', 'Refresh windows')}</StudioButton>
        <StudioButton variant="primary" disabled={disabled || !selected} onClick={() => void request('begin')}>
          {cloud ? t('开启云端看图', 'Enable cloud vision') : t('开始识图', 'Start vision')}
        </StudioButton>
      </div>
    </>}
    {status?.message && (status.backend === 'astra') === cloud && <p role="status" className="plugin-help">{operatorError(status.message)}</p>}
    {(error || readError) && <p role="alert" className="studio-error">{operatorError(error || readError)}</p>}
    {!inUse && <p className="plugin-help">{t('仅采集所选窗口，离开本页后继续运行。最小化时清空缓存。换窗口前请先停止。', 'Only the selected window is captured. Capture continues after leaving this tab. Minimizing clears the cache. Stop capture before switching windows. ')}
      {cloud ? t('已发送的图片无法撤回。', 'Sent images cannot be recalled.') : t('CPU 和 GPU 在本机识图，摘要会随对话发给回复模型。', 'CPU and GPU vision run locally. Summaries go to the reply model with the conversation.')}</p>}
  </StudioCard>
}
