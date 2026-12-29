import { t } from '../locale'
import { operatorError, operatorLabel } from '../operatorText'
import { useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  AudioLines,
  ExternalLink,
  LogIn,
  MessageSquareHeart,
  Monitor,
  Play,
  Radio,
  RotateCw,
  Save,
  SlidersHorizontal,
  Square,
  Volume2,
} from 'lucide-react'
import { astraModelPattern, type AstraStatus } from '../../../contracts/index'
import { SOURCE_NAMES, type RoutingSnapshot, type RoutingStore } from '../state/panelStores'
import {
  AckBanner,
  StatusPill,
  StudioButton,
  StudioCard,
  StudioInput,
  StudioSelect,
  StudioSlider,
  StudioSwitch,
  type TallyTone,
} from '../ui/primitives'

function routingLabels({ activeSource, routingInfo }: RoutingSnapshot) {
  if (!routingInfo) return {
    sourceStatus: t('正在等待内核推送输入源状态…', 'Waiting for the chat source…'),
    hostStatus: t('BliveChat 服务：等待内核推送状态…', 'Waiting for BliveChat status…'),
    engineInfo: t('正在等待内核推送配置…', 'Waiting for settings…'),
  }
  const { blivechatHost: host, models, ttsLabel } = routingInfo
  const replay = activeSource === 'replay'
  const sourceStatus = replay
    ? t('当前：离线回放（回放模式下不可热切换实时弹幕源）', 'Offline replay · Live source switching is unavailable.')
    : t('当前：', 'Current · ') + operatorLabel(SOURCE_NAMES[activeSource]) +
      (routingInfo.blivechatAvailable ? '' : t(' · 未在配置中设置 blivechatConfig，身份码热切不可用', ' · Set blivechatConfig to switch to auth codes.'))
  const tts = ttsLabel ?? t('本地 TTS', 'Local TTS')
  const engineInfo = t(`LLM：${models.join('、')}（只读） · TTS：${tts}`, `LLM · ${models.join(', ')} (read-only) · TTS · ${tts}`)
  const error = host?.error ? t(`（${host.error}）`, ` (${operatorError(host.error)})`) : ''
  let hostStatus: string
  if (replay) {
    hostStatus = t('BliveChat 服务：回放模式下不可启停', 'BliveChat controls are unavailable during replay.')
  } else if (!host) {
    hostStatus = t('BliveChat 服务不可用', 'BliveChat unavailable')
  } else if (!host.available && host.state === 'stopped') {
    hostStatus = t('未找到本地 blivechat.exe，可手动检测已启动的外部实例', 'blivechat.exe missing. You can still detect an external instance.') + error
  } else if (host.state === 'starting') {
    hostStatus = t('BliveChat 服务：启动中…', 'Starting BliveChat…')
  } else if (host.state === 'stopping') {
    hostStatus = t('BliveChat 服务：停止中…', 'Stopping BliveChat…')
  } else if (host.state === 'error') {
    hostStatus = t('BliveChat 服务：无法确认受管进程已退出，请重试停止', 'BliveChat exit unconfirmed. Try stopping again.') + error
  } else if (host.state === 'running') {
    const pid = host.pid ? ` · PID ${host.pid}` : ''
    hostStatus = t(`BliveChat 服务：运行中（受管，内核退出时自动关闭${pid}）`, `Managed BliveChat · Stops with the core${pid}`)
  } else if (host.state === 'external') {
    hostStatus = t(`BliveChat 服务：检测到外部手动启动的实例（${host.url ?? ''}，退出不会强关）`, `External BliveChat · ${host.url ?? ''} · Stays open on exit`)
  } else {
    hostStatus = t('BliveChat 服务：未运行', 'BliveChat offline') + error
  }
  return { sourceStatus, hostStatus, engineInfo }
}

