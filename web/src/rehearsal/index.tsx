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
import { VoiceSetup } from './VoiceSetup'
import './rehearsal.css'

const player = new Rehearsal()
const emotions: Record<EmotionTag, string> = {
  happy: '开心', surprised: '惊讶', neutral: '平静', sad: '难过', angry: '生气', pout: '嘟嘴',
}
const labels = {
  ready: '准备就绪', preparing: '准备声音', reading: '正在读弹幕', reply: '正在回复',
  between: '回复结束', stopped: '已打断', finished: '试播结束',
}
const steps = {
  config: ['本地配置', '复制 config.example.json 为 config.local.json，已有配置请保留。'],
  python: ['音频环境', '安装 Python 组件，或在源码目录按说明准备虚拟环境。'],
  worker: ['语音程序', '解压 Cosy 组件，或从源码构建 cosy-worker。'],
  vc: ['VC++ 运行库 · x64', '从微软安装 Visual C++ v14 可再发行组件，选择 X64。'],
  cuda: ['CUDA', '单独准备 CUDA 12.8，核对 cudaBin 指向的目录。'],
  model: ['语音权重', '自行准备 GGUF，核对 ttsModel 和 ttsSha256。'],
  voice: ['参考音色', '将有权使用的参考音色配置到 cosyPrompt。'],
  device: ['输出设备', '将 device 设为目标声卡编号。留空会使用系统默认输出。'],
}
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
        <div><div className="eyebrow">首次使用</div><h2 id="setup-title">准备真实播报</h2></div>
        <button className="icon" aria-label="关闭向导" onClick={() => dialog.current?.close()}><X /></button>
      </header>
      <div className="guide-body">
        <p>试播无需安装这些组件。要让角色用自己的声音接话，请先准备语音环境，再按需填写模型接口和直播间信息。</p>
        <ol>{Object.entries(steps).map(([key, [name, help]], index) => {
          const row = results.find(check => check.id === key)
          return <li key={key} data-check={row?.state}>
            <span className="check-icon">{!row ? index + 1 : row.state === 'found' ? <Check /> : row.state === 'missing' ? <CircleDashed /> : <CircleAlert />}</span>
            <div><strong>{name}</strong>{row && <small>{row.state === 'found' ? (key === 'device' ? '已指定' : '已找到') : row.state === 'missing' ? '缺失' : '待核对'}</small>}
              <p>{row?.detail ?? help}</p>
            </div>
          </li>
        })}</ol>
        <p className="extra">在控制台的「皮套」中可选应声雀或自己的 PNG 角色。使用 Live2D 需另外准备授权组件和模型。</p>
      </div>
      <footer>
        <p role="status">{error ? '检查失败，请核对应用目录的读取权限。' : window.rehearsal
          ? '检查配置、文件和 GGUF 文件头，不验证硬件或实际出声。不读 .env，不查目录链接和系统 PATH。'
          : '用 CueTori.exe --rehearsal 打开桌面试播，可手动检查本机文件。'}</p>
        {window.rehearsal ? <button className="primary" onClick={() => void inspect()} disabled={checking}>
          <HardDrive />{checking ? '检查中…' : results.length ? '重新检查' : '检查本机'}</button>
          : <button className="primary" onClick={() => dialog.current?.close()}>返回试播</button>}
      </footer>
    </div>
  </dialog>
}

function Stage() {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => player.mount(ref.current!), [])
  const caption = useSyncExternalStore(player.subtitles.subscribe, player.subtitles.getSnapshot)
  const { phase, emotion } = useSyncExternalStore(player.subscribe, player.snapshot)
  return <div className="scene" aria-label="应声雀舞台">
    <div className="sky" aria-hidden="true">
      <div className="disc" /><div className="orbit" /><div className="orbit reverse" />
      <i /><i /><i /><i /><Music2 className="note" />
    </div>
    <div className="scene-top">
      <span className="name"><AudioLines /> 应声雀</span>
      <span className="status" data-phase={phase}><i />{labels[phase]}</span>
    </div>
    <div className="character" ref={ref} aria-label={'应声雀 · ' + emotions[emotion]} />
    {phase === 'reading' && <div className="thought" aria-hidden="true"><b /><b /><b /></div>}
    <div className="caption" role="status" aria-live="polite">
      {caption.visible && <span key={caption.id}>{caption.text}</span>}
    </div>
  </div>
}

