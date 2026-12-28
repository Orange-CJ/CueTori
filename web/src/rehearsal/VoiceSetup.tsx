import { useEffect, useRef, useState } from 'react'
import { tsukuyomiPages, voicePreviewText, voiceTranscript } from '../../../contracts/rehearsal.mjs'
import { ArrowRight, Check, ChevronLeft, ExternalLink, FolderOpen, LoaderCircle, RefreshCw, Volume2, X } from 'lucide-react'

type VoiceMode = 'mandarin' | 'original'
type VoiceChoice = { device: number | null; mode: VoiceMode }
type Action = keyof typeof tsukuyomiPages | 'scan' | 'cuda' | 'model' | 'voice' | 'downloadCuda' | 'downloadVc' | 'downloadModel' | 'verify' | 'preview' | 'cancel' | 'save'
  | 'maker' | 'recheckMaker' | 'wav' | 'extract' | 'importTools' | 'downloadTools' | 'modelPage' | 'reveal'
type Item = 'python' | 'worker' | 'vc' | 'cuda' | 'model' | 'voice'
type Scan = {
  created?: string
  checks: Record<Item, { state: 'found' | 'attention' | 'missing'; detail: string; name?: string; vcHelp?: boolean }>
  outputs: { name: string; index: number; default: boolean }[]
}
type Wav = { name: string; seconds: string }
type Result = Partial<Scan> & { error?: string; verified?: string; played?: boolean; saved?: boolean
  prepared?: boolean; unavailable?: boolean; vcHelp?: boolean; wav?: Wav | null }
export type SetupRequest = (action: Action, value?: VoiceChoice | string) => Promise<Result>
const labels = { python: 'Python 音频组件', worker: 'Cosy 语音组件', vc: 'VC++ 运行库 · x64', cuda: 'CUDA 12.8', model: '语音权重', voice: '参考音色' }
const pages = ['检查环境', '准备音色', '试听并保存']
const files: Item[][] = [['python', 'worker', 'vc', 'cuda'], ['model', 'voice']]

function VoiceSource({ busy, open }: { busy: boolean; open: (action: keyof typeof tsukuyomiPages) => void }) {
  const [source, setSource] = useState<keyof typeof tsukuyomiPages>('corpusPage')
  const corpus = source === 'corpusPage'
  const credit = '本直播的语音合成使用了免费素材角色「つくよみちゃん」（© Rei Yumesaki）公开提供的语音数据。\n' +
    (corpus ? 'つくよみちゃんコーパス' : 'つくよみちゃんのサンプルボイス') + '（CV.夢前黎）\n' + tsukuyomiPages[source]
  return <details className="voice-source">
    <summary>没有录音？推荐月读酱 · つくよみちゃん</summary>
    <p>作者允许按条件用于语音合成和直播。请先阅读官网条款，自行下载。不要转发录音或制作好的音色。</p>
    <select aria-label="月读酱参考音" value={source} disabled={busy}
      onChange={e => setSource(e.target.value === 'samplePage' ? 'samplePage' : 'corpusPage')}>
      <option value="corpusPage">推荐 · 语料库 002（有台本，约 7.5 秒）</option>
      <option value="samplePage">备选 · 平静完整版（约 7.5 秒）</option>
    </select>
    <p>{corpus
      ? '解压 Vol.1，在 01 WAV 里选 VOICEACTRESS100_002.wav。打开 04 台本 → ★台本テキスト → 01，复制同编号冒号后的日文原文。'
      : '选 02 平静的「名乗り＆セリフ」完整版，逐字填写日文原文。无法确认原文时请用带台本的语料库。'}</p>
    <button className="file-link" disabled={busy} onClick={() => open(source)}>查看官网条款和下载页<ExternalLink /></button>
    <p>中文直播建议先听「普通话引导」。请勿用该声音批评、攻击现实人物、团体或商品，或号召支持或反对特定政治立场、宗教或思想。</p>
    <p>作者考虑到了 AI 偶发失言和误读恶意弹幕，仍禁止故意用于上述目的。「队列」可选基础词表，无法保证拦下所有内容，建议有人值守。</p>
    <p>仅播出节目时，请在直播间简介等处署名。允许他人复用声音前请另查语料库第③类条款。</p>
    <label>本项音源的署名示例（点选后复制）
      <textarea rows={4} readOnly value={credit} onClick={e => e.currentTarget.select()} />
    </label>
  </details>
}