function hostBadge(state: ReturnType<RoutingStore['getSnapshot']>['hostState']): {
  label: string
  tone: TallyTone
} {
  switch (state) {
    case 'running':
      return { label: t('运行中', 'Running'), tone: 'ok' }
    case 'external':
      return { label: t('外部实例', 'External'), tone: 'info' }
    case 'starting':
      return { label: t('启动中', 'Starting'), tone: 'warn' }
    case 'stopping':
      return { label: t('停止中', 'Stopping'), tone: 'warn' }
    case 'error':
      return { label: t('异常', 'Issues'), tone: 'err' }
    default:
      return { label: t('未运行', 'Offline'), tone: 'muted' }
  }
}

const exampleModel = 'gpt-6.3-astra'
const loginLabels = {
  missing: '首次使用请先独立登录，浏览器将打开授权页。',
  waiting: '请在本机浏览器完成授权，最多等待 4 分钟。',
  stored: '已检测到独立登录凭据',
  success: '独立登录成功',
  failed: '登录未完成。请检查 codex.exe 和浏览器后重试。',
}
const astraBadges: Record<AstraStatus['state'], { label: string; tone: TallyTone }> = {
  off: { label: '已关闭', tone: 'muted' },
  warming: { label: '正在预热', tone: 'info' },
  ready: { label: '已就绪', tone: 'ok' },
  fallback: { label: '备用模型接管', tone: 'warn' },
  quota: { label: '额度冷却', tone: 'warn' },
}

