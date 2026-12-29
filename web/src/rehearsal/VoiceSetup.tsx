import { useEffect, useRef, useState } from 'react'
import { t, useLocale } from '../locale'
import { LanguageButton, setupMessage } from './messages'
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
const files: Item[][] = [['python', 'worker', 'vc', 'cuda'], ['model', 'voice']]

function VoiceSource({ busy, open }: { busy: boolean; open: (action: keyof typeof tsukuyomiPages) => void }) {
  const [source, setSource] = useState<keyof typeof tsukuyomiPages>('corpusPage')
  const corpus = source === 'corpusPage'
  const credit = t('本直播的语音合成使用了免费素材角色「つくよみちゃん」（© Rei Yumesaki）公开提供的语音数据。\n',
    'Speech synthesis on this stream uses publicly available voice data from つくよみちゃん (© Rei Yumesaki).\n') +
    (corpus ? 'つくよみちゃんコーパス' : 'つくよみちゃんのサンプルボイス') + '（CV.夢前黎）\n' + tsukuyomiPages[source]
  return <details className="voice-source">
    <summary>{t('没有录音？推荐月读酱 · つくよみちゃん', 'Need a sample? Try Tsukuyomi-chan · つくよみちゃん')}</summary>
    <p>{t('作者允许按条件用于语音合成和直播。请先阅读官网条款，自行下载。不要转发录音或制作好的音色。', 'The creator permits speech synthesis and streaming under specific conditions. Read the official terms and download the file yourself. Do not redistribute the recording or the extracted voice.')}</p>
    <select aria-label={t('月读酱参考音', 'Tsukuyomi-chan reference clip')} value={source} disabled={busy}
      onChange={e => setSource(e.target.value === 'samplePage' ? 'samplePage' : 'corpusPage')}>
      <option value="corpusPage">{t('推荐 · 语料库 002（有台本，约 7.5 秒）', 'Recommended · Corpus 002 with script, about 7.5 s')}</option>
      <option value="samplePage">{t('备选 · 平静完整版（约 7.5 秒）', 'Alternative · Calm, full clip, about 7.5 s')}</option>
    </select>
    <p>{corpus
      ? t('解压 Vol.1，在 01 WAV 里选 VOICEACTRESS100_002.wav。打开 04 台本 → ★台本テキスト → 01，复制同编号冒号后的日文原文。', 'Extract Vol.1 and select VOICEACTRESS100_002.wav in 01 WAV. Open 04 台本 → ★台本テキスト → 01. Copy the Japanese text after the colon on the line with the matching number.')
      : t('选 02 平静的「名乗り＆セリフ」完整版，逐字填写日文原文。无法确认原文时请用带台本的语料库。', 'Choose the full 02 平静 clip “名乗り＆セリフ” and enter the exact Japanese transcript. If unsure, use the corpus with the script.')}</p>
    <button className="file-link" disabled={busy} onClick={() => open(source)}>{t('查看官网条款和下载页', 'Official terms and download')}<ExternalLink /></button>
    <p>{t('中文直播建议先听「普通话引导」。请勿用该声音批评、攻击现实人物、团体或商品，或号召支持或反对特定政治立场、宗教或思想。', 'For Chinese streams, try Mandarin guidance first. Do not use this voice to criticize or attack real people, groups or products, or to advocate for or against a political position, religion or ideology.')}</p>
    <p>{t('作者考虑到了 AI 偶发失言和误读恶意弹幕，仍禁止故意用于上述目的。「队列」可选基础词表，无法保证拦下所有内容，建议有人值守。', 'The creator acknowledges occasional AI mistakes and misread malicious chat. Intentional misuse remains prohibited. The optional basic word list in Queue cannot block everything. Have someone monitor the stream.')}</p>
    <p>{t('仅播出节目时，请在直播间简介等处署名。允许他人复用声音前请另查语料库第③类条款。', 'For broadcast use, give credit in the stream description or similar location. Review category ③ of the corpus terms before allowing others to reuse the voice.')}</p>
    <label>{t('本项音源的署名示例（点选后复制）', 'Sample credit for this source (click to select and copy)')}
      <textarea rows={4} readOnly value={credit} onClick={e => e.currentTarget.select()} />
    </label>
  </details>
}

