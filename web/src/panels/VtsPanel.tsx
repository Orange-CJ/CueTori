import { t } from '../locale'
import { operatorLabel } from '../operatorText'
import { Frame, Layers } from 'lucide-react'
import type { VtsStatus } from '../../../contracts/index'
import { StudioCard } from '../ui/primitives'
import { RendererSwitchCard } from './RendererSwitchCard'

const messages = {
  connecting: '正在连接渲染端',
  offline: 'VTS 离线，请打开 VTube Studio 并检查插件 API 端口。',
  auth: '配对失效，请检查 vts-token 和 VTS 插件授权。',
  model: '请在 VTS 加载 vts.json 指定的模型。',
  mapping: '检查 MouthOpen、表情文件名，以及是否有映射的表情已被占用。',
  error: '桥接异常，正在重试。详情见内核日志。',
  ready: '动作注入已连接',
  preparing: '正在停止当前播报，等待 VTS 确认释放。',
  prepared: '换模准备完成，播报与动作注入已暂停。',
  unconfirmed: '释放未确认，播报已暂停。请检查 VTS，暂勿更换皮套。',
  resuming: '正在核对原皮套并恢复动作注入。',
}

export function VtsPanel({ status: { state, fps }, desktop, overview }: {
  status: VtsStatus; desktop: boolean; overview: boolean
}) {
  const drift = fps !== undefined && Math.abs(fps - 60) > 5
  const origin = typeof window === 'undefined' ? 'http://127.0.0.1:8787' : window.location.origin
  return <>
    {overview && <StudioCard title="VTube Studio" icon={<Frame />} hint={t('在 VTS 中调整模型、视口和参数映射。', 'Adjust the model, viewport and parameters in VTS.')}>
      <div className="flex flex-col gap-2 text-xs leading-5">
        <p role="status" className={state === 'ready' ? 'text-emerald-400' : 'text-amber-300'}>{operatorLabel(messages[state])}</p>
        <p className="tabular-nums">{t('渲染帧率', 'Frame rate')}　{fps === undefined ? t('等待采样', 'Waiting for samples') : fps + ' fps'}　{t('·　目标 60 fps', '· Target 60 fps')}</p>
        {drift && <p className="text-amber-300">{t('请检查 VTS 是否固定 60 fps，以及 GPU 余量。', 'Check VTS is locked to 60 fps and has enough GPU headroom.')}</p>}
        {desktop && <p>{t('关闭控制台会退出本次桌面会话。VTS 由你单独管理。', 'Closing the console ends this desktop session. You manage VTS separately.')}</p>}
      </div>
    </StudioCard>}
    <RendererSwitchCard current="vts" desktop={desktop} vtsState={state} />
    {overview && <StudioCard title="OBS · Spout2" icon={<Layers />} hint={t('在 OBS 预览中单独核对画面。', 'Check the video in OBS preview.')}>
      <div className="flex flex-col gap-2 text-xs leading-5">
        <p>{t('VTS 开启透明黑底和 Spout2，OBS 选择对应实例的发送端（默认 VTubeStudioSpout），使用 Premultiplied Alpha 和 1∶1 缩放。', 'Enable transparent black and Spout2 in VTS. In OBS choose the matching sender (default VTubeStudioSpout), Premultiplied Alpha and 1∶1 scale.')}</p>
        <p>{t('构图调好后，在 VTS 中锁定模型位置，防止误缩放。桥接不会修改构图。', 'Lock the model position in VTS when ready to prevent accidental zoom. The bridge preserves your framing.')}</p>
        <p>{t('只保留一个角色源。字幕浏览器源沿用以下地址，声音沿用当前声卡。', 'Keep one avatar source. Use the subtitle URL below and your current audio device.')}</p>
        <code className="select-text break-all">{origin}/?mode=subtitle</code>
      </div>
    </StudioCard>}
  </>
}
