import { getLocale, setLocale, t } from '../locale'
import { operatorBadge, operatorError, operatorLabel } from '../operatorText'
import { useSyncExternalStore } from 'react'
import { AlertTriangle, Moon, PanelRightClose, PanelRightOpen, RefreshCw, Smile, Square, Sun, Volume2 } from 'lucide-react'
import type { Bus } from '../bus'
import type { TelemetryStore } from '../state/telemetryStore'
import { llmLabels } from '../state/diagnostics'
import { cn, StatusPill, StudioButton } from '../ui/primitives'
import { CueTori } from './CueTori'

export interface StatusBarProps {
  bus: Bus
  store: TelemetryStore
  desktopControl?: boolean
  drawerCollapsed?: boolean
  onToggleDrawer?: () => void
  dark: boolean
  onTheme: () => void
}

export function StatusBar({ bus, store, desktopControl, drawerCollapsed, onToggleDrawer, dark, onTheme }: StatusBarProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const live = state.operator
  const blocked = live?.llm === 'no_key' || live?.llm === 'auth_failed'
  const failed = live?.llm === 'timeout' || live?.llm === 'error'
  const llm = live ? operatorLabel(llmLabels[live.llm]) + (live.cooldownMs ? ` ${Math.ceil(live.cooldownMs / 1000)}s` : '') : t('待同步', 'Waiting for sync')
  return (
    <header className={cn('studio-header', !desktopControl && 'floating-header', !onToggleDrawer && !desktopControl && 'viewer-header')}>
      <div className="studio-bar">
        <CueTori bus={bus} />
        {(state.canControl || onToggleDrawer) && (
          <button className="studio-language" type="button" lang={t('en', 'zh-CN')}
            onClick={() => setLocale(getLocale() === 'en' ? 'zh-CN' : 'en')}>
            {t('English', '中文')}
          </button>
        )}
        <button data-theme-toggle type="button" title={dark ? t('切换浅色主题', 'Switch to light theme') : t('切换深色主题', 'Switch to dark theme')} onClick={onTheme}>
          {dark ? <Sun /> : <Moon />}
        </button>
        {state.canControl && (
          <>
            <button type="button" onClick={store.reconnect} title={t('重新连接内核', 'Reconnect to the core')}><RefreshCw /></button>
            <button type="button" className="stop-speech" disabled={state.ws.tone !== 'ok'} onClick={() => store.bargeIn('current')} title={t('只打断当前播报，保留待回复队列', 'Interrupt the current reply and keep the queue')}>
              <Square size={13} fill="currentColor" />{t('打断', 'Interrupt')}
            </button>
          </>
        )}
        {onToggleDrawer && (
          <button type="button" title={drawerCollapsed ? t('展开控制台 (Esc)', 'Expand console (Esc)') : t('收起控制台 (Esc)', 'Collapse console (Esc)')}
            onClick={onToggleDrawer} aria-expanded={!drawerCollapsed}>
            {drawerCollapsed ? <PanelRightOpen /> : <PanelRightClose />}
          </button>
        )}
      </div>
      <div className="studio-health">
        {[state.ws, state.tts, state.device, state.danmaku].map((badge, i) =>
          <StatusPill key={i} {...badge} label={operatorBadge(badge.label)} pulse={i === 0 && badge.tone === 'ok'} />
        )}
      </div>
      {state.canControl && <div id="studio-listen-status" />}
      {state.canControl && (
        <div className="studio-replies">
          <StatusPill label={`LLM ${llm}`} tone={blocked || failed ? 'err' : !live || live.llm === 'cooldown' || live.cooldownMs ? 'warn' : 'ok'} />
          <span>{t('待回复', 'Queued')} {live?.waiting.length ?? '—'}</span>
          <span>{t('上次成功', 'Last success')} {live?.lastReplyAt ? new Date(live.lastReplyAt).toLocaleTimeString(getLocale(), { hour12: false }) : '—'}</span>
          <button type="button" className="reply-toggle" disabled={!live} aria-pressed={live?.paused}
            onClick={() => store.controlQueue({ op: live?.paused ? 'resume' : 'pause' })}>
            {live?.paused ? t('恢复接话', 'Resume replies') : t('暂停接话', 'Pause replies')}
          </button>
        </div>
      )}
      {live && (blocked || live.failures >= 2) && (
        <div className="studio-error" role="alert"><AlertTriangle size={15} />
          {blocked ? t('自动回复不可用，请检查模型密钥并重启内核', 'Automatic replies unavailable. Check your API key and restart the core.') : t(`已连续 ${live.failures} 轮回复失败，请查看诊断`, `${live.failures} consecutive failed replies. Check Health.`)}
        </div>
      )}
      {state.queueError && <div className="studio-error" role="alert">
        <span>{operatorError(state.queueError)}</span>
        <StudioButton size="xs" variant="ghost" className="ml-auto" aria-label={t('关闭队列提示', 'Dismiss queue notice')} onClick={store.clearQueueError}>{t('关闭', 'Close')}</StudioButton>
      </div>}
      <div className="studio-level">
        <Smile size={16} /><span>{t('当前表情', 'Expression')}</span><strong>{operatorLabel(state.emotionLabel)}</strong>
        <Volume2 size={16} className="ml-auto" />
        <div role="meter" aria-label={t('音量', 'Volume')} aria-valuenow={state.rmsPct} aria-valuemin={0} aria-valuemax={100}>
          <div style={{ width: `${state.rmsPct}%` }} />
        </div>
        <span>{state.rmsPct}%</span>
      </div>
      {state.error && (
        <div role="alert" className="studio-error">
          <AlertTriangle size={16} className="shrink-0" />
          <span title={operatorError(state.error)}>{operatorError(state.error)}</span>
        </div>
      )}
    </header>
  )
}
