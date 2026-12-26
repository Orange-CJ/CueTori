import { lazy, Suspense, useEffect, useState } from 'react'
import type { VtsStatus } from '../../../contracts/index'
import type { VtsSetupBridge } from './VtsSetupWizard'
import { ArrowLeftRight, RotateCw } from 'lucide-react'
import {
  AckBanner,
  SegmentedControl,
  StatusPill,
  StudioButton,
  StudioCard,
  type AckState,
} from '../ui/primitives'

const VtsSetupWizard = lazy(() => import('./VtsSetupWizard').catch(() => ({
  default: () => <p className="studio-error" role="alert">VTS 向导加载失败，请刷新控制台后重试。当前舞台未切换。</p>,
})))

export type RendererKind = 'live2d' | 'vts'
type NativeStart = 'config' | 'bird'

export interface DesktopRendererState {
  current: RendererKind
  managed: boolean
  checking: boolean
  switching: boolean
  launchSource?: 'web' | 'blivechat'
  hasNativeDefault?: boolean
  reason?: string
}

export interface DesktopControlBridge extends VtsSetupBridge {
  rendererState: () => Promise<DesktopRendererState>
  changeVtsModel?: (action: 'prepare' | 'resume') => Promise<{ ok: boolean; message?: string }>
  switchRenderer: (target: RendererKind, setupId?: string, nativeStart?: NativeStart) => Promise<{ ok: boolean; message?: string }>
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

function revealVtsError(node: HTMLDivElement | null) {
  node?.scrollIntoView({ block: 'nearest' })
}

export function RendererSwitchCard({
  current,
  desktop,
  vtsState,
}: {
  current: RendererKind
  desktop: boolean
  vtsState?: VtsStatus['state']
}) {
  const bridge = desktop ? readBridge() : null
  const [info, setInfo] = useState<DesktopRendererState | null>(null)
  const [pending, setPending] = useState<RendererKind>(current)
  const [nativeStart, setNativeStart] = useState<'saved' | NativeStart>('saved')
  const [askPrepare, setAskPrepare] = useState(false)
  const held = vtsState === 'prepared' || vtsState === 'unconfirmed'
  const [managing, setManaging] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [feedback, setFeedback] = useState<AckState | null>(null)
  const busy = submitting || !!info?.checking || !!info?.switching || vtsState === 'preparing' || vtsState === 'resuming'
  const ack: AckState | null = info?.switching ? { tone: 'pending', text: '正在重启桌面与托管内核…' }
    : info?.checking ? { tone: 'pending', text: '正在检查渲染端…' } : feedback

  useEffect(() => {
    setPending(current)
    setAskPrepare(false)
    setManaging(false)
    setNativeStart('saved')
  }, [current])

  useEffect(() => {
    if (!bridge) {
      setInfo(null)
      return
    }
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      try {
        const state = await bridge.rendererState()
        if (disposed) return
        setInfo(state)
        // Only a page reopened mid-check lacks the original switch promise.
        if (state.checking && !state.switching) timer = setTimeout(refresh, 500)
      } catch (error) {
        if (disposed) return
        setInfo({
          current,
          managed: false,
          checking: false,
          switching: false,
          reason: `无法读取桌面切换状态：${error instanceof Error ? error.message : String(error)}`,
        })
      }
    }
    void refresh()
    return () => { disposed = true; clearTimeout(timer) }
  }, [bridge, current])

  const canSwitch = Boolean(bridge && info?.managed && !busy)
  const needsConfirm = Boolean(bridge && info?.managed && (pending !== current || managing))

  const cancel = () => {
    setManaging(false)
    setPending(current)
    setFeedback(null)
  }
  useEffect(() => {
    if (!needsConfirm) return
    window.addEventListener('desktop-control-close', cancel)
    return () => window.removeEventListener('desktop-control-close', cancel)
  }, [current, needsConfirm])

  const changeModel = async (action: 'prepare' | 'resume') => {
    if (!canSwitch || !bridge?.changeVtsModel) return
    setSubmitting(true)
    setAskPrepare(false)
    setFeedback({ tone: 'pending', text: action === 'prepare' ? '正在打断播报并释放表情…' : '正在核对原档案…' })
    try {
      const result = await bridge.changeVtsModel(action)
      setFeedback(result.ok ? null : { tone: 'err', text: result.message || '换模状态未确认，请检查 VTS。' })
    } catch {
      setFeedback({ tone: 'err', text: '未收到换模确认，请检查桌面与内核连接。' })
    } finally { setSubmitting(false) }
  }

  const confirmSwitch = async (setupId?: string) => {
    if (!bridge || !needsConfirm || busy) return
    setSubmitting(true)
    setFeedback({ tone: 'pending', text: pending === 'vts' ? '正在检查 VTS 授权、皮套和表情映射…' : '正在检查原生角色资源和所需组件…' })
    try {
      const start = pending === 'live2d' && nativeStart !== 'saved' ? nativeStart : undefined
      const result = await bridge.switchRenderer(pending, setupId, start)
      if (!result.ok) {
        setSubmitting(false)
        setFeedback({ tone: 'err', text: result.message || '切换渲染端失败，请检查配置后重试。' })
        return
      }
      setFeedback({ tone: 'ok', text: '校验通过，正在重启桌面与托管内核…' })
    } catch (error) {
      setSubmitting(false)
      setFeedback({ tone: 'err', text: error instanceof Error ? error.message : String(error) })
    }
  }

