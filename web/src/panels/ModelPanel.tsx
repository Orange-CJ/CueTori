import { t } from '../locale'
import { useState, useSyncExternalStore } from 'react'
import { FolderOpen, HeartHandshake, Save, Sparkles } from 'lucide-react'
import { BIRD_MODEL, decodeModelPath } from '../../../contracts/modelAssets.mjs'
import { Live2DSetup } from './Live2DSetup'
import { RendererSwitchCard } from './RendererSwitchCard'
import type { PanelContext } from './shared'
import type { ModelStore } from '../state/panelStores'
import {
  AckBanner,
  StudioButton,
  StudioCard,
  StudioInput,
  StudioSlider,
  StudioTextarea,
} from '../ui/primitives'

export function ModelPanel({
  store,
  client,
  external,
  desktop = false,
}: {
  store: ModelStore
  client?: PanelContext['client']
  external?: boolean
  desktop?: boolean
}) {
  const [ready, setReady] = useState(false)
  const [showSetup, setShowSetup] = useState(false)
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  const charPct = Math.min(100, (state.personaChars / 3000) * 100)
  const { kernelModelUrl, stageModel } = state
  const needsLive2D = Boolean(client && !ready && decodeModelPath(state.modelUrl.trim()) !== null)
  const loadFailed = kernelModelUrl && stageModel?.failedUrl === kernelModelUrl

  return (
    <>
      {!external && <RendererSwitchCard current="live2d" desktop={desktop} />}
      {!external && <StudioCard
        title={t('舞台角色', 'Stage avatar')}
        icon={<FolderOpen className="w-3.5 h-3.5" />}
        hint={t('应声雀和 PNG 角色无需 Live2D。自备角色请填 /models/ 下的 .pngtuber.json 或 .model3.json 路径。', 'CueTori and PNG avatars work without Live2D. For your own avatar, enter a .pngtuber.json or .model3.json path under /models/.')}
      >
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-medium text-slate-300">{t('角色路径', 'Avatar path')}</span>
            <StudioInput
              type="text"
              placeholder={t('/models/角色名/角色.pngtuber.json', '/models/avatar/avatar.pngtuber.json')}
              value={state.modelUrl}
              onChange={e => store.setModelUrl(e.currentTarget.value)}
            />
          </label>
          <div className="flex items-center gap-2">
            <StudioButton variant="primary" disabled={state.loadingModel || !state.modelUrl.trim() || needsLive2D} onClick={store.loadModel}>
              <span>{state.loadingModel ? t('正在加载…', 'Loading…') : t('加载模型', 'Load model')}</span>
            </StudioButton>
            <StudioButton disabled={state.loadingModel} onClick={() => {
              store.setModelUrl(BIRD_MODEL)
              store.loadModel()
            }}>{t('使用应声雀', 'Use CueTori')}</StudioButton>
          </div>
          {needsLive2D && <p className="text-xs text-amber-300">{t('加载 Live2D 模型前，请先安装下方两个组件。', 'Install both components below before loading a Live2D model.')}</p>}
          <AckBanner ack={state.modelAck} />
          <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 text-[11.5px] text-slate-400">
            <dt>{t('内核目标', 'Target model')}</dt>
            <dd className="break-all">{kernelModelUrl || t('未收到模型路径', 'No model path received')}</dd>
            <dt>{t('本机舞台', 'Local stage')}</dt>
            <dd className="break-all">{stageModel ? stageModel.renderedUrl || t('未加载模型', 'No model loaded') : t('尚未确认', 'Unconfirmed')}</dd>
          </dl>
          {loadFailed && <AckBanner ack={{ tone: 'err', text: t('本机舞台加载目标模型失败，请检查资源后重试。', 'The local stage could not load the model. Check the assets and try again.') }} />}
        </div>
      </StudioCard>}
      {client && external && desktop && !showSetup && (
        <StudioButton onClick={() => setShowSetup(true)}>{t('检查和安装 Live2D 组件', 'Check and install Live2D components')}</StudioButton>
      )}
      {client && (!external || showSetup) && <Live2DSetup client={client} onReady={setReady} fromVts={external} />}

      <StudioCard
        title={t('人设与情绪基线', 'Persona and mood')}
        icon={<Sparkles className="w-3.5 h-3.5" />}
        hint={t('人设和基线保存后从下一轮对话生效；支持句首按语气输出 [emotion:happy/sad/angry/surprised/pout/neutral]。', 'Changes apply from the next turn. The host can start a sentence with [emotion:happy/sad/angry/surprised/pout/neutral].')}
      >
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[11.5px] font-medium text-slate-300">{t('主播人设（System Prompt）', 'Host persona (system prompt)')}</span>
              <span className="font-mono text-[10.5px] tabular-nums text-slate-400">
                {state.personaChars} {t('/ 3000 字', '/ 3000 chars')}
              </span>
            </div>
            <StudioTextarea
              rows={7}
              value={state.persona}
              onChange={e => store.setPersona(e.currentTarget.value)}
              placeholder={t('描述主播的性格、口癖、说话节奏与情绪风格…', 'Describe the host’s personality, catchphrases, pace and emotions…')}
            />
            <div className="h-1 w-full rounded-full bg-white/[0.06] overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-150 ${
                  charPct > 90 ? 'bg-amber-400' : 'bg-sky-400/75'
                }`}
                style={{ width: `${charPct}%` }}
              />
            </div>
          </label>

          <div className="rounded-lg bg-studio-well border border-white/[0.06] p-3 flex flex-col gap-3">
            <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-slate-300">
              <HeartHandshake className="w-3.5 h-3.5 text-violet-400" />
              <span>{t('默认情绪基线', 'Default mood')}</span>
            </div>
            <StudioSlider
              label={t('情绪效价 Valence（负向 ↔ 正向）', 'Valence (negative ↔ positive)')}
              value={state.valence}
              min={-1}
              max={1}
              step={0.01}
              defaultValue={0}
              onChange={store.setValence}
            />
            <StudioSlider
              label={t('情绪唤醒 Arousal（平静 ↔ 兴奋）', 'Arousal (calm ↔ excited)')}
              value={state.arousal}
              min={0}
              max={1}
              step={0.01}
              defaultValue={0.2}
              onChange={store.setArousal}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <StudioButton variant="primary" disabled={state.savePersonaDisabled} onClick={store.savePersona}>
              <Save className="w-3.5 h-3.5" />
              <span>{t('保存人设', 'Save persona')}</span>
            </StudioButton>
            <StudioButton disabled={state.saveMoodDisabled} onClick={store.saveMood}>
              <span>{t('保存基线', 'Save mood')}</span>
            </StudioButton>
          </div>

          <AckBanner ack={state.panelAck} />
        </div>
      </StudioCard>
    </>
  )
}
