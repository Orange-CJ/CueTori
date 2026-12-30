import { t } from '../locale'
import { Component, lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore, type ComponentType } from 'react'
import { Activity, History, PanelRightClose, Brain, Database, Frame, ListOrdered, Puzzle, Radio, SlidersHorizontal, UserRound } from 'lucide-react'
import { QueuePanel } from '../panels/QueuePanel'
import type { OperatorStores } from '../operatorEntry'
import type { PanelContext } from '../panels/shared'
import { ViewportPanel } from '../panels/ViewportPanel'
import { VtsPanel } from '../panels/VtsPanel'
import { ModelPanel } from '../panels/ModelPanel'
import { RoutingPanel } from '../panels/RoutingPanel'
import { CalibrationPanel } from '../panels/CalibrationPanel'
import { ThinkingPanel } from '../panels/ThinkingPanel'
import { cn } from '../ui/primitives'

function lazyPanel<P extends object>(load: () => Promise<{ default: ComponentType<P> }>) {
  return class PanelBoundary extends Component<P> {
    state = { failed: false, Panel: lazy(load) }
    static getDerivedStateFromError() { return { failed: true } }
    render() {
      if (this.state.failed) return <p className="studio-error" role="alert">
        {t('面板加载失败。若已更新版本，请刷新控制台。', 'Panel failed to load. If you just updated CueTori, refresh the console.')}
        <button type="button" onClick={() => this.setState({ failed: false, Panel: lazy(load) })}>{t('重试', 'Retry')}</button>
      </p>
      const Panel: ComponentType<P> = this.state.Panel
      return <Suspense fallback={null}><Panel {...this.props} /></Suspense>
    }
  }
}

const LazyMemoryPanel = lazyPanel(async () => ({ default: (await import('../panels/MemoryPanel')).MemoryPanel }))
const LazyRecapPanel = lazyPanel(async () => ({ default: (await import('../panels/RecapPanel')).RecapPanel }))
const LazyDiagnosticsPanel = lazyPanel(async () => ({ default: (await import('../panels/DiagnosticsPanel')).DiagnosticsPanel }))
const LazyPluginsPanel = lazyPanel(async () => ({ default: (await import('../panels/PluginsPanel')).PluginsPanel }))
const LazyAstraVision = lazyPanel(async () => ({ default: (await import('../panels/PluginsPanel')).AstraVisionPanel }))

type TabId = 'viewport' | 'queue' | 'model' | 'routing' | 'calibration' | 'thinking' | 'memory' | 'plugins' | 'diagnostics' | 'recap'

interface TabDef {
  id: TabId
  title: string
  icon: React.ReactNode
}

export interface ControlCenterProps {
  ctx: PanelContext
  stores: OperatorStores
  sandbox: boolean
  desktopControl: boolean
  collapsed: boolean
  onCollapsedChange: (collapsed: boolean) => void
}

