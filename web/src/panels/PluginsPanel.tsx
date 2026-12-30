import { getLocale, t } from '../locale'
import { operatorError, operatorLabel } from '../operatorText'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronRight, Monitor, Play, Puzzle, RotateCw, Square } from 'lucide-react'
import {
  isPluginAdminInfo, pluginCapabilities, pluginIdPattern, pluginStates,
  type PluginAction, type PluginCapability, type PluginSnapshot, type PluginStatus,
} from '../../../contracts/plugin'
import { watchOperatorResource, type ReadStatus } from '../state/operatorPolling'
import { StatusPill, StudioButton, StudioCard, StudioSwitch, type TallyTone } from '../ui/primitives'
import type { PanelContext } from './shared'
import { pluginViews, type PluginAdminViewProps } from './pluginViews'
import { VoiceInputView } from './pluginViews/VoiceInputView'
import { VisionInputView } from './pluginViews/VisionInputView'

const capabilityLabels: Record<PluginCapability, string> = {
  'stage.read': '读取舞台', 'chat.publish': '提交弹幕',
  'event.read': '监听直播事件', 'event.filter': '改写或拦截事件',
  'context.provide': '补充本轮上下文', 'tool.provide': '允许模型调用',
  'admin.provide': '管理界面接口',
}
const labels: Record<PluginStatus['state'], [string, TallyTone]> = {
  ready: ['运行中', 'ok'], starting: ['等待握手', 'info'], retrying: ['等待重试', 'warn'],
  stopped: ['已停止', 'muted'], failed: ['重试耗尽', 'err'],
}
const toolBlocks: Record<NonNullable<PluginStatus['toolBlock']>, string> = {
  thinking: '当前思考档不提供工具。请将「深度思考档位」设为「关闭」并保存。',
  profile: '当前模型配置不提供工具。',
  'no-key': '尚未配置模型密钥，无法主动查询。',
}
const notices: Record<ReadStatus, string> = {
  loading: '正在读取插件状态…', offline: '内核已断开，重连后自动刷新。', denied: '操作员会话已失效，请重新连接。',
  failed: '暂时无法读取插件状态，正在重试。', invalid: '插件状态格式异常，请确认内核版本。',
}
const keepPostError = (code?: number) => code === 500 || code === 0
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

export function isPluginSnapshot(data: unknown): data is PluginSnapshot {
  if (!record(data) || !(data.config === null || typeof data.config === 'string') ||
      !(data.busy === null || typeof data.busy === 'string') || !Array.isArray(data.errors) ||
      !data.errors.every(e => typeof e === 'string') || !Array.isArray(data.plugins)) return false
  const ids = new Set<string>()
  for (const p of data.plugins) {
    if (!record(p) || typeof p.id !== 'string' || !pluginIdPattern.test(p.id) || ids.has(p.id) ||
        typeof p.enabled !== 'boolean' || !pluginStates.some(s => s === p.state) ||
        !Array.isArray(p.granted) || !p.granted.every(g => pluginCapabilities.includes(g)) ||
        (p.builtin !== undefined && (p.builtin !== true || !['meme-wiki', 'voice-input', 'vision-input'].includes(p.id))) ||
        (p.toolBlock !== undefined && (!p.builtin || p.id !== 'meme-wiki' || typeof p.toolBlock !== 'string' || !Object.hasOwn(toolBlocks, p.toolBlock))) ||
        (p.admin !== undefined && (!p.granted.includes('admin.provide') || !isPluginAdminInfo(p.admin))) ||
        !(p.tools === undefined || Array.isArray(p.tools) && p.tools.every(name => typeof name === 'string')) ||
        !(p.context === undefined || record(p.context) && count(p.context.hits) &&
          count(p.context.misses) && count(p.context.timeouts)) ||
        !(p.pid === null || count(p.pid)) || !count(p.restarts) || !Array.isArray(p.events) ||
        !p.events.every(e => record(e) && count(e.at) && typeof e.message === 'string')) return false
    ids.add(p.id)
  }
  return data.busy === null || ids.has(data.busy)
}

type Control = (id: string, action: PluginAction) => void