function AstraCard({ status, state, store }: { status: AstraStatus; state: RoutingSnapshot; store: RoutingStore }) {
  const [enabled, setEnabled] = useState(status.enabled)
  const [model, setModel] = useState(status.model)
  const id = model.trim()
  const dirty = enabled !== status.enabled || id !== status.model
  const modelError = !id ? (enabled ? t('启用前请填写模型 ID。', 'Enter a model ID to enable Astra.') : '')
    : /\s/.test(id) ? t('模型 ID 不能包含空格，请用短横线连接。', 'Use hyphens instead of spaces in the model ID.')
    : !astraModelPattern.test(id) ? t('请以字母或数字开头，只能使用字母、数字、点、短横线和下划线。', 'Start with a letter or number. Use only letters, numbers, dots, hyphens and underscores.') : ''
  const pending = state.astraAck?.tone === 'pending'
  const restart = (status.enabled ? status.model : '') !== status.runningModel
  const waiting = status.login === 'waiting'
  const blocked = pending ? t('正在提交，请稍候。', 'Submitting. Please wait.') : waiting ? t('请先完成浏览器授权。', 'Finish browser authorization.') : ''
  const saveReason = blocked || modelError || (!dirty && !status.issue ? t('设置没有改动。', 'No changes.') : '')
  const reloadReason = blocked || (dirty ? t('请先保存或还原改动。', 'Save or undo your changes first.')
    : restart ? t('设置待生效，请重启内核。', 'Restart the core to apply settings.')
    : status.state === 'off' ? t('需先启用 Astra 并重启内核。', 'Enable Astra and restart the core first.')
    : status.state === 'warming' ? t('请等待预热完成。', 'Wait for warmup to finish.')
    : status.state === 'quota' ? t('请等待额度恢复。', 'Wait for the quota to reset.')
    : state.astraBusy ? t('请等待当前轮结束。', 'Wait for the current turn to finish.') : '')
  const loginReason = blocked || (state.astraBusy ? t('请等待当前轮结束。', 'Wait for the current turn to finish.') : '')
  return (
    <StudioCard title={t('Astra · 实验性回复模型', 'Astra · Experimental replies')} icon={<Radio className="w-3.5 h-3.5" />}
      badge={<StatusPill {...astraBadges[status.state]} label={operatorLabel(astraBadges[status.state].label)} />}
      hint={t('启用后会将人设、选中弹幕及上下文发给 OpenAI。云端看图需另行选窗开启。', 'Enabling sends the persona, selected chat and context to OpenAI. Cloud vision requires a separate window selection and opt-in.')}>
      <div className="flex flex-col gap-2.5">
        <StudioSwitch label={t('下次启动启用 Astra', 'Enable Astra on next start')} checked={enabled} disabled={pending} onChange={setEnabled}
          hint={t('开关和模型保存后需重启内核。', 'Restart the core after saving the switch or model.')} />
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-studio-well p-2.5">
          <p role="status" className="plugin-help flex-1 min-w-36">{operatorLabel(loginLabels[status.login])}
            {loginReason && !waiting && (status.state === 'off' || status.state === 'fallback') && ' ' + loginReason}
          </p>
          {(status.state === 'off' || status.state === 'fallback') && (
            <StudioButton size="sm" disabled={!!loginReason} title={loginReason || t('在本机浏览器授权，不切换现用 Codex 账号', 'Authorize in a browser while keeping your current Codex account')}
              onClick={() => store.controlAstra({ action: 'login' })}>
              <LogIn size={14} />{waiting ? t('等待授权', 'Awaiting authorization') : status.login === 'stored' || status.login === 'success' ? t('重新登录', 'Sign in again') : t('独立登录', 'Separate sign-in')}
            </StudioButton>
          )}
        </div>
        <label className="flex flex-col gap-1.5">
          <span className="text-[11.5px] text-slate-300">{t('模型 ID · 固定 low 档', 'Model ID · Fixed at low')}</span>
          <StudioInput maxLength={128} value={model} disabled={pending} placeholder={t('例如 ', 'e.g. ') + exampleModel}
            spellCheck={false} autoCapitalize="none" aria-invalid={!!modelError} aria-describedby="astra-example astra-save-hint"
            onChange={e => setModel(e.currentTarget.value)} />
        </label>
        <div id="astra-example" className="flex flex-wrap items-center gap-2 text-xs">
          <span className="plugin-help">{t('示例', 'Example')} <code className="select-text">{exampleModel}</code></span>
          {!pending && id !== exampleModel && <StudioButton variant="ghost" size="xs" onClick={() => setModel(exampleModel)}>
            {t('填入示例', 'Use example')}
          </StudioButton>}
        </div>
        {status.issue && <p className="studio-error">{operatorError(status.issue)}</p>}
        {restart && !status.issue && <p role="status" className="text-xs text-amber-300">
          {status.runningModel ? t('当前仍在使用 ', 'Still using ') + status.runningModel + t('。', '.') : t('当前仍使用原回复模型。', 'Still using the previous reply model.')}
          {t('请退出并重启内核，刷新页面不会生效。', ' Quit and restart the core. Refreshing this page alone has no effect.')}
        </p>}
        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1.5" title={saveReason || undefined}>
            <StudioButton variant="primary" disabled={!!saveReason} aria-describedby="astra-save-hint"
              onClick={() => store.controlAstra({ action: 'save', enabled, model: id })}>
              <Save size={14} />{t('保存设置', 'Save settings')}
            </StudioButton>
            <span id="astra-save-hint" className={modelError ? 'studio-error' : 'plugin-help text-xs'} aria-live="polite">
              {saveReason || t('保存后重启内核生效。', 'Restart the core after saving.')}
            </span>
          </div>
          <div className="flex flex-col gap-1.5" title={reloadReason || undefined}>
            <StudioButton disabled={!!reloadReason} aria-describedby="astra-reload-hint"
              onClick={() => store.controlAstra({ action: 'reload' })}>
              <RotateCw size={14} />{t('重载 Astra', 'Reload Astra')}
            </StudioButton>
            <span id="astra-reload-hint" className="plugin-help text-xs" aria-live="polite">
              {reloadReason || t('重建会话，预热消耗两次请求。', 'Rebuild the session. Warmup uses two requests.')}
            </span>
          </div>
        </div>
        {status.state === 'fallback' && <p className="plugin-help">{t('请检查独立登录、模型权限和内核日志。', 'Check separate sign-in, model access and core logs.')}</p>}
        <AckBanner ack={state.astraAck ?? null} />
      </div>
    </StudioCard>
  )
}

