/// <reference types="vite/client" />
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowUpRight, AudioLines, BookOpen, Check, ChevronDown, CircleAlert, CircleDashed,
  HardDrive, MessageCircle, Music2, Play, RotateCcw, ShieldCheck,
  SkipForward, Square, Volume2, VolumeX, X,
} from 'lucide-react'
import { cues } from '../../../contracts/rehearsal.mjs'
import type { EmotionTag } from '../../../contracts/index'
import mark from '../assets/cuetori.svg?inline'
import { Rehearsal, type Sound } from './player'
import { t, useLocale } from '../locale'
import { LanguageButton, setupMessage } from './messages'
import { VoiceSetup } from './VoiceSetup'
import './rehearsal.css'

const player = new Rehearsal()
const emotionName = (tag: EmotionTag) => ({
  happy: t('开心', 'Happy'), surprised: t('惊讶', 'Surprised'), neutral: t('平静', 'Calm'), sad: t('难过', 'Sad'), angry: t('生气', 'Angry'), pout: t('嘟嘴', 'Pouting'),
})[tag]
const phaseNames = () => ({
  ready: t('准备就绪', 'Ready'), preparing: t('准备声音', 'Preparing audio'), reading: t('正在读弹幕', 'Reading chat'), reply: t('正在回复', 'Replying'),
  between: t('回复结束', 'Reply finished'), stopped: t('已打断', 'Stopped'), finished: t('试播结束', 'Finished'),
})
const steps = () => ({
  config: [t('本地配置', 'Local configuration'), t('复制 config.example.json 为 config.local.json，已有配置请保留。', 'Copy config.example.json to config.local.json. Keep any existing configuration.')],
  python: [t('音频环境', 'Audio environment'), t('安装 Python 组件，或在源码目录按说明准备虚拟环境。', 'Install the Python component or set up a virtual environment in the source folder.')],
  worker: [t('语音程序', 'Speech engine'), t('解压 Cosy 组件，或从源码构建 cosy-worker。', 'Extract the Cosy component or build cosy-worker from source.')],
  vc: [t('VC++ 运行库 · x64', 'VC++ runtime · x64'), t('从微软安装 Visual C++ v14 可再发行组件，选择 X64。', 'Install Microsoft Visual C++ v14 Redistributable for X64.')],
  cuda: ['CUDA', t('单独准备 CUDA 12.8，核对 cudaBin 指向的目录。', 'Install CUDA 12.8 separately and check the cudaBin folder.')],
  model: [t('语音权重', 'Speech weights'), t('自行准备 GGUF，核对 ttsModel 和 ttsSha256。', 'Supply a GGUF file and check ttsModel and ttsSha256.')],
  voice: [t('参考音色', 'Reference voice'), t('将有权使用的参考音色配置到 cosyPrompt。', 'Set cosyPrompt to a voice you have permission to use.')],
  device: [t('输出设备', 'Output device'), t('将 device 设为目标声卡编号。留空会使用系统默认输出。', 'Set device to an output number. Leave it blank for the system default.')],
})
type Results = Awaited<ReturnType<NonNullable<Window['rehearsal']>['check']>>

