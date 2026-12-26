# 用 VTube Studio 渲染角色，用 Spout2 送到 OBS

CueTori 默认使用原生舞台，支持内置小鸟、PNG 和 Live2D。选择 **VTS 桥接** 后，VTube Studio（下文简称 VTS）负责画面，CueTori 根据实际播放时刻发送口型、视线、动作参数和表情开关。声音仍从既有声卡输出。桥接只连接本机，不向 VTS 传台词、音频或贴图，也不会自动打开 VTS、切换皮套、移动模型或修改 OBS。

**第一次使用，先在本地确认会动嘴，再接 OBS。** 只用 VTS 时无需给 CueTori 安装 Cubism Core。本项目不附带 VTS 角色或 VTS 授权。联调可以使用允许测试的示例角色。公开视频、直播、商业使用、署名和素材处理按所选模型的具体许可执行。参见 [VTS 的模型说明](https://github.com/DenchiSoft/VTubeStudio/wiki/Loading-your-own-Models)。

## 首次使用桌面向导

带向导的桌面版可以直接完成首次连接，无需打开终端或编辑 JSON。已发布的 **beta.4** 没有向导，请按下方第 1–3 节操作。

1. 打开托管内核的桌面控制台。无需预先加载原生角色，切回时可以选择内置应声雀。连接外部内核、浏览器控制台和离线试播页无法代替托管内核重启。
2. 在目标 VTS 窗口加载皮套，开启插件 API，记下实际端口。在模型设置中确认 `MouthOpen` 已映射到开口参数。
3. 打开「皮套 → 渲染端 → VTS 桥接」，核对本机端口（默认 `8001`），点「配对并读取皮套」。只在目标 VTS 窗口允许 `CueTori Stage Bridge`。预览不会驱动模型。
4. 核对皮套名称、端口、口型输入和表情数量。向导按模型 ID 生成配置，使用默认动作参数，暂不绑定表情。显示 `MouthOpen` 可用只说明 VTS 提供这个输入。选错皮套时可点「上一步」重新读取。
5. 保存控制台中的修改，再点「确认保存并重启」。通过预检后才会保存本地配置、停止旧内核并重启。重启会中断播报、结束队列并断开直播间，请在开播前操作。重启后先试听，按第 5 节接入 OBS。

取消或预检失败会保留原舞台，向导不会替换现有文件。已在 VTS 允许的插件授权可能仍保留在 VTS 中。预检到重启完成前，请保持同一实例和皮套。

只缺授权时沿用原端口和映射。只缺配置时，先在桌面弹窗确认已有授权要发往的本机端口。两者齐全时可以按当前配置直接切换，也可以进入「管理皮套档案」。配置和授权保存在当前运行目录，切换只对本次启动生效。请勿分享 `vts-token`、运行目录或未脱敏的模型信息。自定义表情和动作见第 4 节。

## 管理多套皮套

带「管理皮套档案」的桌面版可为同一 VTS 实例保存多套参数。已发布的 **beta.4** 没有此功能。旧的单份 `vts.json` 可以继续使用，打开档案列表不会改写它，也不会连接 VTS。

1. 从托管的原生舞台进入「皮套 → 渲染端 → VTS 桥接 → 管理皮套档案」。已在使用托管 VTS 时，重命名和备份可直接操作，也可以移除非当前档案。识别皮套、选用档案或恢复备份前，先在「渲染端」点「准备换模 → 确认打断并准备」，等到提示可以更换后再进「管理皮套档案」。即使沿用当前皮套，也需要先让桥接释放口型和表情。
2. 在同一 VTS 窗口手动加载目标皮套，等模型加载完成，再点「识别当前皮套」。已建档的模型按 ID 匹配，没用过的模型从默认动作和空表情映射开始。也可从列表「选用档案」，当前模型不符会提示重新选择。
3. 旧配置若只写了名称，请先确认是原皮套。确认保存后改用模型 ID，若更改的是当前配置，旧文件会在本地另存为 `vts.json.<随机值>.bak`。遇到同名的另一套皮套，点「这是同名新皮套，单独建档」，可以保留旧配置。
4. 核对名称、端口、缓冲和表情映射数量，再点「确认保存并重启」。检查通过后才会应用档案并重启桌面和托管内核。请在开播前操作。取消、选错皮套或预检失败会保留 CueTori 舞台和当前配置，已在 VTS 中手动切换的皮套需自行切回。

渲染端选择仅用于本次会话，保存的皮套参数会留到下次启动。建议在开播前切换。直播中需要换模时，先在 OBS 切过场，VTS 加载和桌面重启期间画面可能中断。

### 准备换模和恢复原档案

- 「准备换模」只在桌面托管的 VTS 桥接已连接时可用。确认后会打断当前播报，暂停后续回复、试听和演示。待回复仍按原规则排队、过期和撤回，重启后不会保留内存队列。
- 如果桌面提示未确认播报停止，本次换模已取消。请保留当前皮套，等打断结束、队列恢复原状态后再试。迟到的确认不会触发换模。
- 请等「换模准备完成」。桥接会先释放自己激活的表情、发送中性参数并回读确认，再断开注入连接。VTS 自己的待机动画仍可播放。直接在 VTS 换模可能短暂沿用旧输入，有些模型还会记住上次激活的表情。
- 想取消时，先在 VTS 加载原皮套，退出档案配置后点「恢复原档案」。核对原模型 ID 并确认首帧注入后才恢复播报。之前手动暂停的队列仍会保持暂停。已打断的那一句不会续播。
- 取消配置、关闭档案列表或预检失败都不会自动解除换模暂停。提示释放未确认时请勿换模，按第 6 节核对嘴部与表情，只关闭确认由桥接遗留的表情。检查后先恢复原档案再重试。

「重命名」只改列表名称。「备份」为选中档案保留一份本地参数副本，再次备份会要求确认覆盖。「恢复备份」也要加载对应皮套并通过预检，恢复前的参数会成为新的备份。「移除」只对非当前档案开放，会同时移除它的备份，VTS 模型文件保持原样。

如果只丢失了 `vts.json`，本地仍保留授权和档案，桌面会打开档案列表。选择对应档案，点「识别当前皮套」或「选用档案」后，在弹窗中核对端口。不要把已有授权发送到不认识的端口。

桥接仍读取运行目录的 `vts.json`。按第 4 节手动调整后，下一次保存档案或切换时会保留这套皮套的参数。档案库 `vts-profiles.json` 只保存本地名称、模型标识、配置与备份，授权仍单独存放在 `vts-token`。请勿分享这三个文件、临时文件或备份。不同实例请使用独立运行目录并分别配对。

## 1. 选对实例和运行目录

| 运行方式 | 手动配置时打开 PowerShell 的位置 | 默认运行目录 |
| --- | --- | --- |
| Windows 便携版 | 解压后有 `CueTori.exe` 和 `VTS.cmd` 的目录 | `data/runtime/` |
| 源码版 | 有根 `package.json` 的项目目录 | `runtime/` |

- 便携版使用自带的 Electron，无需系统 Node 或 npm。旧包没有 `VTS.cmd` 时请用包含该入口的版本或源码。先完成语音配置，进入正式控制台。离线试播页面没有渲染端切换。
- 源码版使用 Node.js 22.12 以上的 22.x 或 24.x，首次检出先 `npm ci`。桌面依赖见[环境准备](../../docs/USAGE.zh-CN.md#环境准备)。配对、探测不需要语音模型。需要试听时先按[第一次开口](../../docs/QUICKSTART.zh-CN.md)跑通本地声音。
- 使用已发布的 **beta.4** 时，请先在「皮套」页加载并确认可用的原生角色。该版本切回时还不能另选角色。
- 做独立测试时，配对、探测、配置文件和桌面都要用**同一个** `--runtime-dir`。建议使用仓库外的绝对路径，源码版也可选 `runtime/vts-test`。已有直播实例运行时另用独立 `--config` 和空闲内核端口，避免复用已有内核。只换运行目录不会隔离声卡、直播间和外部服务。

### 设置 VTS

1. 启动要接管的 VTS，在里面手动加载目标模型。打开通用设置中的插件 API，记下**本次实际监听的端口**。它和 CueTori 内核端口（默认 `8787`）、OBS WebSocket 端口（通常 `4455`）是三个不同端口。
2. 本教程以独立实例 **8002** 为例。桥接默认端口和 `vts.example.json` 都是 `8001`。如果目标实例监听 `8001`，把下面的 `$VtsPort` 改为 `8001` 即可。常用实例要继续真人面捕时，可另备一个仓库外的专用副本，用官方 [start_without_steam.bat](https://github.com/DenchiSoft/VTubeStudio/wiki/Starting-without-Steam) 启动，两个实例使用不同端口。只在目标窗口确认授权。换端口后记得同步修改运行目录中 `vts.json` 的 `port`。
3. 建议 VTS 固定 60 fps，检查 VSync 是否覆盖帧率设置。先停用会竞争的摄像头、手机面捕、麦克风口型和其他驱动插件。按需要关闭闲置的 NDI、虚拟摄像头和后期效果。
4. 打开 VTS 的模型参数设置，确认 `MouthOpen` 映射到了皮套实际控制开口的参数，常见名称为 `ParamMouthOpenY`。如果只想录本地对照，暂时不用启动 OBS。

## 2. 配对并探测

打开 PowerShell，**按版本任选一组**。第一次配对时在目标 VTS 窗口允许 `CueTori Stage Bridge`。已有有效令牌时直接执行探测，跳过 `pair`。

**便携版**

```powershell
$VtsPort = 8002
.\VTS.cmd pair --vts-port $VtsPort
.\VTS.cmd inspect --vts-port $VtsPort
```

**源码版**

```powershell
$VtsPort = 8002
npm.cmd run vts:pair -- --runtime-dir runtime --vts-port $VtsPort
npm.cmd run --silent vts:inspect -- --runtime-dir runtime --vts-port $VtsPort
```

配对完成后，运行目录里会有私有文件 `vts-token`。已有令牌不会被覆盖。令牌失效时先关闭桥接，将旧令牌移到仓库外的安全位置，核对端口后重新配对。不要发送令牌、备份、桌面档案或整个运行目录。

`inspect` 只查询已授权实例。看这四项就够了。

| 输出 | 怎么用 |
| --- | --- |
| `model.modelID` 和 `model.modelName` | 先确认实例和角色。探测中途换了模型，等加载完成后重新执行。 |
| `supportedInputs` 和 `missingInputs` | 表示 VTS 追踪输入与桥接所用参数的交集和缺项。即使列出了 `MouthOpen`，也要到 VTS 模型设置确认实际绑定。 |
| `expressions` | 记录文件名、激活状态和热键关联。`usedInHotkeys: null` 表示本次没有热键信息。已有热键时先检查是否会冲突。 |
| `suggestedProfile` | 复制这个字段的 **JSON 对象本身**，保留花括号，不要把整份报告存成配置。 |

探测不写入配置。详细查询仅用于核对热键，输出不包含热键 ID 或表情内部参数。协议见 [VTS 追踪输入](https://github.com/DenchiSoft/VTubeStudio#requesting-list-of-available-tracking-parameters)和[表情状态](https://github.com/DenchiSoft/VTubeStudio#requesting-current-expression-state-list)。

## 3. 保存配置并切换

将 `suggestedProfile` 存为 UTF-8 的 `vts.json`，和 `vts-token` 放在一起。便携版默认是 `data/runtime/vts.json`，源码版默认是 `runtime/vts.json`。请留意 Windows 隐藏扩展名导致的 `vts.json.txt`。探测报告含模型 ID、名称和表情文件名，发给他人前先脱敏。下面只展示结构，实际模型 ID 和端口以探测结果为准。

```json
{
  "model": "ReplaceWithModelID",
  "port": 8002,
  "bufferMs": 15,
  "expressions": {}
}
```

**从桌面切换**

便携版启动 `CueTori.exe`。源码版先运行 `npm.cmd run build`，再运行 `npm.cmd run desktop`。打开「皮套 → 渲染端」，选择「VTS 桥接」，确认切换并重启。在 VTS 页或「人设」页可切回原生。

- 切到 VTS 前检查配置、令牌、插件连接、当前模型和映射占用。预检不会申请新令牌、注入动作或激活表情。预检失败时保留原舞台。
- 如果预检时恰好换装、重载或卸载了皮套，请等目标皮套加载完成后再确认。插件响应超时时可稍后重试。提示无法连接时，先检查实例和端口。
- 切回原生舞台无需 VTS 在线。「上次角色」优先检查保存的角色，未保存过则使用配置里的 `modelUrl`。旧角色已移动或删除时，可选「配置默认」（已配置时显示），也可直接选「应声雀」。所选角色通过预检才会重启，选择仅用于本次启动，切换不会改写 `stage-state.json`。
- 应声雀和 PNG 无需 Core。Live2D 角色还要检查 Core 和适配器。缺组件时，在「人设」页点「检查和安装 Live2D 组件」，安装后直接重试切换。
- **重启会中断播报、断开直播间并结束本次队列。** 先保存修改，尽量在开播前切换。控制台启动的 BliveChat 需要重新启动。显式传入的 `--danmaku-source` 重启后优先于保存的弹幕源。
- 切换只对本次启动生效，不改写 `config.local.json`。预检和实际连接之间请勿换皮套或关闭 VTS。旧内核异常退出时会取消自动重启，请查看运行目录中的 `desktop-kernel.log`。
- 连接外部内核或使用浏览器控制台时不能代替内核重启。确认该实例可以停止后，再按所需模式启动。不要同时运行两套桥接控制同一实例。

**直接启动 VTS 模式**

先完成配对和配置，按版本选择一条。命令行启动没有正在运行的旧舞台可保留。

```powershell
# 便携版
.\CueTori.exe --renderer vts

# 源码版桌面，前端已构建
npm.cmd run desktop:vts -- --runtime-dir runtime

# 源码版仅启动内核
npm.cmd run dev -- --renderer vts --runtime-dir runtime
```

看到「动作注入已连接」后，检查 VTS 的眨眼和头部动作。音频就绪后试听一句带停顿的话，再试一次中途打断。若连接成功但角色不动，先看 VTS 的输入数值和模型绑定，再调下面的系数。

## 4. 按皮套标定

先留空 `expressions`，每次只改一个参数。修改 `vts.json` 后重启桥接所在的内核，使用同一句话做对照。配置不会在每帧重新读取。

### 绑定表情

把探测到的文件名按情绪填到 `expressions`。可选键为 `happy`、`sad`、`surprised`、`pout`、`angry`，不绑定 `neutral`。文件名必须是单层 `*.exp3.json`。没有合适表情的情绪直接省略。

- 先只加一个 `active: false` 的表情。检查它在讲话时是否锁住嘴型，再增加下一项。遇到闭嘴表情，优先换不覆盖开口参数的候选，或者移除该绑定。
- 不要把示例文件名直接套在其他模型上。被热键、外部插件或手动开启的表情可能阻止桥接启动。先核实归属，不要一键清除所有表情。
- VTS 的淡入和淡出共用激活时指定的时长。`fadeInSec` 同时影响两者。打断与退出会尽快请求释放，画面消退仍由 VTS 执行。旧预览版的 `fadeOutSec` 仅兼容读取，会提示已忽略。[VTS 官方表情接口](https://github.com/DenchiSoft/VTubeStudio#requesting-activation-or-deactivation-of-expressions)

### 调整连续参数

`bufferMs` 是额外的口型缓冲，允许 0–200 的整数，默认 15。嘴比声音早时小步调大，偏晚时调小。先核对 OBS 的音画偏移，避免两处同时补偿。

在原有 `vts.json` 中，把下面的 `mapping` 加到 `expressions` 同级。保留原来的 `model` 和 `port`，注意在前一个字段后加逗号。这个片段只调开口幅度、动态嘴角和表情过渡，其他值保留默认设置。完整字段见 [vts.example.json](vts.example.json)。

```json
{
  "mapping": {
    "mouthOpenScale": 1.15,
    "voicedCornerLift": true,
    "fadeInSec": 0.18
  }
}
```

| 字段 | 默认值 | 允许范围 | 常见现象与调整方向 |
| --- | --- | --- | --- |
| `mouthOpenScale` | `1` | `0.1 .. 3` | 张嘴过大或贴图穿帮时调小（如 `0.4`–`0.7`），张嘴偏小时调大 |
| `jawOpenScale` | `0.45` | `0 .. 2` | 模型支持 `JawOpen` 且下巴下沉过度时调小，或设为 `0` |
| `mouthSmileScale` | `0.5` | `0 .. 1` | 开心/难过时嘴角弯度过猛时调小（如 `0.35`–`0.4`） |
| `voicedCornerLift` | `false` | `true / false` | 开口说话时嘴角发僵或偏垂，可设为 `true` 随开口平滑抬升嘴角 |
| `gazeXScale` | `-0.6` | `-2 .. 2` | 视线左右看反时翻转正负号，幅度太小时增大绝对值（如 `-1`） |
| `gazeYScale` | `-0.7` | `-2 .. 2` | 视线上下看反时翻转正负号，幅度太小时增大绝对值（如 `-1`） |
| `eyeOpenScale` | `0.533` | `0.1 .. 2` | 平时半眯眼时略微调大（如 `0.65`–`0.8`），瞪眼过大时调小 |
| `browCenter` | `0.45` | `0 .. 1` | 平静状态下眉毛默认偏皱或偏挑时微调中心值（如 `0.5`） |
| `browScale` | `0.15` | `-1 .. 1` | 眉毛情绪起伏太弱时调大（如 `0.3`–`0.5`），反向时翻转正负号 |
| `cheekPuff` | `0.85` | `0 .. 1` | `pout` 鼓腮幅度过大时调小（如 `0.3`–`0.5`），不需要则设为 `0` |
| `fadeInSec` | `0.12` | `0 .. 2` | 过渡太生硬时略调大，打断后表情消退太慢时调小 |

## 5. 在 OBS 加入 Spout2

如果只想在 VTS 中看效果，可以跳过本节。Spout2 传透明画面，声音继续通过原声卡采集。字幕可使用 `http://127.0.0.1:8787/?mode=subtitle`，端口按实际配置修改。

1. 关闭 OBS，按 [Spout2 插件发布说明](https://github.com/Off-World-Live/obs-spout2-plugin/releases)选择适配版本。OBS 33 可用 1.15.0，OBS 32.x 使用 1.13.0。优先用对应安装器，手动安装时按该版本说明放置文件，两个版本的目录结构不同。
2. 让 VTS 和 OBS 使用同一张 GPU。在 VTS 中选择纯黑背景，启用 **Transparent in capture** 和 **Spout2**。先保持窗口可见。调整大小、位置和源分辨率后，打开 **Lock Model Position**，减少误拖动或缩放。[VTS 基本操作](https://github.com/DenchiSoft/VTubeStudio/wiki/Getting-Started)
3. 在 OBS 添加 **Spout2 Capture**。`Spout Senders` 选目标实例的实际发送端，常见名称为 `VTubeStudioSpout`。多开时以预览中的角色为准，API 端口无法推导发送端名称。`Composite mode` 选择 **Premultiplied Alpha**。
4. 先以 1:1 原始尺寸检查发丝、边缘和透明度。隐藏同角色的原生画面源，避免叠图。切回原生后再换回原画面源。桥接不操作 OBS 场景。

### 可选的 OBS 只读检查

启用 [OBS WebSocket 5](https://github.com/obsproject/obs-websocket/blob/master/docs/generated/protocol.md) 并保持认证。打开一个临时 PowerShell 窗口，按实际填写 **OBS 来源名称** 和 **Spout 发送端名称**。后者可省略，省略时检查默认值 `VTubeStudioSpout`。密码在提示框输入，不要写进命令历史或配置示例。

```powershell
$SourceName = '角色画面'
$SenderName = 'VTubeStudioSpout'
$ObsPort = 4455
$Password = Read-Host 'OBS WebSocket 密码' -AsSecureString
$PreviousPassword = $env:OBS_WEBSOCKET_PASSWORD
try {
    $env:OBS_WEBSOCKET_PASSWORD = [System.Net.NetworkCredential]::new('', $Password).Password
    # 便携版使用下一行。源码版请改用下面注释中的 npm 命令。
    .\VTS.cmd check --source $SourceName --sender $SenderName --port $ObsPort
    # npm.cmd run vts:check -- --source $SourceName --sender $SenderName --port $ObsPort
} finally {
    $env:OBS_WEBSOCKET_PASSWORD = $PreviousPassword
    $Password.Dispose()
    Remove-Variable Password, PreviousPassword
}
```

检查只连接本机，核对指定来源的类型、发送端在线状态、Alpha 模式、纹理尺寸和缩放。目标来源应在当前节目场景中直接启用且只有一份。嵌套场景、分组或有意缩放的布局可能不满足这些检查条件。工具不会自动修复场景，也无法替代预览画面和听音。

## 6. 常见问题

| 现象 | 先检查什么 |
| --- | --- |
| `connecting` / `offline` | 打开对应的 VTS 实例，核对插件 API 开关及实际端口。检查是否把 OBS 或内核端口填成了 VTS 端口。 |
| `auth` / 找不到令牌 | 确认是同一运行目录、同一实例。必要时退出桥接，把旧令牌移到安全位置，再重新配对。 |
| `model` | 在 VTS 加载原皮套，等桥接就绪后点「准备换模」。如果原皮套已不可用，先切回原生舞台，再从「VTS 桥接 → 管理皮套档案」识别目标皮套。 |
| `mapping` | 检查 `MouthOpen` 和表情文件名，确认目标表情没有被其他工具占用。先用空 `expressions` 缩小排查范围。 |
| `ready` 但不动嘴 | 检查是否真的有本地播放。再看 VTS 的输入值、模型参数映射、当前表情是否覆盖嘴型和其他追踪源。 |
| 画面发暗、模糊或缩放漂移 | 检查透明背景、预乘 Alpha、原始输出尺寸、OBS 缩放和 VTS 模型位置锁。不要同时开同一角色的两个画面源。 |
| `error` / 连接中断 | 查看当前运行目录的 `desktop-kernel.log`。托管桥接约每 4 秒重连，桥接子进程异常退出后内核约 10 秒重启它。 |
| 档案一直提示正在保存 | 请先关闭所有使用同一运行目录的桌面实例。备份运行目录，核对配置、档案和残留的临时文件，确认没有进程正在写入后再移走残留的 `vts-profiles.json.lock`。 |
| 提示释放未确认 | 到 VTS 核实嘴部与映射表情。只关闭确认由桥接遗留的表情，避免影响自己或其他插件的操作。 |

状态卡约每 3 秒读取一次 VTS 渲染帧率，偏离目标 60 fps 超过 5 时提示。该值无法证明 OBS 采集和桥接每秒都处理了相同帧数。

断线时，托管桥接只在同一进程内短暂记录已确认开启的表情。15 秒内重连且模型身份、加载时长和表情状态匹配时才继续处理。强杀、重载模型或丢失激活回执后不要假定表情一定已释放。

## 7. 让 AI 助手协助适配时

- 只提供已授权的配置字段和必要的脱敏探测结果。先确认模型许可对 AI、演示、直播和截图的限制。不要提供令牌、付费模型文件、贴图、参考音频、原始日志或完整运行目录。
- 先核对实例与端口，配对由本人在目标 VTS 窗口确认。不要让助手猜表情文件名、覆盖已有配置、自动授权或接管其他实例。
- 先用空表情映射检查眨眼和口型，再一次增加一个表情或修改一个 `mapping` 系数。用同一句话对照开口、停顿和打断，最后在 OBS 里检查透明度和音画同步。标定值只放在本机运行目录。
