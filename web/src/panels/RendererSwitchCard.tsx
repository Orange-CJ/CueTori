import { useEffect, useState } from 'react'
import { ArrowLeftRight, RotateCw } from 'lucide-react'
import {
  AckBanner,
  SegmentedControl,
  StatusPill,
  StudioButton,
  StudioCard,
  type AckState,
} from '../ui/primitives'

export type RendererKind = 'live2d' | 'vts'

export interface DesktopRendererState {
  current: RendererKind
  managed: boolean
  switching: boolean
  launchSource?: 'web' | 'blivechat'
  reason?: string
}

export interface DesktopControlBridge {
  rendererState: () => Promise<DesktopRendererState>
  switchRenderer: (target: RendererKind) => Promise<{ ok: boolean; message?: string }>
}

declare global {
  interface Window {
    desktopControl?: DesktopControlBridge
  }
}

const OPTIONS = [
  { value: 'live2d', label: '原生舞台' },
  { value: 'vts', label: 'VTS 桥接' },
] as const

function readBridge(): DesktopControlBridge | null {
  if (typeof window === 'undefined') return null
  const bridge = window.desktopControl
  if (!bridge || typeof bridge.rendererState !== 'function' || typeof bridge.switchRenderer !== 'function') return null
  return bridge
}

export function RendererSwitchCard({
  current,
  desktop,
}: {
  current: RendererKind
  desktop: boolean
}) {
  const bridge = desktop ? readBridge() : null
  const [info, setInfo] = useState<DesktopRendererState | null>(null)
  const [pending, setPending] = useState<RendererKind>(current)
  const [busy, setBusy] = useState(false)
  const [ack, setAck] = useState<AckState | null>(null)

  useEffect(() => {
    setPending(current)
  }, [current])

  useEffect(() => {
    if (!bridge) {
      setInfo(null)
      return
    }
    let disposed = false
    void bridge.rendererState()
      .then(state => {
        if (disposed) return
        setInfo(state)
        if (state.switching) {
          setBusy(true)
          setAck({ tone: 'pending', text: '正在重启桌面与托管内核…' })
        }
      })
      .catch(error => {
        if (disposed) return
        setInfo({
          current,
          managed: false,
          switching: false,
          reason: `无法读取桌面切换状态：${error instanceof Error ? error.message : String(error)}`,
        })
      })
    return () => { disposed = true }
  }, [bridge, current])

  const canSwitch = Boolean(bridge && info?.managed && !busy)
  const needsConfirm = canSwitch && pending !== current

  const confirmSwitch = async () => {
    if (!bridge || !needsConfirm) return
    setBusy(true)
    setAck({ tone: 'pending', text: pending === 'vts' ? '正在检查 VTS 授权、皮套和表情映射…' : '正在检查原生角色资源和所需组件…' })
    try {
      const result = await bridge.switchRenderer(pending)
      if (!result.ok) {
        setBusy(false)
        setAck({ tone: 'err', text: result.message || '切换渲染端失败，请检查配置后重试。' })
        return
      }
      setAck({ tone: 'ok', text: '校验通过，正在重启桌面与托管内核…' })
    } catch (error) {
      setBusy(false)
      setAck({ tone: 'err', text: error instanceof Error ? error.message : String(error) })
    }
  }

  return (
    <StudioCard
      title="渲染端"
      icon={<ArrowLeftRight className="w-3.5 h-3.5" />}
      badge={<StatusPill label={current === 'vts' ? 'VTS 桥接' : '原生舞台'} tone="info" />}
      hint="切换会重启桌面和托管内核，仅对本次会话生效。请先保存修改。"
    >
      <div className="flex flex-col gap-2.5">
        <SegmentedControl
          options={OPTIONS.map(option => ({ ...option, disabled: !canSwitch }))}
          value={pending}
          onChange={value => {
            setPending(value)
            setAck(null)
          }}
        />

        {needsConfirm && (
          <div className="rounded-lg bg-studio-well border border-amber-400/30 p-2.5 flex flex-col gap-2 text-xs leading-5">
            <p className="m-0 text-amber-200">
              {pending === 'vts'
                ? '请先打开 VTS 并加载对应皮套。预检通过后将中断播报并重启，OBS 需切到 Spout2 画面源。'
                : '确认切回上次保存的原生角色？内置小鸟和 PNG 无需 Core。预检通过后将中断播报并重启，OBS 需切回原有画面源。'}
            </p>
            <p className="m-0 text-amber-200">
              重启会断开直播间连接。由控制台启动的 BliveChat 需手动重新启动。
              {info?.launchSource && <>启动参数已指定{info.launchSource === 'web' ? ' Web 直连' : ' BliveChat 身份码'}，重启后将优先使用该弹幕源。</>}
            </p>
            <div className="flex items-center gap-2">
              <StudioButton variant="primary" size="sm" disabled={busy} onClick={() => void confirmSwitch()}>
                <RotateCw className="w-3.5 h-3.5" />
                <span>确认切换并重启</span>
              </StudioButton>
              <StudioButton
                size="sm"
                disabled={busy}
                onClick={() => {
                  setPending(current)
                  setAck(null)
                }}
              >
                取消
              </StudioButton>
            </div>
          </div>
        )}

        {!bridge && (
          <p className="m-0 text-xs leading-5 text-slate-400">
            图形化切换仅在桌面托管内核下可用。当前请停止旧内核后，使用 <code>--renderer {current === 'vts' ? 'live2d' : 'vts'}</code> 重启。
          </p>
        )}

        {bridge && info && !info.managed && info.reason && (
          <p className="m-0 text-xs leading-5 text-amber-300">{info.reason}</p>
        )}

        <AckBanner ack={ack} />
      </div>
    </StudioCard>
  )
}