export function RoutingPanel({ store, children }: { store: RoutingStore; children?: ReactNode }) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const badge = hostBadge(state.hostState)
  const { sourceStatus, hostStatus, engineInfo } = routingLabels(state)

  return (
    <>
      <StudioCard
        title={t('弹幕输入源', 'Chat source')}
        icon={<Radio className="w-3.5 h-3.5" />}
        hint={t('可在 Web 直连与 BliveChat 身份码之间热切换，切换结果持久保存到当前实例配置。', 'Switch between direct web and BliveChat auth codes live. The selected source is saved for this instance.')}
      >
        <div className="flex flex-col gap-2.5">
          <div className="text-[11.5px] text-slate-300 bg-studio-well border border-white/[0.06] rounded-lg px-2.5 py-2">
            {sourceStatus}
          </div>

          <div className="grid grid-cols-2 gap-2">
            <StudioButton
              variant={state.activeSource === 'web' ? 'primary' : 'default'}
              disabled={state.webDisabled}
              onClick={() => store.switchSource('web')}
            >
              {t('Web 直连', 'Direct web')}
            </StudioButton>
            <StudioButton
              variant={state.activeSource === 'blivechat' ? 'primary' : 'default'}
              disabled={state.bliveDisabled}
              onClick={() => store.switchSource('blivechat')}
            >
              {t('BliveChat 身份码', 'BliveChat code')}
            </StudioButton>
          </div>
          <AckBanner ack={state.sourceAck} />

          <div className="pt-2.5 border-t border-white/[0.06] flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11.5px] font-medium text-slate-300">{t('BliveChat 本地托管', 'Local BliveChat')}</span>
              <StatusPill label={badge.label} tone={badge.tone} pulse={state.hostState === 'running'} />
            </div>
            <p className="m-0 text-[11px] leading-relaxed text-slate-400">{hostStatus}</p>
            <div className="flex flex-wrap items-center gap-2">
              <StudioButton
                variant={state.hostState === 'stopped' && !state.startBliveDisabled ? 'primary' : 'default'}
                size="sm"
                disabled={state.startBliveDisabled}
                onClick={() => store.controlHost('start')}
              >
                <Play className="w-3 h-3 fill-current" />
                <span>{t('检测或启动 BliveChat', 'Detect or start BliveChat')}</span>
              </StudioButton>
              <StudioButton
                variant="danger"
                size="sm"
                disabled={state.stopBliveDisabled}
                onClick={() => store.controlHost('stop')}
              >
                <Square className="w-3 h-3 fill-current" />
                <span>{t('停止 BliveChat', 'Stop BliveChat')}</span>
              </StudioButton>
              <StudioButton size="sm" disabled={state.openBliveDisabled} onClick={store.openBlivePage}>
                <ExternalLink className="w-3 h-3" />
                <span>{t('打开页面', 'Open page')}</span>
              </StudioButton>
            </div>
            <AckBanner ack={state.hostAck} />
          </div>
        </div>
      </StudioCard>

      {state.astra && <AstraCard key={state.astra.revision} status={state.astra} state={state} store={store} />}
      {state.astra && (state.astra.runningModel ? children :
        <StudioCard title={t('Astra · 云端看图', 'Astra · Cloud vision')} icon={<Monitor />}>
          <p className="plugin-help">{state.astra.enabled
            ? t('Astra 尚未运行。请检查登录和模型设置，重启内核后再选择窗口。', 'Astra is offline. Check sign-in and model settings, then restart the core before choosing a window.')
            : t('请先启用 Astra，保存并重启内核。选择窗口并开启看图后才会采集画面。', 'Enable Astra, save and restart the core. Capture starts after you choose a window and enable vision.')}</p>
        </StudioCard>)}

      <StudioCard title={t('模型与语音引擎', 'Model and speech engine')} icon={<AudioLines className="w-3.5 h-3.5" />}>
        <div className="flex flex-col gap-2.5">
          <div className="font-mono text-[11px] text-slate-300 bg-studio-well border border-white/[0.06] rounded-lg px-2.5 py-2 leading-relaxed">
            {engineInfo}
          </div>
          <label className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-medium text-slate-300">{t('语音音色', 'Voice')}</span>
            <StudioSelect value={state.voice} onChange={e => store.setVoice(e.currentTarget.value)}>
              {state.voices.map(id => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </StudioSelect>
          </label>
        </div>
      </StudioCard>

      <StudioCard
        title={t('采样参数', 'Sampling')}
        icon={<SlidersHorizontal className="w-3.5 h-3.5" />}
        hint={t('思考档位开启（low / high / max）时，Temperature 与 Top P 不生效。', 'Temperature and Top P have no effect when reasoning is set to low, high or max.')}
      >
        <div className="flex flex-col gap-3">
          <StudioSlider
            label="Temperature"
            value={state.temperature}
            min={0}
            max={2}
            step={0.01}
            defaultValue={0.7}
            onChange={store.setTemperature}
          />
          <StudioSlider
            label="Top P"
            value={state.topP}
            min={0.01}
            max={1}
            step={0.01}
            defaultValue={0.95}
            onChange={store.setTopP}
          />
          <div className="flex flex-wrap items-center gap-2">
            <StudioButton variant="primary" disabled={state.saveSamplingDisabled} onClick={store.saveSampling}>
              <Save className="w-3.5 h-3.5" />
              <span>{t('提交参数', 'Apply settings')}</span>
            </StudioButton>
            <StudioButton disabled={state.previewDisabled} onClick={store.previewVoice}>
              <Volume2 className="w-3.5 h-3.5" />
              <span>{state.previewWait ? operatorLabel(state.previewWait) : t('试听当前音色', 'Preview voice')}</span>
            </StudioButton>
          </div>
          <AckBanner ack={state.samplingAck} />
        </div>
      </StudioCard>

      <StudioCard
        title={t('直播主题与暖场', 'Topic and idle chat')}
        icon={<MessageSquareHeart className="w-3.5 h-3.5" />}
        hint={t('主题和活动保存后从下一轮生效，结束后可清空。开启暖场后，安静时优先接着聊，观众发言时立即让路。', 'Saved topics and activities apply from the next turn. Clear them when finished. Idle chat fills silences and yields to viewers.')}
      >
        <div className="flex flex-col gap-3">
          {(['streamTopic', 'streamActivity'] as const).map(key => (
            <label key={key} className="flex flex-col gap-1.5">
              <span className="text-[11.5px] font-medium text-slate-300">{key === 'streamTopic' ? t('直播主题', 'Stream topic') : t('进行中的活动', 'Current activity')}</span>
              <StudioInput
                maxLength={100}
                value={state[key]}
                placeholder={key === 'streamTopic' ? t('例如，聊聊旅行中的小店', 'e.g. Favorite travel finds') : t('例如，看图猜地名', 'e.g. Guess the place')}
                onChange={e => store.setStreamInfo(key, e.currentTarget.value)}
              />
            </label>
          ))}
          <StudioSwitch
            label={t('开启冷场主动搭话', 'Start a conversation when quiet')}
            checked={state.idleEnabled}
            onChange={store.setIdleEnabled}
          />
          <StudioSlider
            label={t('暖场触发间隔', 'Idle interval')}
            value={state.idleInterval}
            min={30}
            max={600}
            step={5}
            unit="s"
            defaultValue={75}
            onChange={store.setIdleInterval}
          />
          <div className="flex items-center gap-2">
            <StudioButton variant="primary" disabled={state.saveIdleDisabled} onClick={store.saveIdle}>
              <Save className="w-3.5 h-3.5" />
              <span>{t('保存主题与暖场', 'Save topic and idle chat')}</span>
            </StudioButton>
          </div>
          <AckBanner ack={state.idleAck} />
        </div>
      </StudioCard>
    </>
  )
}
