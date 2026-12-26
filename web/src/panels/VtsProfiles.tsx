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
    <section aria-label="皮套档案" className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-white/10 bg-studio-well p-2.5 text-xs leading-5">
      <div className="flex items-center gap-1.5">
        <strong className="mr-auto text-slate-100">皮套档案</strong>
        <StudioButton size="xs" disabled={disabled} onClick={() => {
          reset()
          setList(undefined)
          setIndex(-1)
          setAttempt(n => n + 1)
        }}><RefreshCw className="size-3" />刷新</StudioButton>
        <StudioButton size="xs" disabled={saving} onClick={cancel}>取消</StudioButton>
      </div>
      {selected ? (
        <>
          {!inspect
            ? <p className="m-0 text-amber-200">
                现在可整理档案。识别皮套、选用档案或恢复备份前，请点「取消」返回，连接原皮套并完成「准备换模」。
                原皮套无法加载时，可先切回原生舞台，再选用档案。
              </p>
            : active
              ? <p className="m-0 text-slate-300">先在 VTS 加载皮套，再识别或选择档案。</p>
              : <p className="m-0 text-amber-200">当前配置缺失或无法读取。请从下方选择档案，连接前请核对端口 {selected.port}。</p>}
          <StudioButton variant="primary" size="sm" disabled={disabled || !inspect} onClick={() => read(true)}>
            <ScanFace className="size-4" />识别当前皮套
          </StudioButton>
          <label className="flex min-w-0 flex-col gap-1 text-slate-300">
            <span>本地档案</span>
            <StudioSelect className="min-w-0 truncate" value={selected.index} disabled={disabled}
              onChange={event => { reset(); setIndex(Number(event.target.value)) }}>
              {list?.profiles.map(item => (
                <option key={item.index} value={item.index}>
                  {item.name}{names.get(item.name) !== 1 ? ' #' + (item.index + 1) : ''}
                  {item.current ? ' · 当前配置' : ''}
                </option>
              ))}
            </StudioSelect>
          </label>
          <div className="text-slate-400">
            端口 {selected.port} · 缓冲 {selected.bufferMs} ms · {selected.bindings} 个表情映射 · {selected.backedUp ? '已有备份' : '无备份'}
          </div>
          {editing ? (
            <div className="flex flex-col gap-2">
              {editing === 'rename' ? (
                <StudioInput aria-label="档案名称" value={name} maxLength={80} disabled={saving}
                  onChange={event => setName(event.target.value)} />
              ) : <p className="m-0 break-all text-amber-200">{editing === 'backup'
                ? '覆盖「' + selected.name + '」上一次的备份？'
                : '移除「' + selected.name + '」及其备份？VTS 中的模型不受影响。'}</p>}
              <div className="flex flex-wrap gap-2">
                <StudioButton size="sm" variant={editing === 'remove' ? 'danger' : 'primary'}
                  disabled={disabled || (editing === 'rename' && !name.trim())} onClick={() => void edit(editing)}>
                  {editing === 'rename' ? '保存名称' : editing === 'backup' ? '确认覆盖' : '确认移除'}
                </StudioButton>
                <StudioButton size="sm" disabled={disabled} onClick={reset}>返回</StudioButton>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              <StudioButton size="xs" disabled={disabled || !inspect} onClick={() => read(false)}>选用档案</StudioButton>
              <StudioButton size="xs" disabled={disabled} onClick={() => void edit('backup')}>备份</StudioButton>
              <StudioButton size="xs" disabled={disabled || !inspect || !selected.backedUp} onClick={() => read(false, true)}>恢复备份</StudioButton>
              <StudioButton size="xs" disabled={disabled} onClick={() => void edit('rename')}>重命名</StudioButton>
              {active && !selected.current && <StudioButton size="xs" variant="ghost" disabled={disabled}
                onClick={() => void edit('remove')}>移除</StudioButton>}
            </div>
          )}
        </>
      ) : !ack && <span role="status">正在读取档案…</span>}
      {(feedback || ack) && <div role="status"><AckBanner ack={feedback ?? ack} /></div>}
    </section>
  )
}