function WikiSwitches({ plugin, locked, control }: { plugin: PluginStatus; locked: boolean; control: Control }) {
  const { id, granted, toolBlock, context } = plugin
  const passive = granted.includes('context.provide')
  const tools = granted.includes('tool.provide')
  return <div className="plugin-features">
    <StudioSwitch label={t('被动匹配', 'Automatic lookup')} checked={passive} disabled={locked}
      hint={t('只查本轮选中的弹幕或醒目留言，不增加模型请求。', 'Match only the selected chat or Super Chat message, with no extra model requests.')}
      onChange={checked => control(id, checked ? 'enableContext' : 'disableContext')} />
    {context && plugin.enabled && <p className="plugin-help">
      {t('命中', 'Hits')} {context.hits} {t('· 未命中', '· Misses')} {context.misses} {t('· 超时', '· Timeouts')} {context.timeouts}
    </p>}
    <StudioSwitch label={t('模型主动查询', 'Model tool lookup')} checked={tools} disabled={locked}
      hint={t('授权查询梗义和例句。首句可能变慢，调用时多一次模型请求。', 'Allow lookups of definitions and examples. Each call adds one model request and may delay the first sentence.')}
      onChange={checked => control(id, checked ? 'enableTools' : 'disableTools')} />
    {toolBlock && <p className="plugin-help" role="status">{operatorLabel(toolBlocks[toolBlock])}</p>}
    {!passive && !tools && <p className="plugin-help">{t('仅管理词库，不参与回复。', 'Dictionary management only. Entries stay out of replies.')}</p>}
  </div>
}

function PluginInfo({ plugin }: { plugin: PluginStatus }) {
  return <>
    <div className="plugin-grants">
      {plugin.granted.map(g => <span key={g}>{operatorLabel(capabilityLabels[g])} · {g}</span>)}
      {!plugin.granted.length && t('未授予接口权限', 'No permissions granted')}
    </div>
    {!!plugin.tools?.length && <p className="plugin-help">{t('授权工具 ·', 'Granted tools ·')} {plugin.tools.join(' / ')}</p>}
    {plugin.admin && <p className="plugin-help">{t('管理操作 ·', 'Admin actions ·')} {plugin.admin.actions.join(' / ')}</p>}
    {plugin.context && <p className="plugin-help">
      {t('本次内核启动后 · 命中', 'Since startup · Hits')} {plugin.context.hits} {t('· 未命中', '· Misses')} {plugin.context.misses} {t('· 超时', '· Timeouts')} {plugin.context.timeouts}
    </p>}
  </>
}

function PluginLog({ plugin, expanded }: { plugin: PluginStatus; expanded?: boolean }) {
  const { pid, restarts, events } = plugin
  return <details className="plugin-log" open={expanded}>
    <summary>{t('运行记录', 'Activity log')} <span>{pid !== null && `PID ${pid} · `}{t('连续重试', 'Consecutive retries')} {restarts} {t('次', '')}</span></summary>
    {events.length === 0 && <p>{t('本次内核启动后暂无记录。', 'No activity since startup.')}</p>}
    {events.map((event, i) => <div key={i}>
      <time>{new Date(event.at).toLocaleTimeString(getLocale(), { hour12: false })}</time>
      <span>{operatorError(event.message)}</span>
    </div>)}
  </details>
}