function Studio() {
  const makerOnly = window.rehearsal?.makerOnly
  const [guide, setGuide] = useState(!!makerOnly)
  const [configured, setConfigured] = useState(false)
  const setup = configured ? undefined : window.rehearsal?.setup
  const [leaving, setLeaving] = useState(false)
  const state = useSyncExternalStore(player.subscribe, player.snapshot)
  const { index, phase, sound, notice } = state
  const running = ['reading', 'reply', 'between', 'preparing'].includes(phase)
  const openStudio = window.rehearsal?.studio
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
      <h1>离线试播</h1>
      <div className="actions">
        <button className={setup ? 'primary' : 'secondary'} onClick={() => { if (running) player.stop(); setGuide(true) }}>
          <BookOpen />{makerOnly ? '制作音色' : setup ? '首次语音配置' : '使用向导'}
        </button>
        {openStudio && <button className="studio" disabled={leaving} onClick={() => {
          if (running) player.stop()
          if (window.confirm('将退出试播，启动真实内核和控制台。程序会按本地配置加载设备与服务。确定进入吗？')) {
            setLeaving(true)
            void openStudio().catch(() => setLeaving(false))
          }
        }}>进入控制台<ArrowUpRight /></button>}
      </div>
    </header>
    <main>
      <section className="stage-panel">
        <Stage />
        <div className="transport">
          <button className={'primary' + (running ? ' stop' : '')} aria-keyshortcuts="Space"
            onClick={() => running ? player.stop() : player.play(0, true)}>
            {running ? <><Square fill="currentColor" />打断</> : phase === 'ready' ?
              <><Play fill="currentColor" />开始试播</> : <><RotateCcw />重新试播</>}
          </button>
          <button className="secondary next" onClick={() => player.play((index + 1) % cues.length, state.all)}><SkipForward />下一条</button>
          <label className="audio" title="试播使用系统默认输出。切换声音会停止当前试播。">
            {sound === 'silent' ? <VolumeX /> : sound === 'voice' ? <Volume2 /> : <Music2 />}
            <select aria-label="试播声音，使用系统默认输出" value={sound} onChange={event => player.setSound(event.target.value as Sound)}>
              {window.rehearsal && <option value="voice">本机朗读</option>}
              <option value="chirp">电子鸟鸣</option><option value="silent">静音试播</option>
            </select><ChevronDown />
          </label>
        </div>
      </section>
      <section className="chat">
        <header><h2><MessageCircle />模拟弹幕</h2><span>共 {cues.length} 条</span></header>
        <p>点选一条弹幕，试试不同表情</p>
        <ol>{cues.map((cue, i) => {
          const active = i === index && running
          return <li key={cue.emotion}>
            <button onClick={() => player.play(i)} aria-pressed={active} aria-label={cue.user + '，' + cue.text + '，' + emotions[cue.emotion]}>
              <span aria-hidden="true" className={'avatar user' + (i % 5)}>{cue.user[0]}</span>
              <span className="line">
                <span className="by">{cue.user}<span>{emotions[cue.emotion]}</span></span>
                <strong>{cue.text}</strong>
              </span>
              <span className="trigger">{active ? <AudioLines /> : <Play fill="currentColor" />}</span>
            </button>
          </li>
        })}</ol>
      </section>
    </main>
    <footer className="foot">
      <span role="status"><ShieldCheck />{notice || '虚构弹幕与预设回复。开启声音后使用系统默认输出，与直播声卡设置无关。'}</span>
      <span className="keys"><kbd>Space</kbd> 播放 / 打断</span>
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
