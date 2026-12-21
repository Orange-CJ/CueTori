import { useEffect, useRef, useState } from 'react'
import { ArrowRight, Check, ChevronLeft, ExternalLink, FolderOpen, LoaderCircle, RefreshCw, Volume2, X } from 'lucide-react'

type Action = 'scan' | 'cuda' | 'model' | 'voice' | 'downloadCuda' | 'downloadModel' | 'verify' | 'preview' | 'cancel' | 'save'
type Item = 'python' | 'worker' | 'cuda' | 'model' | 'voice'
type Scan = {
  checks: Record<Item, { state: 'found' | 'attention' | 'missing'; detail: string; name?: string }>
  outputs: { name: string; index: number; default: boolean }[]
}
type Result = Partial<Scan> & { error?: string; verified?: string; played?: boolean; saved?: boolean }
export type SetupRequest = (action: Action, device?: number | null) => Promise<Result>
const labels = { python: 'Python 音频组件', worker: 'Cosy 语音组件', cuda: 'CUDA 12.8', model: '语音权重', voice: '参考音色' }
const pages = ['检查环境', '准备音色', '试听并保存']
const files: Item[][] = [['python', 'worker', 'cuda'], ['model', 'voice']]

export function VoiceSetup({ request, close }: { request: SetupRequest; close(saved: boolean): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [step, setStep] = useState(0)
  const [scan, setScan] = useState<Scan>()
  const [device, setDevice] = useState<number | null>(null)
  const [busy, setBusy] = useState<Action>()
  const [error, setError] = useState('')
  const [played, setPlayed] = useState(false)
  const [saved, setSaved] = useState(false)
  const [output, setOutput] = useState('')
  const cancelled = useRef(false)
  const ready = (i: number) => files[i].every(id => scan?.checks[id].state === 'found')
  const auditioning = busy === 'verify' || busy === 'preview'

  async function run(action: Action) {
    if (busy) return
    setBusy(action)
    cancelled.current = false
    setError('')
    if (action !== 'save') setPlayed(false)
    try {
      let result = await request(action, action === 'verify' ? device : undefined)
      if (result.checks && result.outputs) {
        setScan({ checks: result.checks, outputs: result.outputs })
        if (device !== null && !result.outputs.some(d => d.index === device &&
          d.name === scan?.outputs.find(item => item.index === device)?.name)) {
          setDevice(null)
          setError('之前选择的设备不可用，请重新确认输出。')
        }
        const missing = files.findIndex(group => group.some(id => result.checks![id].state !== 'found'))
        if (missing >= 0 && missing < step) setStep(missing)
      }
      if (result.verified && !cancelled.current) {
        setOutput(result.verified)
        setBusy('preview')
        result = await request('preview')
      }
      if (cancelled.current) return setError('已停止试听。')
      if (result.played) setPlayed(true)
      if (result.saved) setSaved(true)
      if (result.error) setError(result.error)
    } catch {
      setError('操作未完成，请重新检查或重启试播。')
    } finally {
      setBusy(undefined)
    }
  }

  useEffect(() => {
    dialog.current?.showModal()
    void run('scan')
  }, [])
  useEffect(() => { dialog.current?.querySelector('.guide-body')?.scrollTo(0, 0) }, [step])

  const message = error || (busy === 'verify' ? '正在校验权重、音色、显卡和声卡…'
    : busy === 'preview' ? '正在预热并播放试听，首次加载可能需要几十秒。'
    : busy === 'save' ? '正在创建配置…'
    : busy ? '正在检查本机…'
    : played ? '设备已完成播放。确认听到后再保存。'
    : step < 2 ? '保存前不会改变现有设置。' : '请先调低音量。试听不会连接直播间。')

  return <dialog ref={dialog} className="voice-setup" aria-labelledby="voice-title"
    onCancel={event => { if (busy) event.preventDefault() }} onClose={() => close(saved)}>
    <div className="guide">
      <header>
        <div><div className="eyebrow">本机语音 · CosyVoice3</div>
          <h2 id="voice-title">{saved ? '语音配置已保存' : '让应声雀说第一句话'}</h2></div>
        <button className="icon" disabled={!!busy} aria-label="关闭向导" onClick={() => close(saved)}><X /></button>
      </header>
      {saved ? <>
        <div className="guide-body">
          <p>下次双击 CueTori 就能直接进入控制台。请保留刚才选用的权重和音色文件。</p>
          <p className="extra">在「路由 → 采样参数」可以再次试听。自动回复还需配置模型接口和直播间。</p>
        </div>
        <footer><button className="secondary" onClick={() => close(true)}>返回试播</button>
          <button className="primary" onClick={() => void window.rehearsal!.studio!()}>进入控制台<ArrowRight /></button></footer>
      </> : <>
        <div className="steps">{pages.map((page, i) => <span key={page} data-active={step >= i} aria-current={step === i ? 'step' : undefined}>
          <b>{step > i ? <Check /> : i + 1}</b>{page}</span>)}</div>
        <div className="guide-body">
          {step < 2 ? <>
            <p>{step === 0 ? '无需直播间、API 密钥或 Live2D。把 Python 和 Cosy 包解压到与主包相同的父目录，然后重新检查。'
              : '选择两个 GGUF 文件。向导会记住位置，不复制大文件。请先把文件放到长期使用的目录。'}</p>
            <ol>{files[step].map(id => {
              const item = scan?.checks[id]
              const ok = item?.state === 'found'
              return <li key={id} data-check={item?.state}>
                <span className="check-icon">{ok ? <Check /> : <FolderOpen />}</span>
                <div><strong>{labels[id]}</strong>
                  <p>{item?.name || (ok ? '已找到' : item?.detail || '正在检查…')}</p>
                  {id === 'cuda' && !ok && <button className="file-link" disabled={!!busy} onClick={() => run('downloadCuda')}>前往 NVIDIA 下载<ExternalLink /></button>}
                  {id === 'model' && <button className="file-link" disabled={!!busy} onClick={() => run('downloadModel')}>下载指定 F16 权重 · 约 1.6 GB<ExternalLink /></button>}
                </div>
                {(id === 'model' || id === 'voice' || id === 'cuda') &&
                  <button className="secondary" disabled={!!busy} onClick={() => run(id)}>{ok ? '更换' : id === 'cuda' ? '选择目录' : '选择文件'}</button>}
              </li>
            })}</ol>
            <p className="extra">{step === 0 ? '需要 NVIDIA 显卡和驱动。若已安装 CUDA，请选择可信的 CUDA 12.8 安装目录或其中的 bin 文件夹。'
              : '请使用有权用于语音合成的 CosyVoice3 参考音色（prompt_speech）。只有 WAV 录音时需要先提取音色，修改扩展名无效。'}</p>
          </> : <>
            <label className="output">播放设备
              <select disabled={!!busy} value={device ?? ''} onChange={e => {
                setDevice(e.target.value === '' ? null : Number(e.target.value))
                setPlayed(false)
                setError('')
              }}>
                <option value="">跟随系统默认输出</option>
                {scan?.outputs.map(d => <option value={d.index} key={d.index}>{d.name}{d.default ? '（默认）' : ''}</option>)}
              </select>
            </label>
            <div className="try-voice"><Volume2 /><strong>你好，这是当前音色的试听。</strong>
              <p>{busy === 'preview' || played ? output : '声音将从上方设备播放。选了虚拟声卡时，耳机可能听不到。'}</p>
              {auditioning ? <button className="secondary" onClick={() => {
                cancelled.current = true
                void request('cancel').catch(() => setError('无法停止试听，请关闭试播窗口。'))
              }}>停止试听</button>
                : <button className={played ? 'secondary' : 'primary'} disabled={!!busy} onClick={() => run('verify')}>
                  <Volume2 />{played ? '再听一次' : '检查并试听'}</button>}
            </div>
          </>}
          <button className="file-link refresh" disabled={!!busy} onClick={() => run('scan')}><RefreshCw />{step === 2 ? '刷新设备' : '重新检查'}</button>
        </div>
        <footer>
          {step > 0 && <button className="back" disabled={!!busy} onClick={() => { setError(''); setPlayed(false); setStep(step - 1) }}><ChevronLeft />上一步</button>}
          <p role="status" className={error ? 'failure' : ''}>{busy && <LoaderCircle />}{message}</p>
          {step < 2 ? <button className="primary" disabled={!!busy || !ready(step)} onClick={() => { setStep(step + 1); setError('') }}>
            下一步<ArrowRight /></button>
            : <button className="primary" disabled={!!busy || !played} onClick={() => run('save')}>听到了，保存配置</button>}
        </footer>
      </>}
    </div>
  </dialog>
}
