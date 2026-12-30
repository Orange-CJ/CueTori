import { t } from '../locale'
import { operatorLabel } from '../operatorText'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Activity, Download, Eye, FlaskConical, Mic, MicOff, Waves, Wind } from 'lucide-react'
import { initial } from '../../../contracts/index'
import type { PanelContext } from './shared'
import type { CalibrationStore } from '../state/panelStores'
import {
  AccordionCard,
  StatusPill,
  StudioButton,
  StudioCard,
  StudioSelect,
  StudioSlider,
} from '../ui/primitives'

const GAZE_LABELS: Record<'camera' | 'danmaku_box' | 'secondary_monitor' | 'idle', string> = {
  camera: '主镜头',
  danmaku_box: '弹幕区',
  secondary_monitor: '副屏',
  idle: '待机视线',
}

export function CalibrationPanel({ store, ctx, sandbox }: { store: CalibrationStore; ctx: PanelContext; sandbox: boolean }) {
  const cfg = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  const [sandboxGaze, setSandboxGaze] = useState<keyof typeof GAZE_LABELS>('camera')
  const [micActive, setMicActive] = useState(false)
  const [micStatus, setMicStatus] = useState('')
  const cleanupMicRef = useRef<(() => void) | null>(null)
  const micStartingRef = useRef(false)
  const disposedRef = useRef(false)

  useEffect(() => {
    disposedRef.current = false
    return () => {
      disposedRef.current = true
      cleanupMicRef.current?.()
      cleanupMicRef.current = null
    }
  }, [])

  const toggleMicrophone = async () => {
    if (micStartingRef.current) return
    if (cleanupMicRef.current !== null) {
      cleanupMicRef.current()
      cleanupMicRef.current = null
      setMicActive(false)
      return
    }
    micStartingRef.current = true
    let acquiredStream: MediaStream | undefined
    let audioContext: AudioContext | undefined
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      acquiredStream = stream
      if (disposedRef.current) {
        stream.getTracks().forEach(t => t.stop())
        return
      }
      const audio = new AudioContext()
      audioContext = audio
      const input = audio.createMediaStreamSource(stream)
      const analyser = audio.createAnalyser()
      analyser.fftSize = initial.fftSize
      analyser.smoothingTimeConstant = initial.fftSmoothing
      input.connect(analyser)
      const samples = new Float32Array(analyser.fftSize)
      const frequencies = new Float32Array(analyser.frequencyBinCount)
      const band = (low: number, high: number) => {
        const start = Math.round((low * analyser.fftSize) / audio.sampleRate)
        const end = Math.min(frequencies.length - 1, Math.round((high * analyser.fftSize) / audio.sampleRate))
        let sum = 0
        for (let i = start; i <= end; i++) sum += Math.pow(10, frequencies[i] / 20)
        return sum / (end - start + 1)
      }
      let frame = 0
      const tick = () => {
        analyser.getFloatTimeDomainData(samples)
        analyser.getFloatFrequencyData(frequencies)
        const rms = Math.sqrt(samples.reduce((s, x) => s + x * x, 0) / samples.length)
        ctx.frames.microphone = { rms, low: band(100, 400), high: band(2000, 8000) }
        setMicStatus(`RMS ${rms.toFixed(4)} · ${audio.sampleRate} Hz · ${t('无扬声器回路', 'No speaker output')}`)
        frame = requestAnimationFrame(tick)
      }
      setMicActive(true)
      tick()
      cleanupMicRef.current = () => {
        cancelAnimationFrame(frame)
        input.disconnect()
        stream.getTracks().forEach(t => t.stop())
        void audio.close()
        ctx.frames.microphone = null
        setMicStatus('麦克风已关闭')
      }
    } catch (error) {
      acquiredStream?.getTracks().forEach(t => t.stop())
      void audioContext?.close()
      ctx.frames.microphone = null
      setMicActive(false)
      setMicStatus(String(error))
    } finally {
      micStartingRef.current = false
    }
  }

  return (
    <>
      <StudioCard
        title={t('待机动作与呼吸', 'Idle motion and breathing')}
        icon={<Wind className="w-3.5 h-3.5" />}
        badge={<StatusPill label={t('实时同步', 'Live sync')} tone="info" />}
        hint={t('控制待机微晃、视线漫游与偶发小动作幅度（0 = 静止，1.0 = 温柔日常，1.5 = 更活泼）。双击标签可复位。', 'Adjust idle sway, wandering gaze and occasional movements. 0 is still, 1.0 is gentle and 1.5 is livelier. Double-click a label to reset.')}
      >
        <div className="flex flex-col gap-3">
          <StudioSlider
            label={t('待机活泼度', 'Idle motion')}
            value={cfg.idleEnergy ?? 1}
            min={0}
            max={1.5}
            step={0.05}
            defaultValue={1}
            onChange={v =>
              store.mutate(c => {
                c.idleEnergy = v
              })
            }
          />
          <StudioSlider
            label={t('呼吸周期', 'Breathing cycle')}
            value={cfg.breathPeriodSec}
            min={2.5}
            max={7}
            step={0.1}
            unit="s"
            defaultValue={4.2}
            onChange={v =>
              store.mutate(c => {
                c.breathPeriodSec = v
              })
            }
          />
        </div>
      </StudioCard>

      <AccordionCard
        title={t('头部与眼睑物理弹簧', 'Head and eyelid springs')}
        icon={<Activity className="w-3.5 h-3.5" />}
        badge={<span className="font-mono text-[10.5px] text-slate-500">{t('4 项', '4 settings')}</span>}
        hint={t('实时调节惯性与阻尼，变更自动同步至 OBS 舞台。', 'Adjust inertia and damping live. Changes sync to the OBS stage.')}
        defaultOpen
      >
        <div className="flex flex-col gap-3">
          <StudioSlider
            label={t('头部刚度 k', 'Head stiffness k')}
            value={cfg.head.k}
            min={70}
            max={140}
            step={1}
            onChange={v =>
              store.mutate(c => {
                c.head.k = v
              })
            }
          />
          <StudioSlider
            label={t('头部阻尼 d', 'Head damping d')}
            value={cfg.head.d}
            min={13}
            max={23}
            step={0.1}
            onChange={v =>
              store.mutate(c => {
                c.head.d = v
              })
            }
          />
          <StudioSlider
            label={t('眼睑刚度 k', 'Eyelid stiffness k')}
            value={cfg.lid.k}
            min={300}
            max={500}
            step={1}
            onChange={v =>
              store.mutate(c => {
                c.lid.k = v
              })
            }
          />
          <StudioSlider
            label={t('眼睑阻尼 d', 'Eyelid damping d')}
            value={cfg.lid.d}
            min={26}
            max={45}
            step={0.1}
            onChange={v =>
              store.mutate(c => {
                c.lid.d = v
              })
            }
          />
        </div>
      </AccordionCard>

      <AccordionCard
        title={t('口型包络与表情权重', 'Lip sync and expression strength')}
        icon={<Waves className="w-3.5 h-3.5" />}
        badge={<span className="font-mono text-[10.5px] text-slate-500">{t('4 项', '4 settings')}</span>}
      >
        <div className="flex flex-col gap-3">
          <StudioSlider
            label={t('RMS 静音门限', 'RMS silence threshold')}
            value={cfg.noiseFloor}
            min={0}
            max={0.1}
            step={0.001}
            onChange={v =>
              store.mutate(c => {
                c.noiseFloor = v
              })
            }
          />
          <StudioSlider
            label={t('张嘴响应 Attack', 'Mouth attack')}
            value={cfg.attackSec}
            min={0.015}
            max={0.045}
            step={0.001}
            unit="s"
            onChange={v =>
              store.mutate(c => {
                c.attackSec = v
              })
            }
          />
          <StudioSlider
            label={t('闭嘴回落 Release', 'Mouth release')}
            value={cfg.releaseSec}
            min={0.035}
            max={0.09}
            step={0.001}
            unit="s"
            onChange={v =>
              store.mutate(c => {
                c.releaseSec = v
              })
            }
          />
          <StudioSlider
            label={t('表情幅度权重', 'Expression strength')}
            value={cfg.emotionWeight}
            min={0}
            max={2}
            step={0.01}
            onChange={v =>
              store.mutate(c => {
                c.emotionWeight = v
              })
            }
          />
        </div>
      </AccordionCard>

      <AccordionCard
        title={t('凝视目标偏置', 'Gaze offsets')}
        icon={<Eye className="w-3.5 h-3.5" />}
        badge={<span className="font-mono text-[10.5px] text-slate-500">{t('4 组', '4 targets')}</span>}
      >
        <div className="flex flex-col gap-3">
          {(Object.keys(GAZE_LABELS) as Array<keyof typeof GAZE_LABELS>).map(target => (
            <div
              key={target}
              className="rounded-lg bg-studio-well border border-white/[0.06] p-2.5 flex flex-col gap-2.5"
            >
              <div className="text-[11px] font-semibold text-slate-300">{operatorLabel(GAZE_LABELS[target])}</div>
              <StudioSlider
                label={t('水平 X', 'Horizontal X')}
                value={cfg.gaze[target][0]}
                min={-1}
                max={1}
                step={0.01}
                onChange={v =>
                  store.mutate(c => {
                    c.gaze[target][0] = v
                  })
                }
              />
              <StudioSlider
                label={t('垂直 Y', 'Vertical Y')}
                value={cfg.gaze[target][1]}
                min={-1}
                max={1}
                step={0.01}
                onChange={v =>
                  store.mutate(c => {
                    c.gaze[target][1] = v
                  })
                }
              />
            </div>
          ))}
        </div>
      </AccordionCard>

      <StudioCard title={t('配置备份', 'Back up settings')} icon={<Download className="w-3.5 h-3.5" />}>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11.5px] text-slate-400">{t('导出当前皮套校准与后端设置快照', 'Export current avatar calibration and backend settings')}</span>
          <StudioButton size="sm" onClick={store.exportConfig}>
            <Download className="w-3.5 h-3.5" />
            <span>{t('导出 JSON', 'Export JSON')}</span>
          </StudioButton>
        </div>
      </StudioCard>

      {sandbox && (
        <StudioCard
          title={t('离线沙盒测试', 'Offline sandbox')}
          icon={<FlaskConical className="w-3.5 h-3.5" />}
          hint={t('仅在 ?mode=sandbox 下启用，麦克风不回放至扬声器。', 'Only available in ?mode=sandbox. Mic audio stays off the speakers.')}
        >
          <div className="flex flex-col gap-2.5">
            <label className="flex flex-col gap-1.5">
              <span className="text-[11.5px] font-medium text-slate-300">{t('测试凝视方向', 'Test gaze direction')}</span>
              <StudioSelect
                value={sandboxGaze}
                onChange={e => {
                  const next = e.currentTarget.value as keyof typeof GAZE_LABELS
                  setSandboxGaze(next)
                  ctx.bus.emit('gaze', { target: next })
                }}
              >
                {(Object.keys(GAZE_LABELS) as Array<keyof typeof GAZE_LABELS>).map(value => (
                  <option key={value} value={value}>
                    {operatorLabel(GAZE_LABELS[value])} ({value})
                  </option>
                ))}
              </StudioSelect>
            </label>
            <div className="flex items-center gap-2">
              <StudioButton
                variant={micActive ? 'danger' : 'primary'}
                size="sm"
                onClick={() => void toggleMicrophone()}
              >
                {micActive ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
                <span>{micActive ? t('关闭离线麦克风', 'Turn mic off') : t('开启离线麦克风', 'Turn mic on')}</span>
              </StudioButton>
            </div>
            {micStatus && (
              <div className="font-mono text-[11px] text-slate-400 bg-studio-well border border-white/[0.06] rounded-md px-2.5 py-1.5">
                {operatorLabel(micStatus)}
              </div>
            )}
          </div>
        </StudioCard>
      )}
    </>
  )
}
