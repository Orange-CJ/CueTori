import { t } from '../locale'
import { operatorLabel } from '../operatorText'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Plug, ScanFace } from 'lucide-react'
import { VtsProfiles, type ProfileChoice, type ProfileEdit, type ProfileList } from './VtsProfiles'
import { AckBanner, StudioButton, StudioInput, type AckState } from '../ui/primitives'

type Connection = { ok: true; mode: 'new' | 'pair' | 'inspect'; port: number }
type Failure = { ok: false; message: string }
type Preview = {
  name: string; port: number; expressions: number
  archive?: { name: string; source: 'new' | 'backup' | 'saved'; byName: boolean; unbound: boolean; bindings: number; bufferMs: number; recovery: boolean }
}

export interface VtsSetupBridge {
  vtsSetupState: () => Promise<Connection | { ok: true; mode: 'configured' } | { ok: true; mode: 'recover' } | Failure>
  vtsProfiles: (edit?: ProfileEdit) => Promise<ProfileList | Failure>
  previewVts: (id: string, port: number, mode: Connection['mode'] | 'profiles', choice?: ProfileChoice) =>
    Promise<{ ok: true; preview: Preview } | Failure>
  cancelVts: (id: string) => void
}

interface Props {
  usingVts: boolean
  canApplyProfiles: boolean
  bridge: VtsSetupBridge
  confirming: boolean
  confirmation: (id?: string) => ReactNode
  cancel: () => void
  clearAck: () => void
}

const sourceLabel = { new: '创建档案', saved: '使用档案', backup: '恢复备份' }

