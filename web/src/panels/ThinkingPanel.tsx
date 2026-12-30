import { t } from '../locale'
import { operatorLabel } from '../operatorText'
import { useEffect, useRef, useSyncExternalStore } from 'react'
import { Brain, Gauge, Save, Terminal } from 'lucide-react'
import type { Thinking as ThinkingMode } from '../../../contracts/index'
import type { ThinkingStore } from '../state/panelStores'
import {
  AckBanner,
  SegmentedControl,
  StatusPill,
  StudioButton,
  StudioCard,
  StudioSwitch,
} from '../ui/primitives'

const THINKING_OPTIONS: readonly { value: ThinkingMode; label: string }[] = [
  { value: 'disabled', label: '关闭' },
  { value: 'low', label: 'Low' },
  { value: 'high', label: 'High' },
  { value: 'max', label: 'Max' },
]

export function ThinkingPanel({ store }: { store: ThinkingStore }) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  const preRef = useRef<HTMLPreElement | null>(null)
  useEffect(() => {
    const el = preRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [state.reasoningText])

  return (
    <>
      <StudioCard
        title={t('深度思考档位', 'Reasoning level')}
        icon={<Brain className="w-3.5 h-3.5" />}
        hint={t('仅操作员可见推理流，绝不推送至 OBS 直播舞台或独立字幕源。', 'Only operators can see reasoning. It stays off the OBS stage and standalone subtitles.')}
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-medium text-slate-300">{t('下一轮思考档位', 'Next turn')}</span>
            <SegmentedControl
              options={THINKING_OPTIONS.map(option => ({ ...option, label: option.value === 'disabled' ? t('关闭', 'Off') : option.label }))}
              value={state.thinking}
              onChange={store.setThinking}
            />
          </div>

          <StudioSwitch
            label={t('长问题自动升至 low 档', 'Raise long questions to low automatically')}
            checked={state.longQuestionLow}
            onChange={store.setLongQuestionLow}
          />

          <div className="flex items-center gap-2">
            <StudioButton variant="primary" disabled={state.saveDisabled} onClick={store.save}>
              <Save className="w-3.5 h-3.5" />
              <span>{t('保存思考设置', 'Save reasoning')}</span>
            </StudioButton>
          </div>
          <AckBanner ack={state.ack} />
        </div>
      </StudioCard>

      <StudioCard
        title={t('实时推理流', 'Live reasoning')}
        icon={<Terminal className="w-3.5 h-3.5" />}
        badge={
          <StatusPill
            label={state.hasReasoning ? t('推理流活跃', 'Receiving') : t('待机', 'Idle')}
            tone={state.hasReasoning ? 'info' : 'muted'}
            pulse={state.hasReasoning}
          />
        }
      >
        <pre
          ref={preRef}
          aria-live="off"
          className="think-box m-0 max-h-[34vh] min-h-[120px] overflow-auto studio-scroll rounded-lg bg-studio-well border border-white/[0.07] p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-slate-300"
        >
          {state.hasReasoning ? state.reasoningText : operatorLabel(state.reasoningText)}
        </pre>
      </StudioCard>

      <StudioCard title={t('最近一轮性能指标', 'Last turn')} icon={<Gauge className="w-3.5 h-3.5" />}>
        <div className="grid grid-cols-2 gap-2">
          {[
            { label: t('首 Token 延迟', 'First token'), value: state.firstTokenMs },
            { label: t('首正文延迟', 'First text'), value: state.firstTextMs },
            { label: 'Reasoning Tokens', value: state.reasoningTokens },
            { label: t('Prompt Cache 命中', 'Prompt cache hit rate'), value: state.cacheHitRate },
          ].map(tile => (
            <div
              key={tile.label}
              className="rounded-lg bg-studio-well border border-white/[0.07] px-3 py-2.5 flex flex-col gap-1"
            >
              <span className="text-[11px] text-slate-400">{tile.label}</span>
              <span className="font-mono text-[15px] font-semibold tabular-nums text-slate-100">
                {tile.value}
              </span>
            </div>
          ))}
        </div>
      </StudioCard>
    </>
  )
}