function Guide({ close }: { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [results, setResults] = useState<Results>([])
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState(false)
  useEffect(() => { dialog.current?.showModal() }, [])
  const inspect = async () => {
    if (!window.rehearsal || checking) return
    setChecking(true)
    setError(false)
    try {
      setResults(await window.rehearsal.check())
    } catch {
      setResults([])
      setError(true)
    } finally {
      setChecking(false)
    }
  }
  return <dialog ref={dialog} aria-labelledby="setup-title" onClose={close}
    onClick={event => { if (event.target === dialog.current) dialog.current.close() }}>
    <div className="guide">
      <header>
        <div><div className="eyebrow">{t('首次使用', 'Getting started')}</div><h2 id="setup-title">{t('准备真实播报', 'Set up speech')}</h2></div>
        <LanguageButton />
        <button className="icon" aria-label={t('关闭向导', 'Close guide')} onClick={() => dialog.current?.close()}><X /></button>
      </header>
      <div className="guide-body">
        <p>{t('试播无需安装这些组件。要让角色用自己的声音接话，请先准备语音环境，再按需填写模型接口和直播间信息。', 'You can rehearse without any of these components. To speak with your own voice, set up speech first, then configure the model endpoint and live room as needed.')}</p>
        <ol>{Object.entries(steps()).map(([key, [name, help]], index) => {
          const row = results.find(check => check.id === key)
          return <li key={key} data-check={row?.state}>
            <span className="check-icon">{!row ? index + 1 : row.state === 'found' ? <Check /> : row.state === 'missing' ? <CircleDashed /> : <CircleAlert />}</span>
            <div><strong>{name}</strong>{row && <small>{row.state === 'found' ? (key === 'device' ? t('已指定', 'Specified') : t('已找到', 'Found')) : row.state === 'missing' ? t('缺失', 'Missing') : t('待核对', 'Check')}</small>}
              <p>{row ? setupMessage(row.detail) : help}</p>
            </div>
          </li>
        })}</ol>
        <p className="extra">{t('在控制台的「皮套」中可选应声雀或自己的 PNG 角色。使用 Live2D 需另外准备授权组件和模型。', 'Choose CueTori or your own PNG avatar in the console. Live2D requires separate licensed components and a model.')}</p>
      </div>
      <footer>
        <p role="status">{error ? t('检查失败，请核对应用目录的读取权限。', 'Check failed. Verify read access to the app folder.') : window.rehearsal
          ? t('检查配置、文件和 GGUF 文件头，不验证硬件或实际出声。不读 .env，不查目录链接和系统 PATH。', 'Checks settings, files and GGUF headers only. Skips hardware, sound output, .env, directory links and PATH.')
          : t('用 CueTori.exe --rehearsal 打开桌面试播，可手动检查本机文件。', 'Run CueTori.exe --rehearsal to check local files.')}</p>
        {window.rehearsal ? <button className="primary" onClick={() => void inspect()} disabled={checking}>
          <HardDrive />{checking ? t('检查中…', 'Checking…') : results.length ? t('重新检查', 'Check again') : t('检查本机', 'Check files')}</button>
          : <button className="primary" onClick={() => dialog.current?.close()}>{t('返回试播', 'Back to rehearsal')}</button>}
      </footer>
    </div>
  </dialog>
}

function Stage({ english }: { english: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => player.mount(ref.current!), [])
  const caption = useSyncExternalStore(player.subtitles.subscribe, player.subtitles.getSnapshot)
  const { phase, emotion, index, sound } = useSyncExternalStore(player.subscribe, player.snapshot)
  const name = t('应声雀', 'CueTori')
  return <div className="scene" aria-label={t('应声雀舞台', 'CueTori stage')}>
    <div className="sky" aria-hidden="true">
      <div className="disc" /><div className="orbit" /><div className="orbit reverse" />
      <i /><i /><i /><i /><Music2 className="note" />
    </div>
    <div className="scene-top">
      <span className="name"><AudioLines /> {name}</span>
      <span className="status" data-phase={phase}><i />{phaseNames()[phase]}</span>
    </div>
    <div className="character" ref={ref} aria-label={name + ' · ' + emotionName(emotion)} />
    {phase === 'reading' && <div className="thought" aria-hidden="true"><b /><b /><b /></div>}
    <div className="caption" role="status" aria-live="polite">
      {caption.visible && <span key={caption.id}>
        {english && sound === 'voice' && <small lang="zh-CN">{caption.text}</small>}
        {english ? cues[index].en.reply : caption.text}
      </span>}
    </div>
  </div>
}

function Studio() {
  const locale = useLocale()
  useEffect(() => { document.title = t('CueTori · 离线试播', 'CueTori · Offline rehearsal') }, [locale])
  const makerOnly = window.rehearsal?.makerOnly
  const [guide, setGuide] = useState(!!makerOnly)
  const [configured, setConfigured] = useState(false)
  const setup = configured ? undefined : window.rehearsal?.setup
  const [leaving, setLeaving] = useState<'busy' | 'failed'>()
  const state = useSyncExternalStore(player.subscribe, player.snapshot)
  const { index, phase, sound, notice } = state
  const running = ['reading', 'reply', 'between', 'preparing'].includes(phase)
  const openStudio = window.rehearsal?.studio
  const openTest = window.rehearsal?.playground
  const leave = (open: () => Promise<void>) => {
    if (running) player.stop()
    setLeaving('busy')
    void open().catch(() => setLeaving('failed'))
  }
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (guide || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.target !== document.body) return
      if (event.code === 'Space') {
        event.preventDefault()
        if (running) player.stop()
        else player.play(0, true)
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [guide, running])
  return <div className="wrap">
    <header className="top">
      <div className="brand"><img src={mark} alt="" />CueTori</div>
      <h1>{t('离线试播', 'Offline rehearsal')}</h1>
      <div className="actions">
        <button className="secondary" disabled={leaving === 'busy'} onClick={() => { if (running) player.stop(); setGuide(true) }}>
          <BookOpen />{makerOnly ? t('制作音色', 'Voice maker') : setup ? t('首次语音配置', 'Voice setup') : t('使用向导', 'Setup guide')}
        </button>
        {openStudio && <button className="studio" disabled={leaving === 'busy'} onClick={() => {
          if (window.confirm(t('将退出试播，启动真实内核和控制台。程序会按本地配置加载设备与服务。确定进入吗？', 'Leave rehearsal and start the live kernel and console? This activates devices and services based on your local settings.'))) leave(openStudio)
        }}>{t('进入控制台', 'Open console')}<ArrowUpRight /></button>}
        <LanguageButton />
        {openTest && <button className="primary" disabled={leaving === 'busy'} onClick={() => leave(openTest)}
          title={t('无需配置音色或直播间，离线测试模拟回复。', 'Try simulated replies offline. No voice setup or live room needed.')}>
          {t('交互式测试', 'Interactive test')}<ArrowUpRight />
        </button>}
      </div>
    </header>
    <main>
      <section className="stage-panel">
        <Stage english={locale === 'en'} />
        <div className="transport">
          <button className={'primary' + (running ? ' stop' : '')} aria-keyshortcuts="Space"
            onClick={() => running ? player.stop() : player.play(0, true)}>
            {running ? <><Square fill="currentColor" />{t('打断', 'Stop')}</> : phase === 'ready' ?
              <><Play fill="currentColor" />{t('开始试播', 'Play')}</> : <><RotateCcw />{t('重新试播', 'Replay')}</>}
          </button>
          <button className="secondary next" onClick={() => player.play((index + 1) % cues.length, state.all)}><SkipForward />{t('下一条', 'Next')}</button>
          <label className="audio" title={t('试播使用系统默认输出。切换声音会停止当前试播。', 'Uses the default output. Changing the sound stops rehearsal.')}>
            {sound === 'silent' ? <VolumeX /> : sound === 'voice' ? <Volume2 /> : <Music2 />}
            <select aria-label={t('试播声音，使用系统默认输出', 'Rehearsal sound on the default output')} value={sound} onChange={event => player.setSound(event.target.value as Sound)}>
              {window.rehearsal && <option value="voice">{t('本机普通话朗读', 'Local Mandarin')}</option>}
              <option value="chirp">{t('电子鸟鸣', 'Birdsong')}</option><option value="silent">{t('静音试播', 'Silent')}</option>
            </select><ChevronDown />
          </label>
        </div>
      </section>
      <section className="chat">
        <header><h2><MessageCircle />{t('模拟弹幕', 'Sample chat')}</h2><span>{t('共 ' + cues.length + ' 条', cues.length + ' messages')}</span></header>
        <p>{t('点选一条弹幕，试试不同表情', 'Pick a message to try an expression')}</p>
        <ol>{cues.map((cue, i) => {
          const active = i === index && running
          const { user, text } = locale === 'en' ? cue.en : cue
          const emotion = emotionName(cue.emotion)
          return <li key={cue.emotion}>
            <button onClick={() => player.play(i)} aria-pressed={active} aria-label={[user, text, emotion].join(t('，', ', '))}>
              <span aria-hidden="true" className={'avatar user' + (i % 5)}>{user[0]}</span>
              <span className="line">
                <span className="by">{user}<span>{emotion}</span></span>
                <strong>{text}</strong>
              </span>
              <span className="trigger">{active ? <AudioLines /> : <Play fill="currentColor" />}</span>
            </button>
          </li>
        })}</ol>
      </section>
    </main>
    <footer className="foot">
      <span role="status"><ShieldCheck />{leaving === 'failed'
        ? t('暂时无法切换，请等待当前操作完成后重试。', 'Cannot switch yet. Wait for the current task to finish and try again.')
        : notice === 'noVoice' ? t('本机普通话朗读不可用，继续静音试播。', 'Local Mandarin speech is unavailable. Continuing silently.')
        : notice === 'noAudio' ? t('浏览器无法启用声音，本次静音试播。', 'Audio is unavailable in this browser. Continuing silently.')
        : notice === 'playbackFailed' ? t('无法播放声音，继续静音试播。', 'Playback failed. Continuing silently.')
        : t('虚构弹幕与预设回复。开启声音后使用系统默认输出，与直播声卡设置无关。', 'Fictional chat and scripted replies. Sound uses your default output, independent of live settings.')}</span>
      <span className="keys"><kbd>Space</kbd> {t('播放 / 打断', 'Play / Stop')}</span>
    </footer>
    {guide && (setup
      ? <VoiceSetup request={setup} close={saved => { setConfigured(saved); setGuide(false) }} />
      : <Guide close={() => setGuide(false)} />)}
  </div>
}

createRoot(document.getElementById('app')!).render(<Studio />)
window.addEventListener('pagehide', event => {
  if (event.persisted) player.stop()
  else player.dispose()
})