export function PluginCard({ plugin, locked, busy, control, select, detail, banner }: {
  plugin: PluginStatus; locked: boolean; busy: boolean; control: Control
  select: (id: string | null) => void; detail?: boolean; banner?: ReactNode
}) {
  const { id, enabled, state, granted, events } = plugin
  const voice = plugin.builtin && id === 'voice-input'
  const vision = plugin.builtin && id === 'vision-input'
  const name = voice ? t('语音识别', 'Speech recognition') : vision ? t('本地识图', 'Local vision') : t('梗百科', 'Meme dictionary')
  const [label, tone] = labels[state]
  const running = state === 'starting' || state === 'ready' || state === 'retrying'
  return (
    <StudioCard title={plugin.builtin ? name + ' · ' + id : id} className="plugin-card" badge={
      <StatusPill label={busy ? t('处理中', 'Working') : enabled ? operatorLabel(label) : t('已停用', 'Disabled')} tone={busy ? 'info' : enabled ? tone : 'muted'} />
    }>
      {detail ? <StudioButton autoFocus size="xs" variant="ghost" className="self-start" onClick={() => select(null)}>
        {t('← 返回插件列表', '← Back to plugins')}
      </StudioButton> : !plugin.builtin && <PluginInfo plugin={plugin} />}
      {banner}
      {(state === 'failed' || state === 'retrying') && <p className="studio-error">{operatorError(events[0]?.message ?? '')}</p>}
      <div className="plugin-actions">
        <StudioSwitch label={vision ? t('启用窗口采集组件', 'Enable window capture') : plugin.builtin ? t('启用', 'Enable ') + name : t('启用', 'Enable')} checked={enabled} disabled={locked}
          onChange={value => control(id, value ? 'enable' : 'disable')} />
        {enabled && <div className="flex gap-1">
          {running && <StudioButton size="xs" variant="ghost" disabled={locked} onClick={() => control(id, 'stop')}>
            <Square size={14} />{t('停止', 'Stop')}
          </StudioButton>}
          <StudioButton size="xs" variant={running ? 'default' : 'primary'} disabled={locked}
            onClick={() => control(id, running ? 'restart' : 'start')}>
            {running ? <><RotateCw size={14} />{t('重启', 'Restart')}</> : <><Play size={14} />{t('启动', 'Start')}</>}
          </StudioButton>
        </div>}
      </div>
      {voice ? <p className="plugin-help">{t('本地识别，支持按键对话和仅监听。启用插件不会自动打开麦克风。', 'On-device recognition supports push to talk and listen only. Enabling the plugin leaves the mic off.')}</p>
        : vision ? <p className="plugin-help">{t('Qwen3.5-0.8B · GPU 自动避让。启用组件不会自动采集。云端看图在「路由 → Astra」单独开启。停止此组件也会停止云端采集。', 'Qwen3.5-0.8B · Yields the GPU automatically. Enabling this component leaves capture off. Start cloud vision under Routing → Astra. Stopping this component also stops cloud capture.')}</p>
        : plugin.builtin && <WikiSwitches plugin={plugin} locked={locked} control={control} />}
      {!detail && <>
        <StudioButton size="sm" onClick={() => select(id)}>
          {voice ? t('麦克风与对话', 'Mic and chat') : vision ? t('窗口与识图', 'Window and vision') : granted.includes('admin.provide') ? t('管理明细', 'Manage') : t('查看详情', 'Details')}<ChevronRight size={15} />
        </StudioButton>
        <PluginLog plugin={plugin} />
      </>}
    </StudioCard>
  )
}

function usePluginControls(ctx: PanelContext, active: boolean) {
  const [data, setData] = useState<PluginSnapshot | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [notice, setNotice] = useState<ReadStatus | null>('loading')
  const [postError, setPostError] = useState<number>()
  const [pending, setPending] = useState<string | null>(null)
  const resource = useRef<ReturnType<typeof watchOperatorResource> | null>(null)
  const activeRef = useRef(active)
  activeRef.current = active

  useEffect(() => {
    setData(null)
    setSelectedId(null)
    setPostError(undefined)
    const watcher = watchOperatorResource(ctx, '/plugins', isPluginSnapshot, (next, error) => {
      setPending(null)
      setPostError(previous => {
        if (error !== undefined || next === 'offline' || next === 'denied') return error
        return keepPostError(previous) ? previous : undefined
      })
      if (typeof next === 'string') {
        if (next === 'offline' || next === 'denied') {
          setData(null)
          setSelectedId(null)
        }
        // Dismissing a POST error before the refresh should not report a failed GET.
        setNotice(error === undefined ? next : 'loading')
      } else {
        setData(next)
        setSelectedId(id => next.plugins.some(p => p.id === id) ? id : null)
        setNotice(null)
      }
    }, activeRef.current)
    resource.current = watcher
    return () => {
      resource.current = null
      watcher.dispose()
    }
  }, [ctx])

  useEffect(() => {
    resource.current?.setActive(active)
  }, [ctx, active])

  useEffect(() => {
    if (!active || !keepPostError(postError)) return
    // The desktop window can remain "visible" while minimized. Give the operator
    // a full reading interval when the window regains focus.
    let timer: number | undefined
    function updateTimer() {
      window.clearTimeout(timer)
      if (!document.hidden && document.hasFocus()) {
        timer = window.setTimeout(() => setPostError(undefined), 10_000)
      }
    }
    updateTimer()
    window.addEventListener('focus', updateTimer)
    window.addEventListener('blur', updateTimer)
    document.addEventListener('visibilitychange', updateTimer)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('focus', updateTimer)
      window.removeEventListener('blur', updateTimer)
      document.removeEventListener('visibilitychange', updateTimer)
    }
  }, [active, postError])

  const control: Control = (id, action) => {
    if (!resource.current?.post({ id, action })) return
    setPostError(undefined)
    setPending(id)
  }

  const busy = pending ?? data?.busy
  const locked = !!busy || notice !== null || !active
  const selected = data?.plugins.find(p => p.id === selectedId)
  const banner = postError !== undefined ? <p role="alert" className="studio-error">
    <span>{postError === 409 ? t('插件状态已变化或有操作正在进行，正在刷新。', 'Plugin state changed or an action is pending. Refreshing…') :
      postError === 500 ? t('操作失败，请检查插件运行记录、运行目录写入权限和内核日志。', 'Action failed. Check the plugin log, runtime directory permissions and core logs.') :
        postError === 0 ? t('操作结果未知，请核对刷新后的状态。', 'Result unknown. Check the refreshed status.') : t('操作失败，请确认连接和插件状态。', 'Action failed. Check the connection and plugin status.')}</span>
    {keepPostError(postError) && <StudioButton variant="ghost" size="xs" className="ml-auto"
      aria-label={t('关闭操作提示', 'Dismiss notice')} onClick={() => setPostError(undefined)}>{t('关闭', 'Close')}</StudioButton>}
  </p> : notice && <p role="status">{operatorLabel(notices[notice])}</p>

  return { data, selected, setSelectedId, locked, busy, control, banner, notice }
}