export default function VtsSetupWizard({ bridge, usingVts, canApplyProfiles, confirming, confirmation, cancel, clearAck }: Props) {
  const [managing, setManaging] = useState(usingVts)
  const [state, setState] = useState<Awaited<ReturnType<VtsSetupBridge['vtsSetupState']>>>()
  const [attempt, setAttempt] = useState(0)
  const [port, setPort] = useState('')
  const [preview, setPreview] = useState<Preview & { id: string; choice?: ProfileChoice }>()
  const [ack, setAck] = useState<AckState | null>(null)
  const request = useRef<string | null>(null)

  useEffect(() => {
    let active = true
    if (!managing) void bridge.vtsSetupState().then(result => {
      if (!active) return
      setState(result)
      if (result.ok && 'port' in result) setPort(String(result.port))
    }).catch(() => {
      if (active) setState({ ok: false, message: '无法读取 VTS 配置，请稍后重试。' })
    })
    return () => {
      active = false
      if (request.current) bridge.cancelVts(request.current)
      request.current = null
    }
  }, [bridge, attempt, managing])

  const pairing = !managing && state?.ok && state.mode !== 'inspect'
  const valid = /^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) <= 65535
  const waiting = ack?.tone === 'pending'
  const connect = async (target: number, mode: Connection['mode'] | 'profiles', choice?: ProfileChoice) => {
    if (request.current || confirming) return
    const id = crypto.randomUUID()
    request.current = id
    clearAck()
    setAck({ tone: 'pending', text: choice ? '正在核对当前皮套和本地档案…' : pairing
      ? '请在目标 VTS 窗口允许 CueTori Stage Bridge，随后会自动读取皮套。'
      : '请在桌面确认目标端口，随后会自动读取皮套。' })
    try {
      const result = await bridge.previewVts(id, target, mode, choice)
      if (request.current !== id) return
      if (!result.ok) {
        request.current = null
        setAck({ tone: 'err', text: result.message })
        return
      }
      setPreview({ ...result.preview, id, choice })
      setAck(null)
    } catch {
      if (request.current !== id) return
      bridge.cancelVts(id)
      request.current = null
      setAck({ tone: 'err', text: '连接中断，请检查 VTS 是否仍在运行。' })
    }
  }

  const back = () => {
    if (request.current) bridge.cancelVts(request.current)
    request.current = null
    setPreview(undefined)
    setAck(null)
    clearAck()
  }

  const openProfiles = (
    <StudioButton size="sm" disabled={confirming || waiting}
      onClick={() => { clearAck(); setAck(null); setManaging(true) }}>{t('管理皮套档案', 'Manage profiles')}</StudioButton>
  )
  if (managing || preview?.archive || (state?.ok && state.mode === 'recover')) {
    const entry = preview?.archive
    const choice = preview?.choice
    return entry && preview ? (
      <section aria-label={t('核对皮套档案', 'Check avatar profile')} className="flex min-w-0 flex-col gap-2 text-xs leading-5">
        <div className="flex min-w-0 flex-col gap-1 rounded-lg border border-white/10 bg-studio-well p-2.5">
          <div className="flex items-start gap-2">
            <ScanFace className="mt-0.5 size-4 shrink-0 text-sky-300" />
            <strong className="min-w-0 break-all text-slate-100">{operatorLabel(sourceLabel[entry.source])} · {entry.name}</strong>
            <StudioButton size="xs" className="ml-auto shrink-0" disabled={confirming} onClick={back}>{choice ? t('返回档案', 'Back to profiles') : t('上一步', 'Previous')}</StudioButton>
          </div>
          <span className="break-all text-slate-300">{t('VTS 当前皮套 ·', 'Current VTS avatar ·')} {preview.name} {t('· 端口', '· Port')} {preview.port}</span>
          <span className="text-slate-400">{t('缓冲', 'Buffer')} {entry.bufferMs} {t('ms · 已绑定', 'ms · Bound')} {entry.bindings} {t('个表情 · MouthOpen 可用', 'expressions · MouthOpen available')}</span>
          {entry.source === 'new' && <span>{t('将使用默认动作参数，保留其他皮套的设置。', 'Uses default motion settings and preserves other avatars’ settings.')}</span>}
          {entry.source === 'backup' && <span>{t('恢复后，原档案的参数将保留为备份。', 'The original profile settings will be saved as a backup.')}</span>}
          {entry.unbound && !entry.byName && <span className="text-amber-200">{t('原配置尚未绑定模型 ID。请确认这套参数属于当前皮套，保存后将按 ID 识别。', 'This profile is not linked yet. Verify the settings belong to this avatar. Saving links its model ID.')}</span>}
          {entry.byName && (
            <>
              <span className="text-amber-200">{t('按原名称匹配，请确认这是原皮套。保存后将按模型 ID 识别。', 'Matched by name. Confirm this is the original avatar. Saving links the model ID.')}</span>
              {canApplyProfiles && choice && entry.source !== 'backup' && (
                <StudioButton className="self-start" size="xs" disabled={confirming} onClick={() => {
                  back()
                  void connect(preview.port, 'profiles', { ...choice, index: null, separate: true })
                }}>{t('这是同名新皮套，单独建档', 'Different avatar with the same name. Create a profile')}</StudioButton>
              )}
            </>
          )}
          {entry.recovery && <span className="text-amber-200">{t('将重建当前配置。无法解析的原文件会另存为本地备份。', 'Rebuilds the current settings and backs up the unreadable file locally.')}</span>}
        </div>
        {canApplyProfiles ? confirmation(preview.id) : (
          <div role="alert" className="flex flex-wrap items-center gap-2 text-amber-200">
            {t('换模准备已失效，请检查桥接状态后重新准备。', 'Preparation expired. Check the bridge and prepare again.')}
            <StudioButton size="sm" disabled={confirming} onClick={cancel}>{t('取消', 'Cancel')}</StudioButton>
          </div>
        )}
      </section>
    ) : <VtsProfiles bridge={bridge} busy={waiting || confirming} feedback={ack} cancel={cancel}
      clear={() => { setAck(null); clearAck() }}
      inspect={canApplyProfiles ? (target, choice) => void connect(target, 'profiles', choice) : undefined} />
  }

  if (!state?.ok) return (
    <div className="flex flex-wrap items-center gap-2">
      {state ? (
        <>
          <div role="alert"><AckBanner ack={{ tone: 'err', text: state.message }} /></div>
          <StudioButton size="sm" onClick={() => { setState(undefined); setAttempt(n => n + 1) }}>{t('重新检查', 'Check again')}</StudioButton>
        </>
      ) : <span role="status" className="text-xs text-slate-400">{t('正在检查本地配置…', 'Checking local settings…')}</span>}
      <StudioButton size="sm" onClick={cancel}>{t('取消', 'Cancel')}</StudioButton>
    </div>
  )
  if (state.mode === 'configured') return <>{openProfiles}{confirmation()}</>

  return (
    <section aria-label={t('VTS 首次配置', 'First-time VTS setup')} className="flex min-w-0 flex-col gap-2.5 text-xs leading-5">
      <div className="flex items-center gap-2 text-slate-400">
        <span className={preview ? 'text-emerald-300' : 'text-sky-300'} aria-current={!preview ? 'step' : undefined}>
          {preview ? <Check className="inline size-3.5" /> : '1'} {t('连接 VTS', 'Connect VTS')}
        </span>
        <span className="h-px flex-1 bg-white/10" />
        <span className={preview ? 'text-sky-300' : undefined} aria-current={preview ? 'step' : undefined}>{t('2 核对皮套', '2 Check avatar')}</span>
      </div>
      {preview ? (
        <>
          <div className="rounded-lg border border-white/10 bg-studio-well p-2.5">
            <div className="flex items-start gap-2">
              <ScanFace className="mt-0.5 size-4 shrink-0 text-sky-300" />
              <strong className="min-w-0 break-all text-slate-100">{preview.name}</strong>
              <StudioButton size="xs" className="ml-auto shrink-0" disabled={confirming} onClick={back}>{t('上一步', 'Previous')}</StudioButton>
            </div>
            <p className="mb-0 mt-1 text-slate-300">{t('端口', 'Port')} {preview.port} {t('· MouthOpen 可用 ·', '· MouthOpen available ·')} {preview.expressions} {t('个表情', 'expressions')}</p>
            <p className="m-0 text-slate-400">
              {state.mode === 'pair' ? t('保留已有的参数和表情映射。', 'Keep existing parameters and expression mappings.') : t('使用默认动作参数，暂不绑定表情。', 'Use default motion settings and leave expressions unbound.')}
              {t('请在 VTS 中确认 MouthOpen 已映射到开口参数。', 'In VTS, verify that MouthOpen maps to the mouth opening parameter.')}
            </p>
          </div>
          {confirmation(preview.id)}
        </>
      ) : (
        <>
          <p className="m-0 text-slate-300">{t('在 VTube Studio 加载皮套，开启插件 API，核对端口。', 'Load your avatar in VTube Studio, enable the plugin API and check the port.')}</p>
          <label className="flex items-center justify-between gap-3">
            <span className="text-slate-200">{t('插件 API 端口', 'Plugin API port')}</span>
            <StudioInput className="max-w-28 tabular-nums" inputMode="numeric" maxLength={5} value={port}
              readOnly={state.mode === 'pair'} disabled={waiting} aria-invalid={!valid}
              onChange={event => { setPort(event.target.value); setAck(null) }} />
          </label>
          {!valid && <span className="text-rose-300">{t('端口应为 1–65535 之间的整数。', 'Enter a whole number from 1 to 65535.')}</span>}
          <p className="m-0 text-slate-400">
            {state.mode === 'pair' ? t('配对会保留原配置。模型 ID 匹配时会同时登记档案。', 'Pairing keeps your settings and records a matching model ID in the profile library.') : state.mode === 'inspect' ? t('已找到授权，只补充模型配置。', 'Authorization found. Only model setup is needed.') : t('首次连接需要在 VTS 中允许授权。', 'Allow access in VTS on first connection.')}
            {t('只连接本机，预览期间不会驱动角色或切换舞台。', 'Connects locally. Preview keeps the avatar and stage unchanged.')}
          </p>
          {ack && <div role="status"><AckBanner ack={ack} /></div>}
          <div className="flex flex-wrap gap-2">
            <StudioButton variant="primary" size="sm" onClick={() => void connect(Number(port), state.mode)} disabled={!valid || waiting}>
              <Plug className="size-3.5" />{waiting ? t('正在连接…', 'Connecting…') : pairing ? t('配对并读取皮套', 'Pair and read avatar') : t('使用已有授权读取皮套', 'Read avatar with existing permission')}
            </StudioButton>
            <StudioButton size="sm" onClick={cancel}>{t('取消', 'Cancel')}</StudioButton>
          </div>
        </>
      )}
    </section>
  )
}