  const confirmation = (setupId?: string) => (
    <div className="rounded-lg bg-studio-well border border-amber-400/30 p-2.5 flex flex-col gap-2 text-xs leading-5">
      {pending === 'live2d' && <fieldset className="flex flex-col gap-1.5">
        <legend className="mb-1.5 text-slate-300">本次启动角色</legend>
        <SegmentedControl<'saved' | NativeStart>
          options={[
            { value: 'saved', label: '上次角色', disabled: busy },
            ...(info?.hasNativeDefault ? [{ value: 'config' as const, label: '配置默认', disabled: busy }] : []),
            { value: 'bird', label: '应声雀', disabled: busy },
          ]}
          value={nativeStart}
          onChange={value => { setNativeStart(value); setFeedback(null) }}
        />
        <p className="m-0 text-slate-400">
          {nativeStart === 'saved'
            ? '未保存过角色时使用配置默认值。没有可用角色时可选应声雀。'
            : '仅本次启动使用，切换不会改写原角色和校准记录。'}
        </p>
      </fieldset>}
      <p className="m-0 text-amber-200">
        {pending === 'vts'
          ? current === 'vts'
            ? '预检通过后才会应用档案并重启。预检失败将保留当前档案并继续暂停播报。'
            : setupId
              ? '预检通过后才会保存配置、中断播报并重启。预检失败会保留当前舞台。OBS 画面需切到 Spout2。'
              : '请先打开 VTS 并加载对应皮套。预检通过后将中断播报并重启，OBS 需切到 Spout2 画面源。'
          : '应声雀和 PNG 无需 Core。预检通过后将中断播报并重启，OBS 需切回原有画面源。'}
      </p>
      <p className="m-0 text-amber-200">
        重启会断开直播间连接。由控制台启动的 BliveChat 需手动重新启动。
        {info?.launchSource && <>启动参数已指定{info.launchSource === 'web' ? ' Web 直连' : ' BliveChat 身份码'}，重启后将优先使用该弹幕源。</>}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <StudioButton variant="primary" size="sm" disabled={busy} onClick={() => void confirmSwitch(setupId)}>
          <RotateCw className="w-3.5 h-3.5" />
          <span>{setupId ? '确认保存并重启' : '确认切换并重启'}</span>
        </StudioButton>
        <StudioButton size="sm" disabled={busy} onClick={cancel}>取消</StudioButton>
      </div>
    </div>
  )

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
            setAskPrepare(false)
            setManaging(false)
            setPending(value)
            setNativeStart('saved')
            setFeedback(null)
          }}
        />

        {held && info?.managed && (
          <p role="status" className="m-0 text-xs leading-5 text-amber-200">
            {vtsState === 'prepared'
              ? '已暂停注入。现在可在 VTS 更换皮套，加载完成后到「管理皮套档案」识别当前皮套。'
              : '未确认释放，请勿换模。检查连接与表情，恢复原档案后重试。'}
            {needsConfirm && '取消配置不会恢复播报，返回后可选择恢复原档案。'}
          </p>
        )}
        {current === 'vts' && !needsConfirm && info?.managed && bridge?.vtsProfiles && (
          askPrepare && vtsState === 'ready' ? (
            <div className="flex flex-col gap-2 rounded-lg border border-amber-400/30 bg-studio-well p-2.5 text-xs leading-5">
              <p className="m-0 text-amber-200">将打断当前播报并暂停新播报，待回复仍会按原规则过期。请等释放确认后再去 VTS 换模。</p>
              <div className="flex flex-wrap gap-2">
                <StudioButton size="sm" variant="primary" disabled={busy} onClick={() => void changeModel('prepare')}>确认打断并准备</StudioButton>
                <StudioButton size="sm" disabled={busy} onClick={() => setAskPrepare(false)}>取消</StudioButton>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              {bridge.changeVtsModel && (held ? (
                <StudioButton size="sm" disabled={!canSwitch} onClick={() => void changeModel('resume')}>恢复原档案</StudioButton>
              ) : (
                <StudioButton size="sm" disabled={!canSwitch || vtsState !== 'ready'}
                  onClick={() => { setAskPrepare(true); setFeedback(null) }}>准备换模</StudioButton>
              ))}
              <StudioButton size="sm" disabled={!canSwitch}
                onClick={() => { setAskPrepare(false); setManaging(true); setFeedback(null) }}>管理皮套档案</StudioButton>
            </div>
          )
        )}

        {needsConfirm && (pending === 'vts' && typeof bridge?.vtsSetupState === 'function' ? (
          <Suspense fallback={<p className="m-0 text-xs text-slate-400">正在打开 VTS 设置…</p>}>
            <VtsSetupWizard bridge={bridge} usingVts={current === 'vts'} canApplyProfiles={current !== 'vts' || vtsState === 'prepared'}
              confirming={busy} confirmation={confirmation}
              cancel={cancel} clearAck={() => setFeedback(null)} />
          </Suspense>
        ) : confirmation())}

        {!bridge && (
          <p className="m-0 text-xs leading-5 text-slate-400">
            图形化切换仅在桌面托管内核下可用。当前请停止旧内核后，使用 <code>--renderer {current === 'vts' ? 'live2d' : 'vts'}</code> 重启。
          </p>
        )}

        {bridge && info && !info.managed && info.reason && (
          <p className="m-0 text-xs leading-5 text-amber-300">{info.reason}</p>
        )}

        {pending === 'vts' && ack?.tone === 'err' ? (
          <div ref={revealVtsError} role="alert" className="scroll-mb-2">
            <AckBanner ack={ack} />
          </div>
        ) : <AckBanner ack={ack} />}
      </div>
    </StudioCard>
  )
}