function usePluginAdmin(ctx: PanelContext, selected?: PluginStatus) {
  const selectedId = selected?.id
  return useCallback<PluginAdminViewProps['callAdmin']>(async (action, payload, signal) => {
    const timeout = AbortSignal.timeout(5000)
    try {
      const response = await fetch('/plugins/admin', {
        method: 'POST', headers: { ...ctx.client.authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: selectedId, action, payload }), cache: 'no-store', redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      if (!response.ok) {
        const errors: Record<number, string> = {
          400: '请求格式有误。', 403: '未授权该操作或会话已失效。', 404: '找不到插件。',
          409: '插件尚未就绪。', 413: '提交内容过长。', 429: '管理请求过多，请稍后重试。',
          503: '内核正在关闭。',
          504: '未收到插件的有效回复，操作结果未知，请先核对。',
        }
        return { ok: false, error: errors[response.status] ?? '操作失败，请检查插件状态。' }
      }
      const reply: unknown = await response.json()
      if (record(reply) && reply.ok === true) return { ok: true, data: reply.data }
      if (record(reply) && reply.ok === false && typeof reply.error === 'string')
        return { ok: false, error: reply.error || '插件操作失败。', ...(typeof reply.code === 'string' ? { code: reply.code } : {}) }
      return { ok: false, error: '插件返回格式异常。' }
    } catch {
      return { ok: false, error: timeout.aborted ? '请求超时，请先核对操作结果。' : '请求中断，请检查连接并核对操作结果。' }
    }
  }, [ctx.client, selectedId, selected?.pid])
}

export function AstraVisionPanel({ ctx }: { ctx: PanelContext }) {
  const { data, locked, control, banner, notice } = usePluginControls(ctx, true)
  const capture = data?.plugins.find(p => p.builtin && p.id === 'vision-input')
  const callAdmin = usePluginAdmin(ctx, capture)
  if (!notice && capture?.state === 'ready')
    return <VisionInputView key={capture.pid} cloud locked={locked} callAdmin={callAdmin} />

  const canStart = capture && (!capture.enabled || capture.state === 'stopped' || capture.state === 'failed')
  return <StudioCard title={t('Astra · 云端看图', 'Astra · Cloud vision')} icon={<Monitor />}>
    {banner}
    {!notice && (!capture ? <p className="plugin-help">{t('当前内核没有加载内置窗口采集组件。', 'The built-in window capture component is unavailable in this session.')}</p>
      : canStart ? <>
        <p className="plugin-help">{t('与本地识图共用窗口采集组件，无需加载本地模型。', 'Shares window capture with local vision. No local model needed. ')}
          {!capture.enabled && t('启用状态会保存。', 'Enabling it is saved. ')}{t('选择窗口并开启看图后才会采集。', 'Capture starts only after you select a window and turn vision on.')}</p>
        {capture.state === 'failed' && <p role="alert" className="studio-error">{operatorError(capture.events[0]?.message ?? '')}</p>}
        <StudioButton disabled={locked} onClick={() => control(capture.id, capture.enabled ? 'start' : 'enable')}>
          {capture.enabled ? t('启动窗口采集组件', 'Start window capture') : t('启用窗口采集组件', 'Enable window capture')}
        </StudioButton>
      </> : <p role="status">{t('正在启动窗口采集组件…', 'Starting window capture…')}</p>)}
  </StudioCard>
}

export function PluginsPanel({ ctx, active }: { ctx: PanelContext; active: boolean }) {
  const { data, selected, setSelectedId, locked, busy, control, banner, notice } = usePluginControls(ctx, active)
  const callAdmin = usePluginAdmin(ctx, selected)
  const voice = data?.plugins.find(p => p.builtin && p.id === 'voice-input')
  const voiceAdmin = usePluginAdmin(ctx, voice)
  const showVoice = active && notice === null && selected?.id === 'voice-input'
  // Keep one owner for the microphone lease across tab, list and detail changes.
  // Only a different plugin process should replace it.
  const microphone = voice?.state === 'ready' &&
    <VoiceInputView key={'voice:' + voice.pid} plugin={voice} visible={showVoice} locked={locked} callAdmin={voiceAdmin} />

  if (selected) {
    const View = selected.admin?.ui ? pluginViews.get(selected.admin.ui) : undefined
    return <div className="col-span-full flex min-w-0 shrink-0 flex-col gap-3">
      <PluginCard plugin={selected} control={control} locked={locked} busy={busy === selected.id}
        select={setSelectedId} detail banner={banner} />
      {microphone}
      {showVoice && voice && voice.state !== 'ready' &&
        <p className="plugin-help">{t('启用语音识别并等待插件就绪后，可选择输入设备。需安装本地 Vosk 中文模型。', 'Enable and start speech recognition. Once ready, choose an input device. Install the Vosk Chinese model locally.')}</p>}
      {selected.builtin && selected.id === 'vision-input' && active && notice === null &&
        (selected.state === 'ready'
          ? <VisionInputView key={selected.pid} locked={locked} callAdmin={callAdmin} />
          : <p className="plugin-help">{t('请先启用并启动窗口采集组件，等待就绪后再选择游戏窗口。', 'Enable and start window capture. Once ready, choose the game window.')}</p>)}
      {View && <View key={selected.id} plugin={selected} locked={locked} callAdmin={callAdmin} />}
      <StudioCard title={t('接口与运行记录', 'Permissions and activity')} className="plugin-card">
        <PluginInfo plugin={selected} />
        <PluginLog plugin={selected} expanded={!View} />
      </StudioCard>
    </div>
  }
  return <div className="contents">
    {microphone}
    <StudioCard title={t('本地插件', 'Local plugins')} icon={<Puzzle />} badge={data?.config &&
      <StatusPill tone="info" label={`${data.plugins.filter(p => p.state === 'ready').length} / ${data.plugins.length} ${t('运行中', 'running')}`} />}>
      {banner}
      {data && (data.config ? <>
        <p className="plugin-help">{t('清单 ·', 'Manifest ·')} <span title={data.config}>{data.config === '内置插件' ? t('内置插件', 'Built-in plugins') : data.config}</span></p>
        <p>{t('启用开关会保存。停止仅对本次运行生效。', 'Enable settings are saved. Stop only affects this session.')}</p>
        {voice && <p className="plugin-help">{t('语音识别需在「麦克风与对话」中单独开启采集。', 'Start microphone capture separately under Mic and chat.')}</p>}
        {data.plugins.some(p => p.builtin && p.id === 'meme-wiki') &&
          <p className="plugin-help">{t('变更功能会重启运行中的梗百科。', 'Changing features restarts a running meme dictionary.')}</p>}
        <details className="plugin-log">
          <summary>{t('使用自定义清单', 'Use a custom manifest')}</summary>
          <p>{t('未指定清单时，内置插件默认停用。新内核启动时加', 'Without a custom manifest, built-in plugins are off by default. Start the core with')} <code>{t('--plugins-config 清单路径', '--plugins-config PATH')}</code>{t('，仅加载该清单。要同时保留内置插件，再加', ' to load only that manifest. To keep the built-in plugins too, add')} <code>--with-builtin-plugins</code>{t('。插件以本机用户权限运行，请只加载可信代码。', '. Plugins run with your local user permissions. Load only trusted code.')}</p>
        </details>
        {!data.plugins.length && !data.errors.length && <p>{t('清单中还没有插件。', 'This manifest has no plugins.')}</p>}
        {data.errors.map((error, i) => <p className="studio-error" key={i}>{operatorError(error)}</p>)}
        {!!data.errors.length && <p>{t('修正配置后请重启内核。', 'Fix the configuration and restart the core.')}</p>}
      </> : <>
        <p>{t('当前内核未加载插件。回放模式默认不启动内置插件。', 'No plugins loaded. Replay mode skips built-in plugins by default.')}</p>
      </>)}
    </StudioCard>
    {data?.plugins.map(plugin => <PluginCard key={plugin.id} plugin={plugin} control={control}
      locked={locked} busy={busy === plugin.id} select={setSelectedId} />)}
  </div>
}