export function VoiceSetup({ request, close }: { request: SetupRequest; close(saved: boolean): void }) {
  useLocale()
  const labels = { python: t('Python 音频组件', 'Python audio'), worker: t('Cosy 语音组件', 'Cosy speech'), vc: t('VC++ 运行库 · x64', 'VC++ runtime · x64'), cuda: 'CUDA 12.8', model: t('语音权重', 'Speech weights'), voice: t('参考音色', 'Reference voice') }
  const pages = [t('检查环境', 'Check setup'), t('准备音色', 'Choose a voice'), t('试听并保存', 'Preview and save')]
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

  const message = setupMessage(error) || (busy === 'verify' ? t('正在校验权重、音色、显卡和声卡…', 'Checking weights, voice, GPU and audio output…')
    : busy === 'preview' ? t('正在预热并播放试听，首次加载可能需要几十秒。', 'Preparing the preview. The first run may take a minute.')
    : busy === 'save' ? t('正在创建配置…', 'Creating configuration…')
    : busy === 'extract' ? t('正在本机提取音色…', 'Extracting voice locally…')
    : busy === 'downloadTools' ? t('正在下载并校验提取模型 · ', 'Downloading and checking models · ') + progress + '%'
    : busy === 'importTools' ? t('正在导入并校验提取模型 · ', 'Importing and checking models · ') + progress + '%'
    : busy ? t('正在检查本机…', 'Checking local files…')
    : making && text.trim() && !transcript ? t('原文限 300 字，请去掉控制符和指令标签。', 'Use up to 300 characters without control characters or instruction tags.')
    : making ? t('录音和原文只在本机处理。', 'Recording and transcript stay on this computer.') : step === 1 && created ? t('音色已选中，保存在 data/voices。', 'Voice selected and saved in data/voices.')
    : played ? t('设备已完成播放。确认听到后再保存。', 'Playback finished. Save only if you heard it.')
    : step < 2 ? t('保存前不会改变现有设置。', 'Your settings stay unchanged until you save.') : t('请先调低音量。试听不会连接直播间。', 'Lower your volume first. Preview stays offline.'))

  const refresh = <button className="file-link refresh" disabled={!!busy} onClick={() => run('scan')}><RefreshCw />{step === 2 ? t('刷新设备', 'Refresh devices') : t('重新检查', 'Check again')}</button>
  const vcLink = <button className="file-link" disabled={!!busy} onClick={() => run('downloadVc')}>
    {t('前往微软下载页 · 选 X64', 'Microsoft download · Choose X64')}<ExternalLink />
  </button>

  return <dialog ref={dialog} className="voice-setup" aria-labelledby="voice-title"
    onCancel={event => { if (busy) event.preventDefault() }} onClose={() => close(saved)}>
    <div className="guide">
      <header>
        <div><div className="eyebrow">{t('本机语音 · CosyVoice3', 'Local speech · CosyVoice3')}</div>
          <h2 id="voice-title">{making ? created ? t('音色已制作完成', 'Voice created') : t('从 WAV 制作音色', 'Create voice from WAV') : saved ? t('语音配置已保存', 'Voice settings saved') : t('让应声雀说第一句话', 'Set up speech for 应声雀')}</h2></div>
        <LanguageButton />
        <button className="icon" disabled={!!busy} aria-label={t('关闭向导', 'Close guide')} onClick={() => close(saved)}><X /></button>
      </header>
      {making ? <>
        <div className="guide-body voice-maker">
          {created ? <>
            <p>{t('文件已保存在 CueTori 目录下。原有语音配置保持不变。', 'File saved in the CueTori folder. Existing voice settings are unchanged.')}</p>
            <strong className="extra">data/voices/{created}</strong>
            <button className="file-link" disabled={!!busy} onClick={() => run('reveal')}><FolderOpen />{t('打开文件位置', 'Show in folder')}</button>
          </> : <>
            <p>{t('选一段 3–30 秒的清晰单人录音，建议 5–12 秒，避开音乐、回声和长停顿。', 'Choose a clear 3–30 second recording of one person. Aim for 5–12 seconds without music, echo or long pauses.')}</p>
            <VoiceSource busy={!!busy} open={run} />
            <div className="wav-picker">
              <button className="secondary" disabled={!!busy || !!unavailable} onClick={() => run('wav')}><FolderOpen />{wav ? t('更换 WAV', 'Change WAV') : t('导入 WAV', 'Import WAV')}</button>
              <strong>{wav ? wav.name + ' · ' + wav.seconds + t(' 秒', ' s') : t('尚未选择录音', 'No recording selected')}</strong>
            </div>
            <label className="output">{t('录音原文', 'Transcript')}
              <textarea rows={3} value={text} maxLength={600} disabled={!!busy || !!unavailable || !wav} placeholder={t('逐字填写这段录音里的话，保留标点，无需添加角色设定。', 'Enter the exact words with punctuation. Leave out character instructions.')}
                onChange={e => setText(e.target.value)} />
            </label>
            <div className="extra">{unavailable
              ? <>
                <p className="failure" role="alert">{setupMessage(unavailable.detail)}</p>
                <div className="model-actions">
                  <button className="secondary" disabled={!!busy} onClick={() => run('recheckMaker')}>{t('重新检查组件', 'Check components again')}</button>
                  {unavailable.vc && vcLink}
                </div>
              </>
              : prepared ? <strong>{t('提取模型已就绪 · 可离线制作', 'Extraction models ready for offline use')}</strong> : <>
              <p>{t('首次制作需要两份提取模型。可从 Hugging Face 下载，或导入已有的 INT8 文件。', 'First use requires two extraction models. Download from Hugging Face or import your local INT8 files.')}</p>
              <div className="model-actions">
                <button className="secondary" disabled={!!busy} onClick={() => run('downloadTools')}>{t('下载模型 · 253 MB', 'Download models · 253 MB')}</button>
                <button className="file-link" disabled={!!busy} onClick={() => run('importTools')}>{t('选择本地目录', 'Choose local folder')}</button>
                <button className="file-link" disabled={!!busy} onClick={() => run('modelPage')}>{t('模型页', 'Model page')}<ExternalLink /></button>
              </div>
              <p>{t('campplus.int8.onnx 和 speech_tokenizer_v3.int8.onnx', 'campplus.int8.onnx and speech_tokenizer_v3.int8.onnx')}</p>
            </>}</div>
            <label className="permission"><input type="checkbox" checked={consent} disabled={!!busy || !!unavailable || !wav}
              onChange={e => setConsent(e.target.checked)} />{t('这是我本人的录音，或我已获得语音合成授权。', 'This is my recording or I have permission to use it for speech synthesis.')}</label>
          </>}
        </div>
        <footer>
          {!standalone && <button className="back" disabled={!!busy} onClick={() => { setMaking(false); setError('') }}><ChevronLeft />{t('返回', 'Back')}</button>}
          <p role="status" className={error ? 'failure' : ''}>{busy && <LoaderCircle />}{message}</p>
          {created ? <button className="primary" disabled={!!busy} onClick={() => run('maker')}>{t('再做一个', 'Create another')}</button>
            : busy === 'extract' || busy === 'downloadTools' || busy === 'importTools'
              ? <button className="secondary" onClick={() => { cancelled.current = true; void request('cancel').catch(() => setError('停止失败。')) }}>{t('取消', 'Cancel')}</button>
              : <button className="primary" disabled={!!busy || !wav || !transcript || !consent || !prepared} onClick={() => run('extract')}>{t('制作音色', 'Create voice')}</button>}
        </footer>
      </> : saved ? <>
        <div className="guide-body">
          <p>{t('基础音色已保存为「', 'Saved the voice using “')}{mode === 'mandarin' ? t('普通话引导', 'Mandarin guidance') : t('跟随参考音', 'Follow reference')}
            {t('」。下次双击 CueTori 可直接进入控制台。请保留权重和音色文件。', '”. CueTori opens the console next time. Keep the weights and voice files in place.')}</p>
          <p className="extra">{t('在「路由 → 采样参数」可以再次试听。自动回复还需配置模型接口和直播间。', 'Preview again under Routing → Sampling. Automatic replies also need a model endpoint and a live room.')}</p>
        </div>
        <footer><button className="secondary" disabled={!!busy} onClick={() => close(true)}>{t('返回试播', 'Back to rehearsal')}</button>
          {error && <p role="alert" className="failure">{setupMessage(error)}</p>}
          <button className="primary" disabled={!!busy} onClick={() => void enterStudio()}>{t('进入控制台', 'Open console')}<ArrowRight /></button></footer>
      </> : <>
        <div className="steps">{pages.map((page, i) => <span key={page} data-active={step >= i} aria-current={step === i ? 'step' : undefined}>
          <b>{step > i ? <Check /> : i + 1}</b>{page}</span>)}</div>
        <div className="guide-body">
          {step < 2 ? <>
            <p>{step === 0 ? t('无需直播间、API 密钥或 Live2D。完整 ZIP 已含 Python 和 Cosy。使用分包时，请解压到同一父目录再检查。', 'No live room, API key or Live2D needed. The full ZIP includes Python and Cosy. Extract separate packages into the same parent folder before checking.')
              : t('选择语音权重，再导入现成的 GGUF 音色或用自己的 WAV 录音制作。选好的文件请勿移动。', 'Select the weights, then import a GGUF voice or make one from your WAV. Keep the files in place.')}</p>
            <ol>{files[step].map(id => {
              const item = scan?.checks[id]
              const ok = item?.state === 'found'
              return <li key={id} data-component={id} data-check={item?.state}>
                <span className="check-icon">{ok ? <Check /> : <FolderOpen />}</span>
                <div><strong>{labels[id]}</strong>
                  <p>{item?.name || (ok && id !== 'cuda' ? t('已找到', 'Found') : item?.detail ? setupMessage(item.detail) : t('正在检查…', 'Checking…'))}</p>
                  {id === 'vc' && item?.vcHelp && vcLink}
                  {id === 'cuda' && item && !ok && <button className="file-link" disabled={!!busy} onClick={() => run('downloadCuda')}>{t('前往 NVIDIA 下载', 'Download from NVIDIA')}<ExternalLink /></button>}
                  {id === 'model' && <button className="file-link" disabled={!!busy} onClick={() => run('downloadModel')}>{t('下载指定 F16 权重 · 约 1.6 GB', 'Download required F16 weights · about 1.6 GB')}<ExternalLink /></button>}
                  {id === 'voice' && <button className="file-link" disabled={!!busy} onClick={() => run('maker')}>{t('从 WAV 制作音色', 'Create voice from WAV')}<ArrowRight /></button>}
                  {id === 'voice' && created && <button className="file-link" disabled={!!busy} onClick={() => run('reveal')}>{t('打开文件位置', 'Show in folder')}<FolderOpen /></button>}
                </div>
                {(id === 'model' || id === 'voice' || id === 'cuda') &&
                  <button className="secondary" disabled={!!busy} onClick={() => run(id)}>{ok ? t('更换', 'Change') : id === 'cuda' ? t('选择目录', 'Choose folder') : t('选择文件', 'Choose file')}</button>}
              </li>
            })}</ol>
            {step === 1 && <VoiceSource busy={!!busy} open={run} />}
            <p className="extra">{step === 0 ? t('需要 NVIDIA 显卡和驱动。若已安装 CUDA，请选择可信的 CUDA 12.8 安装目录或其中的 bin 文件夹。', 'Requires an NVIDIA GPU and driver. Select a trusted CUDA 12.8 installation or its bin folder.')
              : t('请只使用获授权的音色。新制作的 GGUF 包含录音特征和原文，请妥善保管。', 'Use only authorized voices. Keep the GGUF private. It contains voice features and the transcript.')}</p>
          </> : <>
            <label className="output">{t('播放设备', 'Playback device')}
              <select disabled={!!busy} value={device ?? ''} onChange={e => {
                setDevice(e.target.value === '' ? null : Number(e.target.value))
                setPlayed(false)
                setError('')
              }}>
                <option value="">{t('跟随系统默认输出', 'Use system default')}</option>
                {scan?.outputs.map(d => <option value={d.index} key={d.index}>{d.name}{d.default ? t('（默认）', ' (default)') : ''}</option>)}
              </select>
            </label>
            <fieldset className="voice-mode" disabled={!!busy}>
              <legend>{t('基础音色的说话方式', 'Speaking mode')}</legend>
              {(['mandarin', 'original'] as const).map(id => <label key={id}>
                <input type="radio" name="voiceMode" checked={mode === id} onChange={() => {
                  setMode(id)
                  setPlayed(false)
                  setError('')
                }} />
                {id === 'mandarin' ? t('普通话引导（推荐）', 'Mandarin guidance (recommended)') : t('跟随参考音', 'Follow reference')}
              </label>)}
              <p>{mode === 'mandarin' ? t('适合用外语录音播中文，语气可能改变。', 'For speaking Chinese with a non-Chinese reference. Tone may change.') : t('不加语言指令。中文原声或其他语言可试这一档。', 'Adds no language instruction. Try for native Chinese recordings or other languages.')}{t('切换后请重新试听。', ' Preview again after any change.')}</p>
            </fieldset>
            <div className="try-voice"><Volume2 /><strong>{voicePreviewText}</strong>
              <p>{busy === 'preview' || played ? output : t('声音将从上方设备播放。选了虚拟声卡时，耳机可能听不到。', 'The Mandarin sample plays on the selected output. A virtual device may be inaudible in headphones.')}</p>
              {auditioning ? <button className="secondary" onClick={() => {
                cancelled.current = true
                void request('cancel').catch(() => setError('无法停止试听，请关闭试播窗口。'))
              }}>{t('停止试听', 'Stop preview')}</button>
                : <button className={played ? 'secondary' : 'primary'} disabled={!!busy} onClick={() => run('verify')}>
                  <Volume2 />{played ? t('再听一次', 'Play again') : t('检查并试听', 'Check and preview')}</button>}
            </div>
          </>}
          {step > 0 && refresh}
        </div>
        <footer>
          {step === 0 && refresh}
          {step > 0 && <button className="back" disabled={!!busy} onClick={() => { setError(''); setPlayed(false); setStep(step - 1) }}><ChevronLeft />{t('上一步', 'Back')}</button>}
          <p role="status" className={error ? 'failure' : ''}>{busy && <LoaderCircle />}{message}</p>
          {step < 2 ? <button className="primary" disabled={!!busy || !ready(step)} onClick={() => { setStep(step + 1); setError('') }}>
            {t('下一步', 'Next')}<ArrowRight /></button>
            : <button className="primary" disabled={!!busy || !played} onClick={() => run('save')}>{t('听到了，保存配置', 'I heard it, save')}</button>}
        </footer>
      </>}
    </div>
  </dialog>
}