export function VoiceSetup({ request, close }: { request: SetupRequest; close(saved: boolean): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const standalone = !!window.rehearsal?.makerOnly
  const [making, setMaking] = useState(standalone)
  const [wav, setWav] = useState<Wav>()
  const [text, setText] = useState('')
  const [consent, setConsent] = useState(false)
  const [prepared, setPrepared] = useState(false)
  const [unavailable, setUnavailable] = useState<{ detail: string; vc?: boolean }>()
  const [progress, setProgress] = useState(0)
  const [standaloneVoice, setStandaloneVoice] = useState('')
  const [step, setStep] = useState(0)
  const [scan, setScan] = useState<Scan>()
  const created = making ? standaloneVoice : scan?.created
  const [mode, setMode] = useState<VoiceMode>('mandarin')
  const [device, setDevice] = useState<number | null>(null)
  const [busy, setBusy] = useState<Action | 'studio'>()
  const [error, setError] = useState('')
  const [played, setPlayed] = useState(false)
  const [saved, setSaved] = useState(false)
  const [output, setOutput] = useState('')
  const transcript = voiceTranscript(text)
  const cancelled = useRef(false)
  const ready = (i: number) => files[i].every(id => scan?.checks[id].state === 'found')
  const auditioning = busy === 'verify' || busy === 'preview'

  async function enterStudio() {
    if (busy) return
    setBusy('studio')
    setError('')
    try {
      await window.rehearsal!.studio!()
    } catch {
      setError('无法进入控制台，请重试或重新打开程序。')
      setBusy(undefined)
    }
  }

  function resetRecording(next?: Wav) {
    setWav(next)
    setConsent(false)
    setText('')
  }

  async function run(action: Action) {
    if (busy) return
    setBusy(action)
    setProgress(0)
    if (action === 'maker') {
      setMaking(true)
      setStandaloneVoice('')
      resetRecording()
    }
    cancelled.current = false
    setError('')
    if (action !== 'save') setPlayed(false)
    try {
      const value = action === 'verify' || action === 'save' ? { device, mode } : action === 'extract' ? transcript : undefined
      let result = await request(action, value)
      if (result.prepared !== undefined) {
        setPrepared(result.prepared)
        setUnavailable(result.unavailable ? { detail: result.error || '无法使用音色提取工具。', vc: result.vcHelp } : undefined)
      }
      if (result.wav === null) resetRecording()
      else if (action === 'wav' && !result.unavailable && (result.wav || result.error)) resetRecording(result.wav)
      if (action === 'extract' && result.created) {
        resetRecording()
        if (standalone) setStandaloneVoice(result.created)
        else setMaking(false)
      }
      if (result.verified && !cancelled.current) {
        setOutput(result.verified)
        setBusy('preview')
        result = await request('preview')
      }
      if (result.checks && result.outputs) {
        setScan({ checks: result.checks, outputs: result.outputs, created: result.created })
        if (device !== null && !result.outputs.some(d => d.index === device &&
          d.name === scan?.outputs.find(item => item.index === device)?.name)) {
          setDevice(null)
          setError('之前选择的设备不可用，请重新确认输出。')
        }
        const missing = files.findIndex(group => group.some(id => result.checks![id].state !== 'found'))
        if (missing >= 0 && missing < step) setStep(missing)
      }
      if (cancelled.current && !result.created && !result.prepared) return setError(making ? '操作已停止。' : '已停止试听。')
      if (result.played) setPlayed(true)
      if (result.saved) setSaved(true)
      if (result.error && !result.unavailable) setError(result.error)
    } catch {
      setError(action === 'corpusPage' || action === 'samplePage' ? '未能打开浏览器，请复制署名末尾的网址访问官网。'
        : action === 'downloadVc' ? '未能打开浏览器，请在微软官网搜索 Visual C++ v14 可再发行组件。'
        : '操作未完成，请重新检查或重启试播。')
    } finally {
      setBusy(undefined)
    }
  }

  useEffect(() => {
    dialog.current?.showModal()
    void run(standalone ? 'maker' : 'scan')
    return window.rehearsal?.onProgress?.(setProgress)
  }, [])
  useEffect(() => { dialog.current?.querySelector('.guide-body')?.scrollTo(0, 0) }, [step, making, created])

  const message = error || (busy === 'verify' ? '正在校验权重、音色、显卡和声卡…'
    : busy === 'preview' ? '正在预热并播放试听，首次加载可能需要几十秒。'
    : busy === 'save' ? '正在创建配置…'
    : busy === 'extract' ? '正在本机提取音色…'
    : busy === 'downloadTools' ? '正在下载并校验提取模型 · ' + progress + '%'
    : busy === 'importTools' ? '正在导入并校验提取模型 · ' + progress + '%'
    : busy ? '正在检查本机…'
    : making && text.trim() && !transcript ? '原文限 300 字，请去掉控制符和指令标签。'
    : making ? '录音和原文只在本机处理。' : step === 1 && created ? '音色已选中，保存在 data/voices。'
    : played ? '设备已完成播放。确认听到后再保存。'
    : step < 2 ? '保存前不会改变现有设置。' : '请先调低音量。试听不会连接直播间。')

  const refresh = <button className="file-link refresh" disabled={!!busy} onClick={() => run('scan')}><RefreshCw />{step === 2 ? '刷新设备' : '重新检查'}</button>
  const vcLink = <button className="file-link" disabled={!!busy} onClick={() => run('downloadVc')}>
    前往微软下载页 · 选 X64<ExternalLink />
  </button>

  return <dialog ref={dialog} className="voice-setup" aria-labelledby="voice-title"
    onCancel={event => { if (busy) event.preventDefault() }} onClose={() => close(saved)}>
    <div className="guide">
      <header>
        <div><div className="eyebrow">本机语音 · CosyVoice3</div>
          <h2 id="voice-title">{making ? created ? '音色已制作完成' : '从 WAV 制作音色' : saved ? '语音配置已保存' : '让应声雀说第一句话'}</h2></div>
        <button className="icon" disabled={!!busy} aria-label="关闭向导" onClick={() => close(saved)}><X /></button>
      </header>
      {making ? <>
        <div className="guide-body voice-maker">
          {created ? <>
            <p>文件已保存在 CueTori 目录下。原有语音配置保持不变。</p>
            <strong className="extra">data/voices/{created}</strong>
            <button className="file-link" disabled={!!busy} onClick={() => run('reveal')}><FolderOpen />打开文件位置</button>
          </> : <>
            <p>选一段 3–30 秒的清晰单人录音，建议 5–12 秒，避开音乐、回声和长停顿。</p>
            <VoiceSource busy={!!busy} open={run} />
            <div className="wav-picker">
              <button className="secondary" disabled={!!busy || !!unavailable} onClick={() => run('wav')}><FolderOpen />{wav ? '更换 WAV' : '导入 WAV'}</button>
              <strong>{wav ? wav.name + ' · ' + wav.seconds + ' 秒' : '尚未选择录音'}</strong>
            </div>
            <label className="output">录音原文
              <textarea rows={3} value={text} maxLength={600} disabled={!!busy || !!unavailable || !wav} placeholder="逐字填写这段录音里的话，保留标点，无需添加角色设定。"
                onChange={e => setText(e.target.value)} />
            </label>
            <div className="extra">{unavailable
              ? <>
                <p className="failure" role="alert">{unavailable.detail}</p>
                <div className="model-actions">
                  <button className="secondary" disabled={!!busy} onClick={() => run('recheckMaker')}>重新检查组件</button>
                  {unavailable.vc && vcLink}
                </div>
              </>
              : prepared ? <strong>提取模型已就绪 · 可离线制作</strong> : <>
              <p>首次制作需要两份提取模型。可从 Hugging Face 下载，或导入已有的 INT8 文件。</p>
              <div className="model-actions">
                <button className="secondary" disabled={!!busy} onClick={() => run('downloadTools')}>下载模型 · 253 MB</button>
                <button className="file-link" disabled={!!busy} onClick={() => run('importTools')}>选择本地目录</button>
                <button className="file-link" disabled={!!busy} onClick={() => run('modelPage')}>模型页<ExternalLink /></button>
              </div>
              <p>campplus.int8.onnx 和 speech_tokenizer_v3.int8.onnx</p>
            </>}</div>
            <label className="permission"><input type="checkbox" checked={consent} disabled={!!busy || !!unavailable || !wav}
              onChange={e => setConsent(e.target.checked)} />这是我本人的录音，或我已获得语音合成授权。</label>
          </>}
        </div>
        <footer>
          {!standalone && <button className="back" disabled={!!busy} onClick={() => { setMaking(false); setError('') }}><ChevronLeft />返回</button>}
          <p role="status" className={error ? 'failure' : ''}>{busy && <LoaderCircle />}{message}</p>
          {created ? <button className="primary" disabled={!!busy} onClick={() => run('maker')}>再做一个</button>
            : busy === 'extract' || busy === 'downloadTools' || busy === 'importTools'
              ? <button className="secondary" onClick={() => { cancelled.current = true; void request('cancel').catch(() => setError('停止失败。')) }}>取消</button>
              : <button className="primary" disabled={!!busy || !wav || !transcript || !consent || !prepared} onClick={() => run('extract')}>制作音色</button>}
        </footer>
      </> : saved ? <>
        <div className="guide-body">
          <p>基础音色已保存为「{mode === 'mandarin' ? '普通话引导' : '跟随参考音'}」。下次双击 CueTori 可直接进入控制台。请保留权重和音色文件。</p>
          <p className="extra">在「路由 → 采样参数」可以再次试听。自动回复还需配置模型接口和直播间。</p>
        </div>
        <footer><button className="secondary" disabled={!!busy} onClick={() => close(true)}>返回试播</button>
          {error && <p role="alert" className="failure">{error}</p>}
          <button className="primary" disabled={!!busy} onClick={() => void enterStudio()}>进入控制台<ArrowRight /></button></footer>
      </> : <>
        <div className="steps">{pages.map((page, i) => <span key={page} data-active={step >= i} aria-current={step === i ? 'step' : undefined}>
          <b>{step > i ? <Check /> : i + 1}</b>{page}</span>)}</div>
        <div className="guide-body">
          {step < 2 ? <>
            <p>{step === 0 ? '无需直播间、API 密钥或 Live2D。完整 ZIP 已含 Python 和 Cosy。使用分包时，请解压到同一父目录再检查。'
              : '选择语音权重，再导入现成的 GGUF 音色或用自己的 WAV 录音制作。选好的文件请勿移动。'}</p>
            <ol>{files[step].map(id => {
              const item = scan?.checks[id]
              const ok = item?.state === 'found'
              return <li key={id} data-component={id} data-check={item?.state}>
                <span className="check-icon">{ok ? <Check /> : <FolderOpen />}</span>
                <div><strong>{labels[id]}</strong>
                  <p>{item?.name || (ok && id !== 'cuda' ? '已找到' : item?.detail || '正在检查…')}</p>
                  {id === 'vc' && item?.vcHelp && vcLink}
                  {id === 'cuda' && item && !ok && <button className="file-link" disabled={!!busy} onClick={() => run('downloadCuda')}>前往 NVIDIA 下载<ExternalLink /></button>}
                  {id === 'model' && <button className="file-link" disabled={!!busy} onClick={() => run('downloadModel')}>下载指定 F16 权重 · 约 1.6 GB<ExternalLink /></button>}
                  {id === 'voice' && <button className="file-link" disabled={!!busy} onClick={() => run('maker')}>从 WAV 制作音色<ArrowRight /></button>}
                  {id === 'voice' && created && <button className="file-link" disabled={!!busy} onClick={() => run('reveal')}>打开文件位置<FolderOpen /></button>}
                </div>
                {(id === 'model' || id === 'voice' || id === 'cuda') &&
                  <button className="secondary" disabled={!!busy} onClick={() => run(id)}>{ok ? '更换' : id === 'cuda' ? '选择目录' : '选择文件'}</button>}
              </li>
            })}</ol>
            {step === 1 && <VoiceSource busy={!!busy} open={run} />}
            <p className="extra">{step === 0 ? '需要 NVIDIA 显卡和驱动。若已安装 CUDA，请选择可信的 CUDA 12.8 安装目录或其中的 bin 文件夹。'
              : '请只使用获授权的音色。新制作的 GGUF 包含录音特征和原文，请妥善保管。'}</p>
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
            <fieldset className="voice-mode" disabled={!!busy}>
              <legend>基础音色的说话方式</legend>
              {(['mandarin', 'original'] as const).map(id => <label key={id}>
                <input type="radio" name="voiceMode" checked={mode === id} onChange={() => {
                  setMode(id)
                  setPlayed(false)
                  setError('')
                }} />
                {id === 'mandarin' ? '普通话引导（推荐）' : '跟随参考音'}
              </label>)}
              <p>{mode === 'mandarin' ? '适合用外语录音播中文，语气可能改变。' : '不加语言指令。中文原声或其他语言可试这一档。'}切换后请重新试听。</p>
            </fieldset>
            <div className="try-voice"><Volume2 /><strong>{voicePreviewText}</strong>
              <p>{busy === 'preview' || played ? output : '声音将从上方设备播放。选了虚拟声卡时，耳机可能听不到。'}</p>
              {auditioning ? <button className="secondary" onClick={() => {
                cancelled.current = true
                void request('cancel').catch(() => setError('无法停止试听，请关闭试播窗口。'))
              }}>停止试听</button>
                : <button className={played ? 'secondary' : 'primary'} disabled={!!busy} onClick={() => run('verify')}>
                  <Volume2 />{played ? '再听一次' : '检查并试听'}</button>}
            </div>
          </>}
          {step > 0 && refresh}
        </div>
        <footer>
          {step === 0 && refresh}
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
