import { t } from '../locale'
import { useEffect, useState } from 'react'
import { RefreshCw, ScanFace } from 'lucide-react'
import { AckBanner, StudioButton, StudioInput, StudioSelect, type AckState } from '../ui/primitives'
import type { VtsSetupBridge } from './VtsSetupWizard'

export interface ProfileList {
  ok: true
  revision: string
  profiles: {
    index: number; name: string; port: number; current: boolean
    bufferMs: number; bindings: number; backedUp: boolean
  }[]
}

export type ProfileChoice = { revision: string; index: number | null; restore: boolean; separate?: boolean }
type Action = 'rename' | 'backup' | 'remove'
export type ProfileEdit = { revision: string; index: number; action: Action; name?: string }
interface Props {
  bridge: VtsSetupBridge
  busy: boolean
  feedback: AckState | null
  clear: () => void
  cancel: () => void
  inspect?: (port: number, choice: ProfileChoice) => void
}

const done = { rename: '档案已重命名。', backup: '已备份这套皮套的参数和表情映射。', remove: '已移除本地档案及其备份。' }

export function VtsProfiles({ bridge, busy, feedback, clear, cancel, inspect }: Props) {
  const [list, setList] = useState<ProfileList>()
  const [attempt, setAttempt] = useState(0)
  const [index, setIndex] = useState(-1)
  const [editing, setEditing] = useState<Action>()
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [ack, setAck] = useState<AckState | null>(null)
  const active = list?.profiles.find(item => item.current)
  const selected = list?.profiles.find(item => item.index === index) ?? active ?? list?.profiles[0]
  const disabled = busy || saving
  const names = new Map<string, number>()
  for (const item of list?.profiles ?? []) names.set(item.name, (names.get(item.name) ?? 0) + 1)

  useEffect(() => {
    let disposed = false
    void bridge.vtsProfiles().then(result => {
      if (disposed) return
      if (result.ok) setList(result)
      else setAck({ tone: 'err', text: result.message })
    }).catch(() => {
      if (!disposed) setAck({ tone: 'err', text: '无法读取本地档案，请刷新重试。' })
    })
    return () => { disposed = true }
  }, [bridge, attempt])

  const reset = () => {
    clear()
    setAck(null)
    setEditing(undefined)
  }

  const edit = async (action: Action) => {
    if (disabled || !list || !selected) return
    clear()
    setAck(null)
    if (editing !== action && (action !== 'backup' || selected.backedUp)) {
      setName(selected.name)
      setEditing(action)
      return
    }
    setSaving(true)
    try {
      const result = await bridge.vtsProfiles({
        action, index: selected.index, revision: list.revision,
        ...(action === 'rename' && { name: name.trim() }),
      })
      if (!result.ok) return setAck({ tone: 'err', text: result.message })
      setList(result)
      setEditing(undefined)
      if (action === 'remove') setIndex(-1)
      setAck({ tone: 'ok', text: done[action] })
    } catch {
      setAck({ tone: 'err', text: '无法保存档案，请刷新后核对。' })
    } finally {
      setSaving(false)
    }
  }

  const read = (auto: boolean, restore = false) => {
    if (disabled || !list || !selected || !inspect) return
    reset()
    inspect(selected.port, { revision: list.revision, index: auto ? null : selected.index, restore })
  }

  return (
    <section aria-label={t('皮套档案', 'Avatar profiles')} className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-white/10 bg-studio-well p-2.5 text-xs leading-5">
      <div className="flex items-center gap-1.5">
        <strong className="mr-auto text-slate-100">{t('皮套档案', 'Avatar profiles')}</strong>
        <StudioButton size="xs" disabled={disabled} onClick={() => {
          reset()
          setList(undefined)
          setIndex(-1)
          setAttempt(n => n + 1)
        }}><RefreshCw className="size-3" />{t('刷新', 'Refresh')}</StudioButton>
        <StudioButton size="xs" disabled={saving} onClick={cancel}>{t('取消', 'Cancel')}</StudioButton>
      </div>
      {selected ? (
        <>
          {!inspect
            ? <p className="m-0 text-amber-200">
                {t('现在可整理档案。识别皮套、选用档案或恢复备份前，请点「取消」返回，连接原皮套并完成「准备换模」。 原皮套无法加载时，可先切回原生舞台，再选用档案。', 'You can organize profiles now. Before identifying an avatar, applying a profile or restoring a backup, click Cancel, connect the original avatar and complete Prepare to switch. If the original avatar cannot load, switch to the native stage first, then choose a profile.')}
              </p>
            : active
              ? <p className="m-0 text-slate-300">{t('先在 VTS 加载皮套，再识别或选择档案。', 'Load an avatar in VTS before identifying it or selecting a profile.')}</p>
              : <p className="m-0 text-amber-200">{t('当前配置缺失或无法读取。请从下方选择档案，连接前请核对端口', 'Current settings are missing or unreadable. Choose a profile below and check the port before connecting. ')} {selected.port}{t('。', '.')}</p>}
          <StudioButton variant="primary" size="sm" disabled={disabled || !inspect} onClick={() => read(true)}>
            <ScanFace className="size-4" />{t('识别当前皮套', 'Identify current avatar')}
          </StudioButton>
          <label className="flex min-w-0 flex-col gap-1 text-slate-300">
            <span>{t('本地档案', 'Local profiles')}</span>
            <StudioSelect className="min-w-0 truncate" value={selected.index} disabled={disabled}
              onChange={event => { reset(); setIndex(Number(event.target.value)) }}>
              {list?.profiles.map(item => (
                <option key={item.index} value={item.index}>
                  {item.name}{names.get(item.name) !== 1 ? ' #' + (item.index + 1) : ''}
                  {item.current ? t(' · 当前配置', ' · Current settings') : ''}
                </option>
              ))}
            </StudioSelect>
          </label>
          <div className="text-slate-400">
            {t('端口', 'Port')} {selected.port} {t('· 缓冲', '· Buffer')} {selected.bufferMs} ms · {selected.bindings} {t('个表情映射 ·', 'expression mappings ·')} {selected.backedUp ? t('已有备份', 'Backup available') : t('无备份', 'No backup')}
          </div>
          {editing ? (
            <div className="flex flex-col gap-2">
              {editing === 'rename' ? (
                <StudioInput aria-label={t('档案名称', 'Profile name')} value={name} maxLength={80} disabled={saving}
                  onChange={event => setName(event.target.value)} />
              ) : <p className="m-0 break-all text-amber-200">{editing === 'backup'
                ? t('覆盖「', 'Overwrite the previous backup for “') + selected.name + t('」上一次的备份？', '”?')
                : t('移除「', 'Remove “') + selected.name + t('」及其备份？VTS 中的模型不受影响。', '” and its backup? Your VTS model stays intact.')}</p>}
              <div className="flex flex-wrap gap-2">
                <StudioButton size="sm" variant={editing === 'remove' ? 'danger' : 'primary'}
                  disabled={disabled || (editing === 'rename' && !name.trim())} onClick={() => void edit(editing)}>
                  {editing === 'rename' ? t('保存名称', 'Save name') : editing === 'backup' ? t('确认覆盖', 'Overwrite') : t('确认移除', 'Remove')}
                </StudioButton>
                <StudioButton size="sm" disabled={disabled} onClick={reset}>{t('返回', 'Back')}</StudioButton>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              <StudioButton size="xs" disabled={disabled || !inspect} onClick={() => read(false)}>{t('选用档案', 'Apply profile')}</StudioButton>
              <StudioButton size="xs" disabled={disabled} onClick={() => void edit('backup')}>{t('备份', 'Back up')}</StudioButton>
              <StudioButton size="xs" disabled={disabled || !inspect || !selected.backedUp} onClick={() => read(false, true)}>{t('恢复备份', 'Restore backup')}</StudioButton>
              <StudioButton size="xs" disabled={disabled} onClick={() => void edit('rename')}>{t('重命名', 'Rename')}</StudioButton>
              {active && !selected.current && <StudioButton size="xs" variant="ghost" disabled={disabled}
                onClick={() => void edit('remove')}>{t('移除', 'Remove')}</StudioButton>}
            </div>
          )}
        </>
      ) : !ack && <span role="status">{t('正在读取档案…', 'Loading profiles…')}</span>}
      {(feedback || ack) && <div role="status"><AckBanner ack={feedback ?? ack} /></div>}
    </section>
  )
}
