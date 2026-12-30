# 本地插件与梗百科

[English plugin guide](PLUGIN-HOOKS.en.md) · [源码自检和三个独立示例](#从源码检查插件) · [版本兼容与七种授权](#v1-兼容表)

想验证自己改过的插件，可按[英文入门](PLUGIN-HOOKS.en.md#1-make-your-own-copy)在临时目录复制资料示例，再用[真实宿主](PLUGIN-HOOKS.en.md#4-ask-the-real-host-for-your-note)对照授权、撤权和恢复。原有示例测试只加载仓内清单。

## 直接试用

双击 `启动桌面.cmd`，打开「插件 → 梗百科」。首次启动时梗百科处于停用状态。可以先选好功能，再打开「启用梗百科」。内核只注册指定的内置入口，不扫描插件目录。

- **被动匹配**默认选中。梗百科运行后，调度器选中「为什么行波管很难过」时，面板的命中次数应增加。单独问「行波管的增益是多少」应增加未命中次数。插件不直接发言，模型自行决定怎样接话。没有配置模型密钥、尚未选中弹幕或正在回放时不会自动查词。
- **模型主动查询**默认关闭。打开后只授权 `lookup` 和 `example`。模型端须支持所选协议的流式函数调用，具体限制见[模型工具](#模型工具)。面板会提示本机配置或思考档的限制。提供工具时，即使模型直接回答，也要等首轮正文结束才开始播报。实际调用会多一次模型请求。
- 两项都关时，启用梗百科仍可通过「管理明细」维护和测试词库。

三项开关独立保存在 `<运行目录>/plugins-builtin.json`。切换功能时仅重启运行中的梗百科以更新握手授权。停止或停用时只保存选择。「停止」只影响本次运行，「停用」会保留功能选择并阻止下次自动启动。开关文件损坏时不会启动插件，面板会显示错误。

## 本地识图

Windows 上在「插件 → 本地识图」打开「启用窗口采集组件」，进入「窗口与识图」选择识图设备，刷新列表、选择游戏窗口，再点「开始识图」。首次默认停用，启用组件不会自动采集。只保存组件开关到运行目录的 `plugins-vision.json`，不保存设备、窗口或截图。离开面板后继续识图。换设备或窗口先停止再选，重启或关闭目标窗口后须重新选择。

CPU 和 GPU 模式在本机处理画面，摘要作为不可信资料发给当前回复模型。[云端看图](ASTRA.zh-CN.md#可选的游戏画面)在「路由 → Astra · 云端看图」单独开启，与本地识图共用采集组件。停止或重启插件也会停止云端采集。请避开含账号、聊天或其他敏感信息的窗口。采集只请求所选窗口的客户区，不回退到桌面。Windows 的 `PrintWindow` 可能无法读取独占全屏、受保护或硬件加速的游戏，也可能返回静止帧。窗口最小化、不可见或返回黑帧时清空缓存，恢复后等待新结果。停止识图释放模型显存。

需要内核 Python 可导入 Pillow，PATH 中有支持 Qwen3.5 多模态的 `llama-server.exe`。开发时验证过 llama.cpp b11033。将 [Qwen3.5-0.8B GGUF](https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/tree/6ab461498e2023f6e3c1baea90a8f0fe38ab64d0) 的 `Qwen3.5-0.8B-Q4_K_M.gguf` 和 `mmproj-F16.gguf` 放在项目根目录下的 `assets/vision/qwen3.5-0.8b/`。插件不会下载文件或切换到云端。

从旧版升级时，先停止识图，把 `.cache/vision-08b/` 中的这两个文件移到新目录，再重启识图插件，无需重新下载。

| 识图设备 | 按比例缩放上限 | 推理间隔 | 从采集起有效 |
| --- | --- | --- | --- |
| CPU（默认） | 384×216 | 至少 3 秒 | 4 秒 |
| GPU 独显 | 640×360 | 至少 1 秒 | 2 秒 |

CPU 使用低优先级 4 线程，语言模型和视觉投影都在 CPU 上运行。独显模式需要 CUDA 版 llama.cpp 和 `nvidia-smi.exe`，使用 CUDA0。启动前要求至少 1480 MiB 空闲显存，运行中低于 320 MiB 会停止识图。采样监控不能保证避免瞬时显存不足。

两档都优先让 Cosy 完成启动或故障恢复，Cosy 持续未就绪时 CPU 识图也会等待。合成期间暂停提交新图，已经在算的图允许完成。采集线程用缩略图变化判断切场景，细小 UI 变化可能漏检。检测到切场景就清空缓存并丢弃迟到结果。查询未命中就省略画面资料，不等推理。语音和画面同时命中时合占一条资料。

运行中服务退出、连接中断、响应截断、正文结构错误或响应超过 64 KiB会清空摘要，每次手动开始的会话最多按原设备自动重启一次。重启期间仍可停止。再次断连需要手动重新开始。主动停止、窗口关闭和显存保护不会触发自动重启。停止后要等采集和推理线程退出才能重新开始。目标窗口无响应导致长时间停在「正在停止」时，可以从插件面板重启本地识图。

## 本地语音识别

「插件 → 语音识别 → 麦克风与对话」使用独立 Python 进程。基础模型是 Vosk Small，按键对话和仅监听都可加装 SenseVoice Small INT8。首次默认停用。只保存启用状态到 `<运行目录>/plugins-voice.json`，不保存设备、引擎选择、采集会话或识别缓存。启用插件不会打开麦克风。重启后需要重新选设备并手动开始。

### 准备一次

在项目根目录用与内核相同版本的 Python 安装[可选依赖](../plugins/voice-input/requirements.txt)。下例使用项目虚拟环境的解释器，包单独放在 `dependencies/voice-input`。从 [Vosk 模型列表](https://alphacephei.com/vosk/models) 下载中文小模型，解压后检查 `assets/asr/vosk-model-small-cn-0.22/am/final.mdl`。插件运行时不联网下载。

```powershell
.venv/Scripts/python.exe -m pip install --target dependencies/voice-input -r plugins/voice-input/requirements.txt
Invoke-WebRequest https://alphacephei.com/vosk/models/vosk-model-small-cn-0.22.zip -OutFile "$env:TEMP/vosk-model-small-cn-0.22.zip"
Expand-Archive -LiteralPath "$env:TEMP/vosk-model-small-cn-0.22.zip" -DestinationPath assets/asr
```

### 可选安装 SenseVoice

先完成上面的基础安装，保留 Vosk Small 作为备选。以下命令使用项目音频环境已有的 NumPy，额外安装 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) 和本地 CPU 模型。请在插件停止时执行。

```powershell
.venv/Scripts/python.exe -m pip install --target dependencies/voice-input sherpa-onnx==2.0.4
if ($LASTEXITCODE) { throw 'sherpa-onnx 安装失败' }
$base = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models'
$package = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2'
$archive = Join-Path $env:TEMP $package
$model = 'assets/asr/sensevoice-small-int8'
Invoke-WebRequest "$base/$package" -OutFile $archive -ErrorAction Stop
if ((Get-FileHash $archive).Hash -ne '7D1EFA2138A65B0B488DF37F8B89E3D91A60676E416F515B952358D83DFD347E') { throw '模型包校验失败' }
New-Item -ItemType Directory -Force -Path $model | Out-Null
tar -xjf $archive -C $model --strip-components 1
if ($LASTEXITCODE) { throw '模型解压失败' }
$vad = New-TemporaryFile -ErrorAction Stop
try {
    Invoke-WebRequest "$base/silero_vad.onnx" -OutFile $vad.FullName -ErrorAction Stop
    if ((Get-FileHash -LiteralPath $vad.FullName -Algorithm SHA256 -ErrorAction Stop).Hash -ne '9E2449E1087496D8D4CABA907F23E0BD3F78D91FA552479BB9C23AC09CBB1FD6') {
        throw 'silero_vad.onnx 校验失败，请核对下载来源和版本。'
    }
    Copy-Item -LiteralPath $vad.FullName -Destination "$model/silero_vad.onnx" -ErrorAction Stop
} finally {
    Remove-Item -LiteralPath $vad.FullName -ErrorAction Stop
}
```

重启插件后进入详情页，等待模型加载。插件会校验该目录下的 `model.int8.onnx`、`tokens.txt` 和 `silero_vad.onnx`。可用时控制台两种模式默认选择 SenseVoice，可分别切到 Vosk Small。缺少依赖、文件损坏或版本不匹配时，面板会提示并保留 Vosk。采集期间不能切换引擎，识别失败不会把录音转交其他引擎重试。

### 使用与隐私

1. 正常启动新内核，使用默认内置插件或[组合加载](#自定义清单)。启用语音识别，进入「麦克风与对话」，等待模型加载。选定独立 WASAPI 麦克风，建议戴耳机。常见虚拟线、回环和立体声混音设备会按名称过滤，无法识别所有驱动别名。设备更换、权限或模型问题修复后，可单独重启插件。
2. **按键对话**。按住按钮或聚焦后按住空格，看到「正在采集」再说话。松开将本段定稿合成一条名为「主播」的普通聊天，沿用去重、冷却和调度，不能保证一定获选。按 Esc、窗口失焦、角色开始播放或按住超过 30 秒会取消本段。快捷键只在该按钮聚焦时生效。
   SenseVoice 在松键后先关闭麦克风，用 Silero VAD 和音量阈值过滤无语音片段。只裁去较长的首尾静音，保留句中停顿后整段识别。轻声或过短语音可能被过滤。Vosk Small 在采集时分段识别，松键后合并。松键后不再要求采集心跳，定稿超过 30 秒的结果会被丢弃。超时或回放避让不会强行中断已开始的原生推理，需等它返回后才能重新采集。
3. **仅监听**。点击「开始监听」后，切到诊断、队列或其他插件，收起面板或最小化桌面控制台，都会继续监听。启动监听的控制台顶部显示监听状态，可在这里或语音详情页点「停止监听」。普通观众事件获选时，内核通过 `context.provide` 读取已完成的定稿，不等待识别。监听不会触发主动回复。缓存最多 148 字，各段从采集结束起保留 15 秒。停止监听立即清空，已加入当前请求的文字无法撤回。
   - SenseVoice 用 Silero VAD 断句（阈值 0.65，最短语音 160 ms，静音 250 ms，前置最多 200 ms），连续语音检测约 8 秒后主动分段。每段完成立即更新，相隔不超过 1.2 秒时合并最近四段。后台单线程调度识别，最多另排两段，积压时丢弃最旧的待处理片段并在面板提示。
   - 监听会过滤低于 −55 dBFS、帧能量变化不足 6 dB 的片段，以及非常用单字。轻声、短答和持续长音可能漏识别，嘈杂环境下仍有误识别和延迟。可停止监听，切到 Vosk Small 流式识别，保留最近一句。
4. 角色播放期间和结束后约半秒丢弃新输入。仅监听模式保留麦克风连接，顶部显示「回放避让中」。仍需防止物理串音。按键对话在失焦、切页或隐藏时取消。刷新或关闭控制台、断开连接、停止或重启插件会结束采集，不会自动重开。插件约 3 秒未收到本会话心跳会关闭麦克风，普通浏览器冻结后台标签时也可能触发。长时间后台监听建议使用桌面控制台。

原始音频只在本地内存中处理。最近定稿在操作员页面短时显示。按键定稿按普通聊天处理，获授 `event.read` 或 `event.filter` 的外部插件可能在选题前收到文字。若这条聊天获选，获授 `context.provide` 的插件还可能收到选中的正文和标签。按键定稿也可能进入队列、对话记忆和当前模型请求。仅授 `stage.read` 不会收到这些输入事件。仅监听的定稿不发布为聊天，可能作为本轮资料发送给当前回复模型。处理敏感内容前请先停止监听。自动接话、系统全局热键及云端 ASR 暂未接入。

在已安装 Electron 的 Windows 开发环境中，设置 `VTUBER_TEST_VOICE_UI=1` 后运行 `node --import tsx --test tests/studio.test.ts`，可额外验证切页监听、顶部停止和按键取消。测试使用隐藏窗口和模拟插件，无需打开麦克风。

## 从源码检查插件

在干净的源码根目录使用 Node.js 22.12+（22.x）或 24.x。安装依赖后可离线运行下面的检查。在 Windows 上，下面的握手测试通过 PATH 查找 `python`（建议 3.11 或 3.12）来监督插件进程。正式内核使用配置中的 `python`，Windows 默认值为 `.venv/Scripts/python.exe`。无需直播配置、设备、模型或密钥。便携包[只携带指定内置插件](../server/runtimeFiles.mjs)，不含这组开发示例和检查工具。

```powershell
npm ci --ignore-scripts
node --import tsx tools/check-plugins.ts --plugins-config plugins/examples/hooks.json
node --import tsx tools/check-plugins.ts --plugins-config plugins/examples/hooks.json --with-builtin-plugins
```

**先查清单。** 把路径换成自己的加载清单，保留与预期启动方式一致的组合开关。工具复用[应用配置装配](../server/plugins/config.ts)，只用空临时目录，退出时移除。相对清单路径从源码根目录解析。默认使用应用的解释器设置（Windows 为 `.venv/Scripts/python.exe`，其他系统为 `python`）。工具不读 `config.local.json`。若已更改其中的 `python`，用检查工具的 `--python PATH` 传入相同值，便于核对随包输入的显式解释器。检查过程不会启动解释器或插件。

- 标准输出的 `configuration-only` 报告列出 API 版本、加载顺序、清单授权及已收窄的工具和管理动作。以上两次分别应看到 3 项、6 项，`errors` 为空。组合报告中内置项按首次使用的默认偏好显示。插件列表不代表已启用、已握手或模型可用。
- 退出码 0 表示配置检查通过。空清单和空授权都合法。路径错误、跳过某项、版本错误、越权或参数错误均非零退出。即使保留了其他合法项，也要检查 `errors` 和本机 stderr。分享日志前去掉路径和本机信息。
- 这一步不验证依赖可用性、现有运行目录中的开关与词库、实际收发或代码是否可信。只执行自己信任的本机代码。

**再验真实握手。** 这条命令只运行[三项源码示例](../plugins/examples/hooks.json)，使用独立临时目录、合成输入和本机模型替身。不会执行上一步传入的自定义清单。

```powershell
node --import tsx --test --test-name-pattern="^V1 examples" tests/plugin-host.test.ts
```

日志应有 `stage.snapshot` 和 `stage.event`。测试将 `!topic` 交给原输入窗口，只有普通聊天整句匹配才改写。选中问题后，模型请求的 `untrustedPluginData` 增加一条主题。停用改写后再发同样的聊天，正文保留原样且没有附加资料。旧的 [plugins.json](../plugins/examples/plugins.json) 会主动发问候，授权与此处不同。

### 单独试跑 JSONL

从下面任选一段，用 PowerShell 7 在源码根目录运行。每行是一帧宿主输入，首条 stdout 应为 `{"type":"ready","apiVersion":1}`。这些固定样本只用来检查插件代码，直接运行没有宿主的权限、时限或重启机制。

**[舞台订阅](../plugins/examples/stage-caption/index.mjs)** 只向 stderr 打印快照和字幕，适合合成样本。用于真实直播前先移除全文日志。

```powershell
@'
{"type":"hello","apiVersion":1,"id":"stage-caption","granted":["stage.read"]}
{"type":"stage.snapshot","seq":0,"events":[]}
{"type":"stage.event","seq":1,"event":{"type":"caption","turnId":"t1","emotion":"neutral","text":"Hello!"}}
'@ | node plugins/examples/stage-caption/index.mjs
```

**[单轮资料](../plugins/examples/topic-note/index.mjs)** 对 `c1` 返回一条 `Today's topic is the night sky.`，对 `c2` 返回空数组。无需另授事件读取权限。

```powershell
@'
{"type":"hello","apiVersion":1,"id":"topic-note","granted":["context.provide"]}
{"type":"context.request","requestId":"c1","text":"What is today's topic?","tags":["chat"]}
{"type":"context.request","requestId":"c2","text":"Hello","tags":["chat"]}
'@ | node plugins/examples/topic-note/index.mjs
```

**[聊天改写](../plugins/examples/chat-rewrite/index.mjs)** 对 `f1` 返回 `replace` 和 `What is today's topic?`，对 `f2` 返回 `pass`。这个示例只改普通聊天，授予过滤能力本身也允许读取和拦截付费事件。

```powershell
@'
{"type":"hello","apiVersion":1,"id":"chat-rewrite","granted":["event.filter"]}
{"type":"event.filter","requestId":"f1","event":{"source":"demo","id":"1","ts":1,"nickname":"Guest","text":"!topic","tags":["chat"],"intensity":0.2}}
{"type":"event.filter","requestId":"f2","event":{"source":"demo","id":"2","ts":2,"nickname":"Guest","text":"!topic","tags":["gift"],"intensity":0.2}}
'@ | node plugins/examples/chat-rewrite/index.mjs
```

要试自己的代码，复制其中一个示例目录，修改 `plugin.json` 中的 `id` 与 `permissions`，用新的独立清单只列这一个 `manifest` 和最小 `grant`。先静态检查，再按[自定义清单](#自定义清单)启动隔离实例。仅修改示例程序可在插件页重启，清单、授权或声明变化需重启内核。

## 自定义清单

启动新内核时选择一种加载方式。更换清单或修改授权后需要重启，连接已运行的内核不会重新加载。

| 启动参数 | 加载范围 |
|---|---|
| 不传插件参数 | 仅内置梗百科、语音和视觉，首次均停用 |
| `--plugins-config <文件>` | 仅指定清单，保留原有授权和停用记录 |
| `--plugins-config <文件> --with-builtin-plugins` | 内置插件在前，外部插件按清单顺序追加。保留各自的启用状态，无需复制内置声明 |

例如，保留内置插件并加载两个[源码示例](../plugins/examples/plugins.json)。请先检查清单，示例会向日志写入舞台事件，音频就绪后还会提交一条普通聊天。

```powershell
.\启动桌面.cmd --plugins-config plugins/examples/plugins.json --with-builtin-plugins
```

- 新开关适用于新启动的直播或录制内核，必须同时指定清单。回放、`--no-kernel`、离线试播和交互测试不接受该组合。桌面端发现端口已有内核时会提示关闭旧内核或使用空闲端口。
- 组合时 `meme-wiki`、`voice-input`、`vision-input` 由宿主保留，内置插件停用或配置出错也不让出 ID。清单中的同名项会报错并跳过。外部同 ID 保留首个有效项。外部清单不可读时仍加载内置插件。请在「插件」页检查错误和每项的实际授权。
- 请把加载清单和插件声明放在独立文件中。运行目录中的 `plugins-builtin.json`、`plugins-voice.json`、`plugins-vision.json` 和 `plugins-<路径哈希>.json` 用来保存偏好。启动时若发现偏好文件含有 `plugins` 字段，或同时含有 `apiVersion` 和 `entry`，宿主会报错并保留原文件。内置偏好冲突只跳过对应的内置插件，合法的外部清单仍可加载。外部停用记录冲突时，宿主会暂停加载该清单中的插件，避免误启用。移出冲突文件后请更新引用路径并重启内核。
- 内置插件各用原来的偏好。外部插件沿用清单实际路径对应的停用记录，原清单中对内置 ID 的停用仅在单独加载该清单时生效。组合不会给外部插件追加授权。不同清单里的相同 ID 会使用同一运行目录下的同一份插件数据，切换到不相关的程序时请换 ID 或运行目录。只运行你信任的本机代码。

单独加载清单时，原有 `plugins/meme-wiki/plugins.json` 授予被动匹配和管理权限，`plugins/meme-wiki/with-tools.json` 另授予两个模型工具。控制台不能扩大清单授权。同一运行目录下两种启动方式共用词库，各自保存开关。

若仅加载自定义清单并自行指定梗百科的权限，把下面这项加入 `plugins` 数组，修正相对路径。这里假定清单位于 `plugins/examples/`。

```json
{ "manifest": "../meme-wiki/plugin.json", "grant": ["context.provide", "admin.provide"] }
```

回放通过 `node tools/accept.mjs replay --input <文件> --speed 1 --plugins-config <清单> --runtime-dir <独立目录> --port <独立端口>` 启动。录制入口 `record --out <文件>` 也支持 `--plugins-config`。需要控制台时，再让桌面端用 `--no-kernel` 和同一目录、端口连接。直接给桌面端传录制或回放参数会在启动内核前报错。

## 维护词库

打开「插件 → meme-wiki → 管理明细」，启动插件后即可操作。两个内置清单都支持管理。只需自动补充资料时，可在自己的清单中只授予 `context.provide`。

- 「测试命中」对比自动上下文和模型工具的显式查询。测试直接查本地词库，不发送弹幕、不调用模型，也不增加直播命中计数。勾选「按 SC 匹配」可测试带价格的「醒目留言」前缀。
- 输入标题、别名、释义或例句检索，按页查看结果。新增或编辑后点「保存并热生效」。删除需要在词条行再次确认，至少保留一条。插件先校验完整词库，再原子替换用户文件并切换内存索引。校验或写盘失败时继续使用原索引。
- [内置词库](../plugins/meme-wiki/entries.json)只读。首次成功编辑后，完整用户词库保存在 `<运行目录>/plugins/meme-wiki/entries.json`，默认运行目录为 `runtime`。同一个运行目录下的两种清单共用它。换用另一个 `--runtime-dir` 会得到独立词库。已有用户文件优先，升级内置词库不会自动合并或覆盖用户文件。
- 升级旧版前先备份改过的内置文件。尚未更新内置文件时，第一次保存会沿用当前内容。已有旧版备份时，停插件后把备份复制到上述用户路径，再启动插件核对条数。若目标已有数据，先另存并人工合并。文件损坏时插件会启动失败，请修复或恢复备份。
- 多人编辑时，插件会核对列表返回的词条版本。缺少版本或词条已变更会返回 `stale_entry`。请先复制草稿，再取消编辑、重新检索，核对最新内容后重试。旧版控制台需同步升级。其他词条的改动不影响当前草稿。
- 通过 `entries.lock` 排他写入，锁内再核对载入时的文件内容。Windows 下由系统在最后一个句柄关闭时释放新锁，强制退出也适用。遇到 `write_busy` 请稍后重试。旧版或其他平台遗留的锁不会自动清除，确认使用此目录的插件全部停止后再移走锁。遇到 `version_conflict` 请重启插件，核实最新内容再编辑。手工改文件前请先停插件。

示例中的 `matchTitle` 默认开启。容易误判的普通名词可以关闭整句标题匹配，只留含有梗意的别名。显式工具查询可以从原话中找出标题或别名。例如「行波管是什么梗」可以查到词条，自动补充仍然忽略普通的技术提问。SC 只在查词时去掉「醒目留言」和价格前缀，保留原始事件。

```json
{
  "title": "行波管",
  "matchTitle": false,
  "aliases": ["行波管很难过", "行波管很難過"],
  "meaning": "Traveling-Wave Tube 的缩写 TWT 看起来像一张流泪的脸。",
  "example": "它连英文名都在哭，T、W、T。"
}
```

- 标题最多 32 个 UTF-16 单元，释义和例句分别最多 100。每条至少一个别名，归一化后长 2 到 64。归一化后不同词条的标题或别名互相冲突（含标题与别名重名），或字段无效会阻止该插件启动。内核日志显示出错序号。
- 加载时构建前缀树。统一全半角和大小写，处理引号、书名号、括号、冒号等标点和空白，英文检查词边界。繁简、谐音和变体用显式别名。查询同一起点取最长匹配，按出现顺序去重，自动补充最多两条梗义。仅对普通弹幕和 SC 查词。
- 直播查询只读内存。无需联网、向量库或第二个分类模型。只有 `example` 工具会向模型返回例句。没有匹配时，本轮用户消息不含插件资料字段。
- `matchTitle: false` 时，别名归一化后也不能等于本条标题。控制字符会清除，空白保留分词作用。分号和长破折号也按标点处理。

| 梗百科操作 | `payload` | 成功时的 `data` |
| --- | --- | --- |
| `list` | 可选 `query`、`page`、`pageSize`。页码和页长须为正安全整数，默认第 1 页，每页 25 条，最多 50 条 | `total`、`filtered`、`page`、`pageSize`、`items`，每条附带 `revision` |
| `upsert` | 新增时传完整 `entry`。编辑时另传原词条的 `originalTitle` 和列表返回的 `revision` | `total` 和保存后的 `entry` |
| `delete` | `title` 和列表返回的 `revision` 均须精确匹配 | `total` |
| `test` | `text` 最多 512 个 UTF-16 单元，可选布尔值 `sc` | 实际查询的 `query`、自动命中 `autoHits`、显式命中 `explicitHits` |

为满足 64 KiB 回包上限，`list` 根据库中较大词条的 UTF-8 字节数统一缩小页长。翻页使用响应中的 `pageSize`。仅当 `test` 的预览回包过大时，命中项会返回 `aliases: []` 和 `aliasesOmitted: true`。编辑时从 `list` 取完整词条。保存会检查下次编辑时连同原标题和版本号能否放入 32 KiB 请求。

## 协议与授权

### V1 兼容表

| 检查点 | 兼容条件 | 不满足时 |
| --- | --- | --- |
| 加载声明 | `apiVersion` 为数字 `1`，插件 ID 满足 `^[a-z0-9][a-z0-9_-]{0,47}$`，入口是声明目录内的相对文件。只使用[已有协议](../contracts/plugin.ts) | 缺版本、字符串版本、未知版本、冲突 ID 或授权超出声明时跳过该项，不尝试降级 |
| 启动握手 | 宿主先发 `hello`，含 `apiVersion`、`id`、`granted` 及按授权出现的 `tools`、`adminActions`。插件回同版本 `ready`，之后才发请求或通知 | 3 秒未就绪、回错版本、重复就绪、握手前发业务帧或 stdout 关闭都会撤下该进程。连续失败最多自动重启 3 次，就绪稳定 30 秒后恢复额度 |
| 直播与录制 | 旧清单按原方式加载。新开组合选项才追加外部项。运行时以当前进程的 `hello` 和就绪状态为准 | 停止仅影响本次，停用在保存成功后生效。重启后旧回包不能满足新请求 |
| 回放 | 只加载显式清单，可收舞台及输入只读通知 | 不接受组合开关，不发过滤、资料和工具请求。已获授权的合法聊天提交返回 `replay_read_only` |

加载清单、插件声明及梗词库可使用带 BOM 的 UTF-8 JSON。通信沿用 `apiVersion: 1` 和 UTF-8 JSONL。子进程在 `hello` 后 3 秒内回 `{"type":"ready","apiVersion":1}`。日志只写 stderr。每条插件输出上限 8 KiB，授予 `admin.provide` 后该进程的单帧上限为 64 KiB。授权取自清单的 `grant`，必须是插件 `permissions` 的子集。只加载可信本机程序，协议授权不能限制其操作系统文件或网络权限。

清单中的每个插件项只接受 `manifest`、`grant`、`interpreter`、`tools` 和 `adminActions`。未知字段、重复或未知的工具名或管理操作会导致该项被跳过，插件页显示错误。清单中的 `manifest` 相对清单解析，入口相对插件声明所在目录解析。解释器请用绝对路径或 PATH 命令，内核启动进程时以插件目录为工作目录，解释器不会按清单目录补全。插件须保持 stdout 打开，意外 EOF 会撤下该进程的能力并进入有限重试。

`voice-input` 和 `vision-input` 保留给随包输入。显式清单请引用随包的 [语音声明](../plugins/voice-input/plugin.json)或[视觉声明](../plugins/vision-input/plugin.json)，`grant` 列出对应声明的全部 `permissions`。可省略 `adminActions` 和 `interpreter`，此时使用随包管理动作和内核配置的 Python。若指定，须与完整动作列表和内核 Python 命令一致。替换入口、缺少保护或冒用保留 ID 会导致该项被跳过。显式清单仍单独保存停用记录。两个输入都只读短时缓存，不接收观众正文或标签。语音避让取自设备的起播和结束确认，与舞台订阅无关。

输入过滤在按到达顺序取用时核对授权。资料和模型工具在同批请求完成时核对。停用、重启、撤权或进程退出后，旧结果不参与裁决，仍有效的同批回复继续生效。已发送的内容无法追回。

内核给每个插件进程设置 `VTUBER_PLUGIN_DATA_DIR`，值为 `<运行目录>/plugins/<插件 ID>` 的绝对路径。插件按需创建目录。这个约定不会限制进程的系统权限，仍应只加载可信代码。独立运行梗百科且未指定该变量时只能查询。

Windows 下，内核用配置的 `python` 启动[监督进程](../workers/plugin-job.py)，每代插件各占一个 [Job Object](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)。监督进程只使用标准库。清单中的 `interpreter` 仍决定插件用哪个可执行文件，面板显示该入口进程的 PID。插件直接使用原来的 JSONL 管道。Python 预检失败或无法加入 Job 时，不启动未受监督的插件。

若插件使用标准 CPython 虚拟环境，监督进程会将 `Scripts/python.exe` 与基础安装的启动器逐字节比对。匹配时直接启动解释器并保留虚拟环境，避免中间进程持有 stdout。自定义启动器仍按清单运行。中间进程或派生进程持有管道时，宿主要等最后一个写端关闭才能收到 EOF。

停止、停用和重启先关闭标准输入，给插件 2 秒自行收尾。入口退出、超时强停或内核连接断开后，同一个 Job 内的后代进程也会终止，包括分离运行的 helper。请在入口退出前完成必要的保存。需要独立常驻的服务请另行管理。其他平台仍沿用原有进程关闭方式。

| 授权 | 允许收发的字段与作用 | 边界与失败结果 |
| --- | --- | --- |
| `stage.read` | `stage.snapshot` 给出 `seq, events`，增量 `stage.event` 给出 `seq, event`。事件含 `turnId` 与字幕文字、情绪、起播或结束时间等对应字段。无需回包 | 就绪发快照，待发队列满 32 帧时用新快照重同步。`turn_end` 也可能来自打断，不能据此确认正文已播、计分或结算 |
| `event.read` | `event.received.event` 仅含 `source, id, ts, nickname, text, tags, intensity`。SC ID 为摘要。无观众 UID、平台原包或记忆 | 按事件 ID 去重后提供过滤前的原文，跳过自己提交的聊天。同时获授 `event.filter` 时，过滤请求可能先于只读通知到达。积压 64 条时丢新通知。收到通知不保证入选 |
| `chat.publish` | 插件给出 `requestId, messageId, viewerId, nickname, text`。宿主生成 `plugin:<id>` 归属，收到 `chat.result` 时，回执包含同一 `requestId` 和 `ok`，失败带 `error` | `forbidden`、`invalid_chat` 或 `replay_read_only`。成功只表示已交给普通输入入口。停用不撤销已提交聊天。`chat.audio_ready` 只通知音频就绪 |
| `event.filter` | 请求自带同一事件投影，也能看见自己发出的聊天。回 `event.result` 的 `action` 为 `pass`、`drop` 或带 `text` 的 `replace` | 40 ms。可拦截付费事件。只接受普通聊天的正文改写，重新清洗和分类。缺票不拦截，其他插件的合法拦截仍有效 |
| `context.provide` | `context.request` 自带选中事件的 `text, tags`。回 `context.result.entries`，只向当轮请求附加不可信资料 | 40 ms。缺失视为空。无需再授 `event.read`。已放入请求的资料不能追回 |
| `tool.provide` | `tool.call` 仅发本地工具名 `name` 和校验后的 `arguments`，回 `tool.result.text` | 单次 150 ms，缺失报告不可用。模型配置可能禁用工具，至多提供 16 个，每轮最多一批、4 次调用 |
| `admin.provide` | 操作员路由只派发获准的 `admin.call` 动作 `action` 和可选 `payload`，`admin.result` 返回 `ok` 和数据或错误 | 未授权返回 403，忙时 429。通常等待 2000 ms，`astraFrames` 请求预算为 120 ms。已派发后断连或 504 时结果未知，先核对再决定是否重试 |

`event.filter` 和 `context.provide` 独立授予，都能看到各自的输入，不依赖 `event.read`。随包输入的 `voice.playback` 和 `vision.pause` 只用于语音避让和视觉暂停。内置视觉的 `astraFrames` 不对操作员开放。订阅舞台或声明相同管理视图都不能取得这些内部接线。

`chat.publish` 的三个 ID 均为 1–96 个 ASCII 字母、数字、点、下划线或连字符。昵称与正文分别最多 128、1024 个 UTF-16 单元，宿主还会清洗并限制长度。

`requestId` 非法，或回执队列已积压 64 帧时继续提交，宿主会终止当前插件进程。此前已受理的聊天也可能收不到回执，请勿因缺少回执就换用新 `messageId` 重发。下例第一行为插件提交，第二行为宿主回执。

```jsonl
{"type":"chat.publish","requestId":"send1","messageId":"m1","viewerId":"v1","nickname":"Guest","text":"Hello!"}
{"type":"chat.result","requestId":"send1","ok":true}
```

**回包限长分两步。** 改写正文、每条补充资料、工具结果分别最多 1024、320、2048 个 UTF-16 单元，超限时整份对应结果无效。有效输入再清洗，分别最多保留 256、160、1024 个 Unicode 码点。

对过滤、资料、工具和管理调用，宿主生成 `requestId`，回包必须带同一个 ID 和正确的结果类型。每个进程最多同时挂起 32 个请求。有效回包与超时回调以先处理者为准。计时器因主进程繁忙推迟时，仍接收先处理的有效回包，耗时按实际值记录。超时、队列满、退出、停用或重启时，缺失的过滤决定按放行处理，缺失的上下文按空处理，工具返回不可用。迟到、重复、跨进程或类型不符的回复无法完成其他请求。切断轮次会取消等待，已经发送给子进程的操作无法回滚，工具宜做只读查询。

### 操作员管理接口

操作员可通过 `GET /plugins` 查看运行状态。内置梗百科（`meme-wiki`）、语音识别（`voice-input`）和视觉输入（`vision-input`）都带有 `builtin: true`。

梗百科的被动匹配和主动查询分别对应 `granted` 中的 `context.provide` 和 `tool.provide`。可选的 `toolBlock` 说明本机模型配置为何无法使用工具。向 `POST /plugins` 发送 `{"id":"meme-wiki","action":"enableContext"}` 可设置被动匹配，另支持 `disableContext`、`enableTools`、`disableTools`。这四个操作仅适用于梗百科，对语音识别或自定义清单项使用时返回 403。

在插件声明的 `permissions` 中加入 `admin.provide`，并定义 `manifest.admin`。例如，下面是梗百科声明的相关字段。

```json
{
  "permissions": ["context.provide", "tool.provide", "admin.provide"],
  "admin": { "ui": "meme-wiki", "actions": ["list", "upsert", "delete", "test"] }
}
```

`actions` 必须包含 1 到 16 个不重复的操作名。操作名和可选的 `ui` 都是 1 到 96 位 ASCII 字母、数字、点、下划线或连字符。`ui` 只选择控制台内置的 React 视图，未注册时显示通用详情。插件不能提供 HTML、脚本、iframe 或组件地址，界面按纯文本展示插件字符串。

授予管理权限后，默认开放声明的所有操作。加载清单的 `adminActions` 可收窄到非空、无重复的子集。以下配置仅允许检索和试匹配。

```json
{ "manifest": "plugin.json", "grant": ["context.provide", "admin.provide"], "adminActions": ["list", "test"] }
```

未授权时不能配置 `adminActions`，状态和握手均省略管理字段。授权后，`GET /plugins` 的 `admin.actions` 和 `hello.adminActions` 只列出实际授权。管理操作不进入模型工具、直播钩子或公开舞台事件。下面两组调用分别展示成功和业务失败。

```jsonl
{"type":"hello","apiVersion":1,"id":"meme-wiki","granted":["context.provide","admin.provide"],"adminActions":["list","test"]}
{"type":"ready","apiVersion":1}
{"type":"admin.call","requestId":"a1","action":"test","payload":{"text":"无匹配示例"}}
{"type":"admin.result","requestId":"a1","ok":true,"data":{"query":"无匹配示例","autoHits":[],"explicitHits":[]}}
{"type":"admin.call","requestId":"a2","action":"test","payload":{"text":42}}
{"type":"admin.result","requestId":"a2","ok":false,"code":"invalid_payload","error":"请求参数无效"}
```

`POST /plugins/admin` 使用与 `/plugins` 相同的操作员会话。JSON 请求体最多 32768 字节，只接受 `id`、`action` 和可选的 `payload`，例如 `{"id":"meme-wiki","action":"list","payload":{"query":"行波管","page":1,"pageSize":25}}`。有效回复返回 HTTP 200，去掉 JSONL 的 `type` 和 `requestId`。成功为 `{"ok":true,"data":...}`，可省略 `data`。业务失败返回 `ok:false` 和清洗后最多 256 个字符的 `error`，可带符合操作名格式的 `code`。

400 表示参数错误，403 表示会话无效或未授权，404 表示插件不存在，405 表示方法错误，409 表示插件未就绪或正在切换状态，413 表示请求过大，503 表示正在关闭。

每个进程最多并发 32 个请求，其中管理调用最多占 4 个。达到任一上限时，新管理请求返回 429，未发给插件，可稍后重试。请求超时、回包无效或进程中途退出返回 504。梗词库另限制同时在写或排队的操作合计最多 4 个。

客户端断连时，内核撤销尚未派发的管理请求。已派发的调用继续占用名额，正常停机会等到插件回包、原有的 2000 ms 期限届满或进程退出。遇到 504、断连或插件重启提示时，写入可能已经生效。请先复制草稿，重新检索词条，再决定是否重试。

### 事件入口

Web、BliveChat、插件弹幕和外部输入共用输入清洗与去重。过滤发生在窗口聚合、优先级计算和候选选择之前。只读通知和过滤请求看到同一份原始规范化事件，订阅者不会收到自己提交的弹幕通知。字段见 [PluginEvent](../contracts/plugin.ts)。不含观众 UID、平台原包或凭据。回放期间保留只读通知，禁用改写、插件发弹幕、外部输入、上下文注入和工具。插件只接收握手成功后的新事件。

```jsonl
{"type":"event.filter","requestId":"r1","event":{"id":"bilibili:1:42","source":"bilibili","ts":1790000000000,"nickname":"观众","text":"下回一定","tags":["chat"],"intensity":0.2}}
{"type":"event.result","requestId":"r1","action":"replace","text":"下次一定"}
```

- `action` 为 `pass` 或 `drop` 时省略 `text`。多个插件并行，任意拦截优先，否则采用清单顺序中首个有效改写。普通弹幕重走清洗和 @、关键词分类，不能改 ID、来源、昵称或付费信息。礼物、SC 和上舰只接受放行或拦截。
- 礼物事件的首个 `tags` 标签区分付费情况。`gift` 表示按来源规则判定为付费的礼物（B 站金瓜子金额大于零，V2 来源的计费单位获准且金额为正），`free_gift` 表示其余已受理的礼物。两者在操作台都显示为礼物。
- 过滤并发，按到达顺序提交，等待也计入原有窗口预算。某个插件的 32 个请求名额已满时，该次请求不派发，按缺票处理，其他插件的有效结果照常生效。
- 等待超过 64 条且队首仍未完成时，宿主立即检查已收到的合法回包。只要有同一进程仍获授权的 `drop` 就拦截，否则用原文，不提前采用改写。随后取消剩余等待，迟到的回包不能改变结果。已完成的项照常裁决。撤回、清空和关停直接移除对应等待项。过滤属于尽力而为，内容安全规则仍由内核执行。
- `event.read` 跳过本插件发布的聊天，`event.filter` 仍对其生效。两种事件中的 SC ID 都是原 ID 的 SHA-256 十六进制摘要，只供关联。撤回会取消还在等待的过滤请求及尚未写出的过滤帧，已发送的数据和只读通知无法收回。

### 请求前补充资料

```jsonl
{"type":"context.request","requestId":"r2","text":"下次一定","tags":["chat"]}
{"type":"context.result","requestId":"r2","entries":["下次一定｜笑着把承诺推到下一次。"]}
```

普通资料插件收到选中事件的正文和标签。随包语音、视觉输入只查询短时缓存，收到的正文和标签均为空。选中语音插件自己发布的聊天时，宿主跳过对它的查询。

每个插件可返回 0 到 3 条字符串，清洗后每条最多 160 个字符。普通资料按插件加载顺序汇总。语音和视觉各取第一条有效结果。有视觉资料时，宿主将画面描述截到 70 字以内，与可用的语音资料合成一条，插在前两条普通资料之后，普通资料不足两条时追加到末尾。只有语音资料时直接追加到末尾。最后按首次出现去重，取前三条。因此已有三条不同的普通资料时，单独追加的语音资料不会进入本轮请求。

资料写入最后一条用户消息的 `untrustedPluginData`，不修改系统人设，不直接写入历史、摘要、画像、字幕或语音。模型实际说出的内容仍按原有规则处理。暖场、预览、记忆摘要不会发起此查询。

### 模型工具

**使用 [Astra](ASTRA.zh-CN.md#插件资料与调用权限) 时，模型主动查询不生效，降级到备用模型也一样。** 梗百科仍可通过「被动匹配」附上词条。若要让支持工具的原回复模型主动查词，先关闭 Astra 并重启内核，再检查插件授权和思考档。

[示例声明](../plugins/meme-wiki/plugin.json)定义 `lookup` 和 `example`。每个插件可声明 1 到 8 个具名工具，各有描述和不超过 8 个必填参数。支持 `string`、有限 `number` 和 `boolean`，不接受多余字段或类型转换。字符串最多 512 个 UTF-16 单元。工具名和参数名以英文字母开头，后续允许字母、数字、下划线、连字符，最多 48 位且不能含双下划线。

```json
{ "manifest": "plugin.json", "grant": ["tool.provide"], "tools": ["lookup"] }
```

清单的 `tools` 可缩小授权范围，省略时授予插件声明的全部工具。握手 `hello.tools` 列出实际授权名。模型侧名称为 `插件ID__工具名`，总长不超过 64。每轮按清单顺序最多提供 16 个已就绪工具。插件收到本地名称和校验后的参数。

```jsonl
{"type":"tool.call","requestId":"r3","name":"lookup","arguments":{"query":"行波管"}}
{"type":"tool.result","requestId":"r3","text":"TWT 看起来像一张哭脸。"}
```

直播使用 Chat Completions 时，DeepSeek、通用网关和 Luna 仅在思考档为 `disabled` 时提供工具。启用「长问题自动升至 low 档」后，触发升档的轮次会跳过工具。`minimal` 始终省略工具。Hydrogen 各档都可用工具，首个调用须携带 `extra_content.google.thought_signature`。内核只向本轮模型续答回传签名，缺失时在执行任何插件前结束该轮并报错。

内核为本轮内置人设加上查询授权，保留自定义人设。自定义人设若禁止查词，需自行决定是否放开。使用 Chat Completions 时，首轮调用和结束标记（包括 `stop`）都必须来自真实的 `choices` 帧。

原生 Responses 和 Anthropic Messages 在各思考档都可使用工具，沿用插件清单的授权范围。工具只在首轮完整结束后执行。

- Responses 在 `response.completed` 核对 `function_call` 和参数分片，按原顺序把输出项（含加密推理项）和 `function_call_output` 放入下一次请求，续答省略工具。
- Anthropic 在 `message_delta` 给出 `tool_use` 且收到 `message_stop` 后才执行。原样保留本轮签名和加密内容块，全部 `tool_result` 放入同一条用户消息。续答保留声明并设置 `tool_choice.type=none`。
- 签名与加密内容仅在本轮续答中回传，不进入语音、字幕或长期记忆。

每轮最多 4 个调用。Chat Completions 建议每个分片都带 `index`。省略下标时，可分帧用新 ID 发起调用，用已有 ID 续传，显式指定的下标优先保留。已有多个调用时，缺少下标和 ID 的续片无法判明归属，整批拒绝执行。

只有零参数工具接受空白参数串并转为 `{}`。内核验证白名单后并行调用。结果清洗后每项上限 1024 字符，按调用 ID 关联结果。第二次请求禁止再次调用工具。两次使用量合计，工具参数与返回包不直接送给 TTS。打断、SC 撤回和工具进程更换不会把旧调用转给新进程。

提供工具时，首轮正文暂存至多 8192 个 UTF-16 单元。收到 `stop` 后一次性交给字幕和语音，无需等用量统计。若收到 `tool_calls`，前言只随工具调用发给续答模型，不播报也不写入历史。续答逐段输出。

首轮截断（例如 `length`）时不播放暂存文字。Chat Completions 工具选择结束后最多再等 4 秒接收 SSE 用量和错误，尾包超时或收到错误就终止续答。150 ms 是单次插件调用的等待上限。

撤回 SC、删除引用的对话或画像、改写引用的摘要时，内核会取消仍可能复用旧内容的请求，包括普通对话的网络重试、工具续答和相关的后台摘要。来源不明的摘要按可能相关处理。若本轮选中的是另一条未播出的付费事件，它会按原队列规则重新排队，用清理后的上下文发起新请求。撤回选中事件本身或手动打断时不重排。已发往模型的请求无法撤回。

续答重新计时，发送上限 4 秒，发出后等首个有效增量最多 8 秒。工具参数和暂存正文能刷新 4 秒空闲计时，但不算可见首字。整轮仍共用 30 秒预算，扣除下游背压。`stages.request` 只计到首次发出请求，后续工具调用和续答等待不覆盖它。

## 外部输入

### 外部普通聊天

[Twitch 单频道只读适配器](TWITCH.md#twitch-普通聊天)独立启动，复用下方 V1 入口，无需启用插件。

每个 V1 来源对应一个逻辑频道。同一来源应复用稳定的 `viewerId` 和 `messageId`，不同频道请各自配置来源和口令。切换 B 站房间不会重置外部聊天或插件聊天的身份。插件与 HTTP 来源即使同名也彼此隔离。

`POST /v1/events` 复用本地内核端口。未配置来源或使用 `--input` 时返回 404。可以在启动内核的 PowerShell 会话设置以下变量。不要把真实口令写入仓库、插件清单或聊天内容。

```powershell
$token = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:VTUBER_EVENT_TOKENS = @{ demo = $token } | ConvertTo-Json -Compress
.\启动桌面.cmd --plugins-config plugins/meme-wiki/plugins.json
```

调用端使用同一来源密钥。示例假定当前会话已有 `$token`，内核端口为 8787。

```powershell
$event = @{
  schemaVersion = 1
  source = 'demo'
  type = 'chat'
  ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  payload = @{
    messageId = [guid]::NewGuid().ToString()
    viewerId = 'viewer-1'
    nickname = '测试观众'
    text = '为什么行波管很难过'
  }
} | ConvertTo-Json -Compress
Invoke-WebRequest -Method Post -Uri 'http://127.0.0.1:8787/v1/events' -Headers @{ Authorization = "Bearer $token" } -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($event))
```

### V2 普通聊天

在启动内核的 PowerShell 中配置单独的 V2 口令表和来源绑定。可以同时配置不同的 V1 来源。已有内核不会热加载新变量，须先停投、排空并退出原内核。每个来源名固定对应一个平台和频道，换频道请另取名。口令只交给对应的发送端。

```powershell
$tokenV2 = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:VTUBER_EVENT_TOKENS_V2 = @{ 'studio-a' = $tokenV2 } | ConvertTo-Json -Compress
$env:VTUBER_EVENT_SOURCES_V2 = ConvertTo-Json -Compress -InputObject @(
  @{ source = 'studio-a'; room = '123456'; grants = @('chat.publish'); maxPriority = 1 }
)
.\启动桌面.cmd
```

两个 V2 变量按来源一一匹配。绑定必须是数组，每项有上面四个必填字段，可选[礼物](#v2-结构化礼物)的 `paidUnits`。`room` 只接受一个 ID 字符串。`grants` 是 `chat.publish`、`gift.publish` 和 [`message.revoke.own`](#v2-普通聊天撤回) 的无重复子集，用 `[]` 明确拒绝全部。两版同名或共用密钥、重复绑定、缺项及未知配置会阻止启动。未配置的版本和回放中的两个版本均返回 404。

下面的本机测试沿用同一口令，假定端口为 8787。发送前确认该实例允许播报测试消息。实际适配器用原始平台消息号作 `eventId`，保留前导零和大整数的原串。使用原始 Unix 毫秒，不因重试而刷新。

```powershell
$eventV2 = @{
  schemaVersion = 2
  source = 'studio-a'
  roomId = '123456'
  type = 'chat'
  eventId = 'm-7'
  ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  payload = @{ viewerId = '42'; nickname = 'Alex'; text = '今天玩什么？' }
} | ConvertTo-Json -Compress
Invoke-WebRequest -Method Post -Uri 'http://127.0.0.1:8787/v2/events' -Headers @{ Authorization = "Bearer $tokenV2" } -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($eventV2))
```

- 请求体须为 UTF-8 编码的 JSON，严格使用示例字段。非法 UTF-8 返回 400，不消耗准入名额，也不会写入去重记录。`source` 和 `roomId` 必须匹配本版本口令的绑定。房间、事件和观众 ID 用相同字符集。昵称和正文原始上限为 128、1024 个 UTF-16 码元，清洗后昵称非空，正文含文字或数字。没有 `payload.messageId`，不接受自报标签、优先级或认证状态。此示例只授聊天。
- `maxPriority` 是 0–5 的整数上限。聊天按清洗后标签取最高值，普通 0、关键词 1、提及 2。上限不授予额外权限。越限原文在通知插件前返回 403。既有插件仍按授权读取、过滤和提供资料。过滤器提出的越限改写会被忽略，后续合法提案仍可采用，有效拦截优先。
- 迁移时保留同源观众身份。V1 消息键为 `external:<来源>::<原号>`，V2 为 `external:<来源>:v2:` 加 `JSON.stringify([roomId,"message",eventId])` 的 UTF-8 SHA-256 小写十六进制摘要。两版不会互相去重或迁移撤回。切换或回退时按原消息号保留消费位置，已受理和结果未知的消息禁止跨版重投。无法划界时只接明确的新消息。

### V2 结构化礼物

沿用 `POST /v2/events` 和上文的口令表。以下为合成样例。把原来的来源绑定替换为下方数组，先重启内核，再用同一来源的 Bearer 发送单个 JSON 对象。发送可能触发真实播报和模型请求。只授礼物时，去掉 `chat.publish` 即可。

```json
[{"source":"studio-a","room":"123456","grants":["chat.publish","gift.publish"],"maxPriority":3,"paidUnits":["bits"]}]
```

```json
{"schemaVersion":2,"source":"studio-a","roomId":"123456","type":"gift","eventId":"g-9","ts":1790000000020,"payload":{"viewerId":"42","nickname":"Alex","giftId":"0","giftName":"Star","quantity":2,"value":{"unit":"bits","amount":10},"messageId":"m-7"}}
```

- **先核对来源和权限。** `gift.publish` 只授权外部来源，插件清单不能申请。未授权的 V2 礼物返回 403。V1 礼物和删除、两版的会员和付费留言返回 422。聊天和礼物共用来源上限，升到 3 也会允许同源聊天及插件改写命中关键词和 @。如果需要更低的聊天上限，请保留原配置。
- **再核对载荷。** 仅 `messageId` 和整个 `value` 可以省略。各 ID 使用下节的标识符格式。`giftId` 表示品种，保留前导零。同一品种的数量必须可相加。昵称和礼物名原始长度分别最多 128 和 256 个 UTF-16 码元，清洗后分别保留至多 32 和 80 个码点且不能为空。关联的 `messageId` 不参与礼物身份和结算。不要把附言额外转发成聊天。
- **按本笔增量定级。** `quantity` 是正整数，`amount` 是本笔最小单位总数，允许零，不再乘数量。两者均为不带符号、小数点或指数的十进制 JSON 整数，最多 `9007199254740991`。提供 `value` 就必须同时提供 `unit` 和 `amount`。单位匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`，不转换大小写。非法字段或数值返回 400。
- **由本机确定可计费单位。** `paidUnits` 缺省为空，最多 16 个不同的合法单位，非空时须授予礼物权限。单位获准且金额为正才进入付费等级 3，若上限不足则返回 403。缺价、零金额或合法但未获准的单位按免费等级 0 处理。授权仅表示信任该来源的判断，无法证明实际付款。金额与单位不参与合并和排序。两类礼物都可由获准的过滤器拦截，均不可改写。
- **保留稳定身份。** 礼物键与聊天使用同一前缀，摘要输入为 `[roomId,"gift",eventId]`。免费和付费共用这个键。`eventId` 必须标识来源和房间内的一笔新增量。重连或多个订阅收到同一笔时只投一次。累计量要在适配器中换算成确定的增量。价格未定先不发，已经投递的礼物不得补价、换号或另投 V1。重启、轮换口令或改权时须保留消费位置，无法划界只接确定的新笔。
- **共用原窗口。** 付费礼物按来源、房间、观众和品种合并，每组最多 64 笔。重投不增加数量或延长有效期。付费在途键保留到终态，短期去重缓存无法代替来源的重投控制。免费礼物按普通候选处理。这里的 `bits` 仅为单位示例，现有 Twitch 读取器仍限 V1 普通聊天。

### V2 普通聊天撤回

仅给可信适配器添加独立的 `message.revoke.own`。插件、操作员和 V1 凭据不能代授。沿用上节的礼物配置时，在原有两项授权上增加撤回权。

```json
[{"source":"studio-a","room":"123456","grants":["chat.publish","gift.publish","message.revoke.own"],"maxPriority":3,"paidUnits":["bits"]}]
```

取消 `gift.publish` 时一并移除 `paidUnits`。也可只保留 `message.revoke.own` 并设 `maxPriority: 0`，此时仍允许新增撤回目标。

使用同一 V2 口令向 `POST /v2/events` 逐条发送。读取完响应体后，只按 HTTP 状态码判断结果。撤回回执通常为空，内核启动期间的 `503` 可能带有 JSON 状态信息。

```json
{"schemaVersion":2,"source":"studio-a","roomId":"123456","type":"message_delete","eventId":"d-9","ts":1730000000000,"payload":{"targetMessageId":"m-7"}}
```

- `eventId` 是删除通知号。唯一目标是认证来源、绑定房间和原聊天的 `eventId`，原样放入 `targetMessageId`，区分大小写和前导零。两种号均为 1–96 位标识符。批量删除拆成单个目标，分别确认。重复通知、换通知号或丢响应后复查同一目标都不重复清理。不能附带内部键、目标类型或观众号，不能撤回同号礼物、插件或其他来源的聊天。
- 入口允许先删后到。只对已发出、投递中或结果未知的聊天发删除，确定没有发过的在适配器拦截。删除不经过插件过滤和聊天限流。撤回会使直接引用失效，来源不明的共享摘要可能整份清空。已播声音和已发出的模型请求无法收回。
- 首次 `202` 表示本进程已执行撤回，保存待确认。空闲时从首次变更起合并 500 ms，之后按原目标退避复查。仍为 `202` 就保留，只有 `200` 才确认该标记已保存。复查不会触发写入、延长留存、更新受理时间或计数。持续写入失败时查看记忆告警，恢复存储后须等新的完整快照或已有排空流程。禁止用其他目标的成功代替确认。
- 每来源最多 50 个待首次保存目标，超出回 `429`。全局共 2,048 格，空位加已保存可淘汰记录不足两格时回 `503`，为内置 SC 保留最后一格。满额仍可复查留存中的目标。标记被淘汰后再投按新目标处理。
- 发送前保留可恢复的原请求。`429`、`503` 和断连都不能丢未决目标。未决队列满时暂停该来源并保留消费位置。字段、授权或版本错误时停投核对，禁止转发到 V1。重启先补删再发新消息。未保存的记录在崩溃后可能丢失，补删前旧档可能已触发摘要。换权、停用或降级前先停投、排空并确认，旧版本不能执行标记时保持来源停用。

### 两版共用的限制与诊断

每个来源独立密钥，不能与操作员会话互换。两版合计最多 32 个来源，名称匹配 `^[a-z0-9][a-z0-9_-]{0,47}$`。密钥为 32 到 128 位 ASCII 字母、数字、下划线或连字符。请求体最多 64 KiB，字段严格按示例，消息与观众 ID 为 1 到 96 位 ASCII 字母、数字、下划线、点或连字符。来源与本地插件分开去重和建档。聊天和礼物的 202 表示已交给输入处理，仍可能去重、被过滤或未入选。错误包括 400 格式、403 凭据、来源或权限不符、413 过大、415 内容类型、422 不支持的事件、429 超额、503 正在关闭或撤回容量不足。

为给内置输入留出过滤容量，所有 V1 与 V2 来源的聊天和礼物合计最多同时占用 16 个名额，单来源 8 个，同一来源内单观众 2 个。每次受理在交给输入处理后单独计时 100 ms，到时逐笔释放。服务繁忙时释放可能推迟。不同连接共用额度，未加载过滤插件时同样生效。已交给输入的重复消息也占名额。

聊天与礼物收到 `429` 或关停 `503` 表示本次没有交给输入处理，不触发去重、过滤或排队，也不会延长占用。适配器应限制积压，丢弃过时聊天。仅在明确收到这两种状态时，才可在期限内退避并用原 ID 和原载荷有界重试。断连、超时或丢响应时只记录，不补投。可在已认证的 `/metrics` 查看 `external.<来源>.accepted` 和 `external.<来源>.limited`。新增撤回计入受理，撤回的 `429` 也计入限流。聊天和礼物的额度只约束外部输入突发，其他输入或工具也会占用共享资源。

在操作台「诊断」查看「外部输入」。已启用指本机为该来源配置了接入口令。适配器停用后仍会列出，在线状态未知。两个版本都未启用时显示未启用。共用队列的轮数包含各输入，不能据此判断某个来源的积压。

仅操作员的 `/metrics?diagnostics=1` 提供 `externalSources`。每行按认证来源分别保留最近一次受理和最近一次拒绝的本机时间，拒绝另附 HTTP 状态码。重启清空。凭据无效或错版本不记入任何来源，已认证但来源不符的 `403` 归给凭据绑定方。来源 ID 会用于显示和计数，请勿填入密钥或个人信息。

## 排查与验证

插件卡显示获准工具及本次内核启动后的命中、未命中、超时次数。已认证的 `/metrics` 提供 `plugin.<id>.context.request.ms`、`plugin.<id>.event.filter.ms`、`plugin.<id>.tool.call.ms` 和 `plugin.<id>.admin.call.ms` 的分位数，另有 `.timeout`、`.busy`、`.invalid` 和 `reply.unmatched` 等计数。

延迟统计只采计有效回包和超时。尝试改写付费事件或把普通弹幕改成空文本时，`plugin.<id>.event.filter.ignored` 增加。切换面板或收起控制台会暂停插件状态轮询，已发出的操作仍会等到响应或超时，回到插件页可查看失败提示。

```powershell
npm run check
node --import tsx --test tests/plugin-host.test.ts tests/plugin-hooks.test.ts tests/llm.test.ts tests/turn-tools.test.ts
```

测试使用本机插件子进程与模拟流式模型服务，不消费线上模型额度。