export function ControlCenter({
  ctx,
  stores,
  sandbox,
  desktopControl,
  collapsed,
  onCollapsedChange,
}: ControlCenterProps) {
  const operatorTools = ctx.client.operator && !sandbox
  const getVts = () => stores.telemetry.getSnapshot().vts
  const vts = useSyncExternalStore(stores.telemetry.subscribe, getVts, getVts)
  const tabs: TabDef[] = [
    { id: 'viewport', title: vts ? 'VTS' : t('视口', 'Stage'), icon: <Frame className="w-5 h-5" /> },
    ...(operatorTools ? [{ id: 'queue' as const, title: t('队列', 'Queue'), icon: <ListOrdered className="w-5 h-5" /> }] : []),
    { id: 'model', title: vts ? t('人设', 'Persona') : t('皮套', 'Avatar'), icon: <UserRound className="w-5 h-5" /> },
    { id: 'routing', title: t('路由', 'Routing'), icon: <Radio className="w-5 h-5" /> },
    ...(!vts ? [{ id: 'calibration' as const, title: t('校准', 'Tuning'), icon: <SlidersHorizontal className="w-5 h-5" /> }] : []),
    ...(stores.thinking !== null ? [{ id: 'thinking' as const, title: t('思考', 'Thinking'), icon: <Brain className="w-5 h-5" /> }] : []),
    ...(stores.memory !== null ? [{ id: 'memory' as const, title: t('记忆', 'Memory'), icon: <Database className="w-5 h-5" /> }] : []),
    ...(operatorTools ? [
      { id: 'plugins' as const, title: t('插件', 'Plugins'), icon: <Puzzle className="w-5 h-5" /> },
      { id: 'diagnostics' as const, title: t('诊断', 'Health'), icon: <Activity className="w-5 h-5" /> },
      { id: 'recap' as const, title: t('复盘', 'Recap'), icon: <History className="w-5 h-5" /> },
    ] : []),
  ]

  const [selected, setActiveTab] = useState<TabId>('viewport')
  const active = vts && selected === 'calibration' ? 'viewport' : selected
  const [trace, setTrace] = useState('')
  const [modelVisited, setModelVisited] = useState(false)
  const [pluginsVisited, setPluginsVisited] = useState(false)
  const setActive = (id: TabId) => {
    if (id === 'model') setModelVisited(true)
    if (id === 'plugins') setPluginsVisited(true)
    setActiveTab(id)
  }
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => { if (panel.current) panel.current.scrollTop = 0 }, [active, trace])
  const [diagnosticPin, setDiagnosticPin] = useState('')
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const activeIndex = Math.max(
    0,
    tabs.findIndex(t => t.id === active)
  )

  useEffect(() => {
    const isEditableTarget = (target: EventTarget | null): boolean => {
      if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true
      if (target instanceof HTMLInputElement) {
        return !['range', 'checkbox', 'radio', 'button', 'submit', 'reset'].includes(target.type)
      }
      return target instanceof HTMLElement && target.isContentEditable
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !desktopControl &&
        !e.defaultPrevented &&
        !e.isComposing &&
        e.keyCode !== 229 &&
        !isEditableTarget(e.target)
      ) {
        onCollapsedChange(!collapsed)
      }
      if (e.key === 'Tab' && e.target === document.body) {
        e.preventDefault()
        if (!desktopControl && collapsed) onCollapsedChange(false)
        requestAnimationFrame(() => tabRefs.current[activeIndex]?.focus())
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [collapsed, desktopControl, onCollapsedChange, activeIndex])

  return (
    <aside
      inert={!desktopControl && collapsed}
      className={cn('studio-controls', desktopControl ? 'studio-docked' : 'studio-drawer', collapsed && 'is-closed')}
    >
      <nav className="studio-nav">
        <div role="tablist" aria-label={t('控制台面板', 'Console panels')}>
          {tabs.map((tab, index) => {
            const selected = tab.id === active
            return (
              <button
                key={tab.id}
                ref={el => {
                  tabRefs.current[index] = el
                }}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => setActive(tab.id)}
                onKeyDown={e => {
                  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                    e.preventDefault()
                    const next = (index + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
                    setActive(tabs[next].id)
                    tabRefs.current[next]?.focus()
                  }
                }}
                id={`tab-${tab.id}`}
                aria-controls="studio-panel"
              >
                <span>{tab.icon}</span>
                <span>{tab.title}</span>
              </button>
            )
          })}
        </div>
        {!desktopControl && (
          <button type="button" className="drawer-close" data-collapse title={t('收起控制台 (Esc)', 'Collapse console (Esc)')} onClick={() => onCollapsedChange(true)}>
            <PanelRightClose size={19} />
          </button>
        )}
      </nav>

      <div
        id="studio-panel" ref={panel} role="tabpanel" tabIndex={0}
        aria-labelledby={`tab-${tabs[activeIndex].id}`}
        className="studio-panel studio-scroll" data-panel={active}
      >
        {/* Keep a single switch mounted across both VTS tabs, even while another panel is open. */}
        {vts ? (
          <div style={{ display: active === 'viewport' || active === 'model' ? 'contents' : 'none' }}>
            <VtsPanel status={vts} desktop={desktopControl} overview={active === 'viewport'} />
          </div>
        ) : active === 'viewport' && <ViewportPanel store={stores.viewport} ctx={ctx} visible={!collapsed} />}
        {active === 'queue' && operatorTools && <QueuePanel ctx={ctx} store={stores.telemetry}
          openTrace={id => { setTrace(id); setActive('diagnostics') }} />}
        {modelVisited && (
          <div style={{ display: active === 'model' ? 'contents' : 'none' }}>
            <ModelPanel store={stores.model} client={operatorTools ? ctx.client : undefined} external={!!vts} desktop={desktopControl} />
          </div>
        )}
        {active === 'routing' && <RoutingPanel store={stores.routing}>
          {operatorTools && !collapsed && <LazyAstraVision ctx={ctx} />}
        </RoutingPanel>}
        {active === 'calibration' && <CalibrationPanel store={stores.calibration} ctx={ctx} sandbox={sandbox} />}
        {active === 'thinking' && stores.thinking !== null && <ThinkingPanel store={stores.thinking} />}
        {active === 'memory' && stores.memory !== null && (
          <LazyMemoryPanel store={stores.memory} active={!collapsed || desktopControl} />
        )}
        {pluginsVisited && operatorTools && (
          <div style={{ display: active === 'plugins' && !collapsed ? 'contents' : 'none' }}>
            <LazyPluginsPanel ctx={ctx} active={active === 'plugins' && !collapsed} />
          </div>
        )}
        {active === 'recap' && operatorTools && !collapsed && <LazyRecapPanel ctx={ctx} />}
        {active === 'diagnostics' && operatorTools && !collapsed && (
          <LazyDiagnosticsPanel ctx={ctx} external={!!vts} trace={trace} setTrace={setTrace} pin={diagnosticPin} setPin={setDiagnosticPin} />
        )}
      </div>
    </aside>
  )
}
