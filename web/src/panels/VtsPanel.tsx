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
    {overview && <StudioCard title="VTube Studio" icon={<Frame />} hint="在 VTS 中调整模型、视口和参数映射。">
      <div className="flex flex-col gap-2 text-xs leading-5">
        <p role="status" className={state === 'ready' ? 'text-emerald-400' : 'text-amber-300'}>{messages[state]}</p>
        <p className="tabular-nums">渲染帧率　{fps === undefined ? '等待采样' : fps + ' fps'}　·　目标 60 fps</p>
        {drift && <p className="text-amber-300">请检查 VTS 是否固定 60 fps，以及 GPU 余量。</p>}
        {desktop && <p>关闭控制台会退出本次桌面会话。VTS 由你单独管理。</p>}
      </div>
    </StudioCard>}
    <RendererSwitchCard current="vts" desktop={desktop} vtsState={state} />
    {overview && <StudioCard title="OBS · Spout2" icon={<Layers />} hint="在 OBS 预览中单独核对画面。">
      <div className="flex flex-col gap-2 text-xs leading-5">
        <p>VTS 开启透明黑底和 Spout2，OBS 选择对应实例的发送端（默认 VTubeStudioSpout），使用 Premultiplied Alpha 和 1∶1 缩放。</p>
        <p>构图调好后，在 VTS 中锁定模型位置，防止误缩放。桥接不会修改构图。</p>
        <p>只保留一个角色源。字幕浏览器源沿用以下地址，声音沿用当前声卡。</p>
        <code className="select-text break-all">{origin}/?mode=subtitle</code>
      </div>
    </StudioCard>}
  </>
}
