# CueTori 安装与运行指南

[项目首页](../README.md) · [第一次开口](QUICKSTART.zh-CN.md) · [开发与故障排查](DIAGNOSTICS.zh-CN.md) · [插件](PLUGIN-HOOKS.zh-CN.md)

所有命令从项目根目录执行。`assets/` 存放本机模型和音频，`dependencies/` 存放外部源码和 CUDA，`runtime/` 存放运行状态。打开真实直播间前，先在独立端口和运行目录中做测试。

## 更名与兼容性

项目已更名为 **CueTori**，根 npm 包名为 `cuetori`。无需重命名本机目录、迁移配置或重新注册计划任务。

| 已有设置 | 升级后继续使用 |
| --- | --- |
| 启动方式 | `启动桌面.cmd`、`npm run desktop` 和原有 CLI 参数。前端工作区仍叫 `live2d-vtuber-stage`，也可以用 `--workspace web`。 |
| 本机数据 | `config.local.json`、`.env`、`VTUBER_*` 环境变量和原来的 `runtime/`。指定过 `--config` 或 `--runtime-dir` 时继续传原路径。 |
| OBS 与窗口脚本 | 浏览器源 URL 不变。Electron 原生窗口标题仍为「Live2D 舞台」「Live2D 控制台」「Live2D 字幕」。 |
| 内核探测与自启动 | `/health` 的 `service` 仍为 `local-live2d-vtuber`，Windows 计划任务默认名仍为 `Local-Live2D-VTuber`。 |

## 环境准备

第一次安装请先按[快速入门](QUICKSTART.zh-CN.md)完成语音试听。下列步骤用于准备完整直播环境，也适用于已有项目。Windows 下使用 Node.js 22.12 及以上的 22.x 或 24.x，Python 推荐 3.11 或 3.12。版本与来源见[第三方说明](../THIRD_PARTY.md)。

```powershell
# 已完成快速入门可跳过下面两条命令
npm ci
python -m venv .venv
if (-not (Test-Path -LiteralPath config.local.json)) {
    Copy-Item -LiteralPath config.example.json -Destination config.local.json
}

# 连接直播间时安装完整依赖，包含音频包。需要 Git。
.venv/Scripts/python -m pip install -r workers/requirements.txt
.venv/Scripts/python -m pip check
```

**已有直播环境也要重新运行上面的完整依赖安装和检查命令。** 请从仓库根目录执行。普通安装和设备锁文件都使用[本地构建配置](../workers/blivedm-compat/pyproject.toml)。安装时需要连接 GitHub 和 PyPI，Git 会将固定版本的 `blivedm` 检出到临时目录。构建出的 `1.1.7+vtb.1` 使用更新的 Brotli、aiohttp 和 yarl。可以用 `.venv/Scripts/python -m pip show blivedm Brotli aiohttp yarl` 核对版本。只做离线语音时可跳过这一步。

**桌面端单独准备 Electron。** `npm ci` 安装的 Electron 44.9.1 包可能还没有桌面程序。需要桌面时，在联网准备阶段手动执行 `node -p "require('electron')"`，这条命令会在程序缺失时下载并解压，成功后返回可执行文件路径。只检查本机文件可用 `Test-Path -LiteralPath node_modules/electron/dist/electron.exe -PathType Leaf`。启动脚本发现缺件会报错退出，不会下载。

Windows 下省略 `python` 时使用项目根目录的 `.venv/Scripts/python.exe`，与示例一致。已有配置若仍写着 `"python": "python"`，内核会按 PATH 查找解释器。请核对配置所指的环境是否装有对应模块。项目不会自动切换解释器。

需要复现设备和弹幕环境时，在独立虚拟环境中用 `python -m pip install -r workers/requirements.lock.txt` 恢复。旧版 `workers/cosy-requirements.lock.txt` 仅供追溯历史 Python 环境，当前原生 Worker 无需安装这份依赖。

### 模型导入

开发模式（内核 `--dev` 配合 Vite）优先使用 `web/public/models/<id>`，整个模型目录不存在时才回退到 `web/dist/models/<id>`。同名目录的贴图和表情映射不会跨目录混用。源码正式模式从 `web/dist` 读取角色模型，导入角色后需重新构建。运行时组件独立安装，无需重新构建。

内置应声雀和自备 PNG 角色都可以[跳过 Live2D 组件](REHEARSAL.zh-CN.md#在真实舞台上使用应声雀)。使用 Live2D 模型时，先按常规方式构建前端并启动程序，再到控制台「皮套 → Live2D 组件」完成以下操作。

1. 阅读并确认授权协议，点击「安装 Framework 和适配器」。内核通过 jsDelivr 下载 pixi-live2d-display 0.5.0-beta 内含 Framework 的 Cubism 4 构建，核对固定 SHA-256 后安装。
2. 从 [Live2D 官网](https://www.live2d.com/zh-CHS/sdk/download/web/)阅读条款并下载 Cubism SDK for Web。拖入原始 ZIP 或点击选择，确认来源后程序仅提取 Core。ZIP 上限 128 MiB，Core 上限 8 MiB。脚本会在舞台页面执行，浏览器版舞台与操作员控制台可能共用同一页面。文件结构、API 特征和 CRC 检查无法证明来源。勿导入第三方 ZIP。
3. 组件写入项目的 `dependencies/live2d/`，不进入源码包。重启程序并刷新已打开的 OBS 浏览器源。便携版请参照[便携版说明](PORTABLE.zh-CN.md#可选的-live2d-舞台)。

另行准备一份有权使用的角色目录，根目录应有且仅有一个 `.model3.json`。模型目录只提供 JSON、MOC3、PNG、JPEG 和 WebP 资源。部署脚本跳过随附的网页和脚本，将模型复制到 `web/public`，移除副本里的 Idle 动作组，并将 `modelUrl` 合并到本机配置。可用 `--license <路径>` 一并复制 Core 许可文件。

```powershell
node tools/prepare-assets.mjs --model-dir "D:/Characters/Example"
npm run build
```

单独使用 `--model-dir` 时仅验证文件和引用，不执行 Core，也不生成参数类型。需要离线校验 moc3、读取参数或按参数自动匹配扩展表情时，追加 `--core "D:/SDK/Core/live2dcubismcore.min.js"`。该选项或旧版 `--ref` 会在导入模型时在 Node 中执行指定的脚本，请只使用可信文件。旧版 `web/public/live2dcubismcore.min.js` 仍可用，控制台安装的 Core 优先。

同一项目一次只能运行一个导入任务。工具在 `.prepare-assets-lock/` 准备候选副本，需为模型和回滚文件预留空间。建议在开播前导入。若提示“导入期间模型目录已变化”，先核对已保存的本地文件，等编辑器写入完成后重试。若异常退出后仍提示占用，先确认没有导入进程，再检查该目录的 `old/` 和 `old-*` 备份，核对模型、清单和 `config.local.json` 的指向。恢复一致后将残留目录移出项目再重试，勿直接删除备份。

请用源文件的完整名称引用模型资源，避免使用 Windows 8.3 短文件名。需要自定义表情时，可在导入时追加 `--emotion-map <文件路径>`。参考[示例映射](../configs/emotions.extended.example.json)，按自己的角色实际参数调整。

### 构建原生语音程序

首次构建请按[快速入门中的源码准备步骤](QUICKSTART.zh-CN.md#准备编译环境和源码)下载指定版本。下方列出升级和重新构建时需要核对的选项。

从源码编译时需要 Git、MSVC x64 C++ 构建工具和 Windows SDK。将[固定版本](../THIRD_PARTY.md)的 cosyvoice.cpp、GGML、CUDA 12.8 分别放入 `dependencies/cosyvoice-cpp`、`dependencies/cosy-ggml`、`dependencies/cuda-12.8`。使用 Git 检出 cosyvoice.cpp 时还要初始化 PCRE2 子模块。请使用独立的干净目录。原生库构建会先校验再应用[停止同步](../workers/patches/cosyvoice-stop-sync.patch)、[重复采样修正](../workers/patches/cosyvoice-sampler.patch)、[流式静音过滤后补足语音](../workers/patches/cosyvoice-stream-fill.patch)和[逐句清空文本缓冲区](../workers/patches/cosyvoice-speech-text.patch)四份补丁，已应用的会跳过。已有旧版防重复改动时，仅在匹配[升级补丁](../workers/patches/cosyvoice-sampler-upgrade.patch)后继续。

省略 `-CudaArch` 时，`build-cosy-native.ps1` 和 `build-candidate.ps1` 用 `nvidia-smi` 自动探测本机计算能力。探测失败、检测到不同架构的多张卡，或为另一台机器编译时，请按[目标显卡](https://developer.nvidia.com/cuda/gpus)手动指定，例如在原生库构建命令末尾加 `-CudaArch 89`。
常见 GeForce RTX 30 系用 `86`，40 系用 `89`，50 系用 `120`。此参数只决定编译目标，运行时选卡用 `cosyBackend`。

采样、静音过滤和逐句清空文本缓冲区的修正在 `cosyvoice.dll`，CUDA 预热在 Worker EXE，升级时两者都需重新构建。支持相关算子的 CUDA 后端会在 `ready` 前预热多种宽度的 Flash Attention 和 2–16 列的矩阵乘法，减少新长度的首句等待和播放中断音。缓存未填满时启动会更慢。开播前先等语音就绪，首声延迟从收到消息起算。

三个构建脚本会在写入补丁或编译前，分别列出当前目标缺少的工具和文件。原生库检查 Git、源码、PCRE2 和 CUDA，Worker 检查头文件和导入库，回环程序无需 Cosy 或 CUDA。脚本不会安装依赖或更改系统设置。

```powershell
.venv/Scripts/python -m pip install -r workers/requirements-build.txt
git -C dependencies/cosyvoice-cpp submodule update --init -- vendor/pcre2
powershell -NoProfile -File tools/build-cosy-native.ps1
powershell -NoProfile -File tools/build-cosy-worker.ps1

# 仅在需要 Windows 进程回环或审计录制时构建
powershell -NoProfile -File tools/build-loopback.ps1
```

在 Git 检出中直接构建时，Worker 默认记录当前 `HEAD` 和实际源码摘要。无 `.git` 的独立副本需要同时指定 `-SourceRepository` 和 `-SourceRevision`，可先用 `-VerifySourceOnly` 检查。详见[独立构建步骤](PORTABLE-BUILD.zh-CN.md#在独立目录构建-cosy-worker)。

原生语音仅支持 CosyVoice3，`ttsEngine` 填 `cosy`。采样率从 24 kHz 转为 48 kHz 后送往输出设备。

### 准备语音权重和参考音色

首次安装见[下载权重和提取音色](QUICKSTART.zh-CN.md#准备语音权重和参考音色)。替换已有配置时，请分别核对以下文件。

- `ttsModel` 和 `ttsSha256` 必须对应同一版权重。省略两项时使用示例中的公开 F16 权重和哈希。旧版 `Cosy3-F16-F32HiFT.gguf` 的哈希不同，请先核对来源。`ttsSha256` 去掉首尾空白后必须是 64 个十六进制字符，大小写均可，不能留空。
- `cosyPrompt` 指向兼容的 CosyVoice3 `prompt_speech` GGUF。示例路径为 `assets/tts/cosy/reference.gguf`。更换前先备份原音色，使用新录音时请确认已取得语音合成授权。

更换后先做[预检与试听](QUICKSTART.zh-CN.md#预检与试听)，无需导入角色。确认语音正常后，再按下方步骤检查舞台。

## 配置与启动

主配置、BliveChat 桥接配置和 `.env` 请保存为 UTF-8，带或不带 BOM 均可。

省略 `--config` 时，内核和桌面端先读 `config.local.json`，文件不存在才使用内置默认值。显式指定的路径必须存在，包括 `--config config.local.json`。

显存紧张时先关闭占用显存的其他程序，检查模型能否加载。低功耗卡先用默认值跑一段长句，每次只改 `config.local.json` 中的一项并重启复测。
- `adaptive` 模式下若开头断音，可将 `cosyFirstBufferSeconds` 从 `0.5` 试调到 `0.8`，上限为 `cosyBufferSeconds`。首声可能变慢，增加缓冲无法解决显存不足。
- 若合成持续跟不上播放，可将 `cosyDiffusionSteps` 从 `10` 试降到 `8`，用相同音色和台词对比耗时与音质。音质下降或速度无改善就恢复默认值。

1. 修改 `config.local.json`，核对 `python`、`ttsExecutable`、`device`，以及[上一步准备的模型和音色](#准备语音权重和参考音色)对应的 `ttsModel`、`ttsSha256` 与 `cosyPrompt`。
2. 按需填写 `room`、`mentions`、`keywords`、`modelUrl`、`llmUrl` 和 `llmModel`。`mentions` 和 `keywords` 会忽略空字符串及纯空白项。模型协议和凭据见下方的模型接口配置。Web 弹幕使用房间号与登录凭据。通过本机环境变量或项目根目录的 `.env` 提供凭据，已有环境变量优先。网页端不提供密钥输入框。

```env
# 在本机填写需要的值。未接入相关服务时留空。
DEEPSEEK_API_KEY=
BILI_COOKIE=
```

`.env` 每行写一个 `KEY=value`，也支持 `export KEY=value`。空白后的 `#` 开始行尾注释，`abc#123` 中的 `#` 会保留。值里包含空格加 `#` 时，请用单引号或双引号包住整个值。无法识别的赋值行会跳过，日志只提示行号。

本机的 `.env`、配置、房间会话和操作员入口请勿公开。准备好资产后，先做本地预检，再选择桌面双窗或独立内核。

```powershell
node tools/accept.mjs doctor --config config.local.json --stage
.\启动桌面.cmd
# 或仅启动内核
powershell -NoProfile -File tools/start.ps1
```

**模型接口配置**

切换供应商时，核对完整的 `llmUrl` 和密钥来源，再重启内核。以下示例只替换配置中对应的字段。密钥值放在环境变量或本机 `.env`，`llmKeyEnv` 只填变量名。

```json
{
  "llmDialect": "openai",
  "llmUrl": "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
  "llmModel": "gemini-4-hydrogen",
  "llmKeyEnv": "GEMINI_API_KEY"
}
```

使用 Luna 的 Chat Completions 接口时改用 `https://api.openai.com/v1/chat/completions`、`gpt-6-luna` 和 `OPENAI_API_KEY`。原生协议示例见下方。

| `llmDialect` | `llmProfile` | 请求行为 |
| --- | --- | --- |
| `deepseek`（默认） | 留空 | 关闭思考时传采样参数，开启时传 DeepSeek 思考档位 |
| `openai` | `generic` | 通用网关，发送采样参数和 `stream_options.include_usage`，省略思考参数 |
| `openai` | `minimal` | 省略采样、思考、工具和 `stream_options`，适合拒绝可选参数的网关 |
| `openai` | `hydrogen` | `disabled` 映射到 `low`，`max` 映射到 `xhigh`，其他档原样传递 |
| `openai` | `luna` | `disabled` 映射到 `none`，其他档原样传递，仅 `none` 时提供工具 |
| `responses` | 省略 | [OpenAI Responses](https://developers.openai.com/api/docs/guides/function-calling)，流式文本，`store: false` |
| `anthropic` | 省略 | [Anthropic Messages](https://platform.claude.com/docs/en/build-with-claude/streaming)，使用 `x-api-key` 和版本 `2026-10-21` |

使用 `openai` 时，完整模型名 `gemini-4-hydrogen` 和 `gpt-6-luna` 自动选择对应规则，其他名称默认走 `generic`。网关用了别名时可显式指定 `llmProfile`。摘要沿用模型接口，按控制台的 `disabled` 档映射。Hydrogen 和 Luna 均省略采样参数。Hydrogen 的 `disabled` 和 `low` 实际请求相同，比较延迟时请合并看待。

切换到原生协议时，删除旧的 `llmProfile`，同时填写完整的 `llmUrl` 和 `llmModel`。以下两段任选其一，替换本机配置中的模型字段。两种协议都支持单轮插件查询和续答，暂只接入文本。

```json
{
  "llmDialect": "responses",
  "llmUrl": "https://api.openai.com/v1/responses",
  "llmModel": "gpt-6.1-terra",
  "llmKeyEnv": "OPENAI_API_KEY"
}
```

```json
{
  "llmDialect": "anthropic",
  "llmUrl": "https://api.anthropic.com/v1/messages",
  "llmModel": "claude-sonnet-5-5",
  "llmKeyEnv": "ANTHROPIC_API_KEY"
}
```

- Responses 的 `disabled` 在 `gpt-6-luna` 和 `gpt-6.1-terra` 上发送 `none`，在 `gpt-6.2-sol` 和 `gpt-6.3-astra` 上发送 `low`。其他模型在该档使用服务端默认值。其余档位直接传给 `reasoning.effort`。
- [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) 区分 `xhigh` 和 `max`。`luna` 配置和 [Responses](https://developers.openai.com/api/reference/resources/responses/methods/create) 原样发送 `max`，`hydrogen` 将其映射为 `xhigh`。使用其他模型或中转时，请先确认端点接受的档位。
- Anthropic 选用支持 `output_config.effort` 的模型。`disabled` 使用 `low` 并沿用模型自身的思考开关，仍可能产生思考。其余档位开启自适应思考，要求模型支持所选档位。默认请求上限为 4096 个输出 token，验收试跑有更小上限时沿用试跑预算。
- `llmKeyEnv` 只接受 `DEEPSEEK_API_KEY`、`LLM_API_KEY`、`GEMINI_API_KEY`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`。省略时，DeepSeek 和 `generic` 沿用 `DEEPSEEK_API_KEY`。上述两个原生官方地址默认使用各自示例中的变量，其他配置使用 `LLM_API_KEY`。缺少指定密钥时不会尝试其他变量。切换网关时务必同步修改密钥来源，避免转发已有密钥。

**实验性回复模型**。[Astra](ASTRA.zh-CN.md) 由内核接管弹幕回复，默认关闭。可单独用于文字对话。只有在控制台另行选窗并开始云端看图，才会向 OpenAI 发送游戏画面。

启动后终端会打印一次性操作员入口（`runtime/operator-token`）。打开后会清除地址栏片段，并将换到的会话保存在当前浏览器的内核 origin 下。同一浏览器重开操作台时可复用会话，内核重启后用新入口重新登录。内核仅监听 `127.0.0.1`。

控制台的「复盘」可标记高光、查看最近 6 场统计并导出时间线。未手动开始时，首条有效输入或首次暖场会触发记录，正常退出内核会自动结算。对齐 OBS 录制和管理本地存档的方法见[直播复盘与高光](DIAGNOSTICS.zh-CN.md#直播复盘与高光)。

操作台的「诊断」页可按轮查看最近 100 轮首声耗时、各阶段样本数和 P50/P95，也可检查语音进程、设备、弹幕、记忆写入与舞台状态。首声时间来自设备预计起播回报。OBS 数量仅表示页面连接，首帧需另验。详见[诊断页读法](DIAGNOSTICS.zh-CN.md#如何读诊断页)。

`启动桌面.cmd` 在托管启动前预检 `--config`（默认 `config.local.json`）。`--playground` 和 `--no-kernel` 跳过这次预检，后者进入桌面程序后仍会读取连接配置。若仍含 `ttsEngine: "vox"` 或 `ttsDspEnabled: true`，会直接提示并退出。其他已移除的 Vox/DSP 遗留字段会被忽略。

内核、桌面、`accept.mjs` 的 `dev`、`record`、`replay`、`tts` 以及 `prepare-assets.mjs` 的带值参数都支持 `--参数 值` 和 `--参数=值`。未知、重复或缺值的参数会报错。`--input` 只用于回放，不能和直播源或 `--record` 同用。导入表情映射时须同时指定 `--model-dir`。

`--port` 只接受 1–65535 的十进制数字。录制或回放路径如以单横线开头且后面还有字符，请写成 `--out=-file.jsonl` 或 `--input=-file.jsonl`。用 Electron 调试时把运行时开关写在入口前，例如 `electron --remote-debugging-port=18981 desktop/main.mjs --demo`。端口前的等号不能换成空格，否则 Electron 会把数字当作入口。

TTS worker 按 `LIVE2D_CUDA_BIN` 环境变量、`cudaBin` 配置项、项目内 `dependencies/cuda-12.8/bin` 的顺序选择 CUDA DLL 目录。三者均不存在时，Windows 依次检查 `CUDA_PATH_V12_8`、`ProgramFiles` 下的 NVIDIA CUDA 12.8 默认安装位置和 `CUDA_PATH` 的 `bin` 子目录。空白路径会跳过。便携版和离线检查只接受本地实际目录，源码版直接启动的内核仍支持开发环境中的 CUDA 目录联接。`NODE_EXE` 可指定桌面托管内核和 `tools/start.ps1` 使用的 Node 可执行文件。

基础音色 `cosyPrompt` 的说话方式由 `cosyPromptMode` 控制。源码示例和旧配置缺省使用 `"original"`，不附加语言指令。用外语参考音播中文时可选 `"mandarin"`，重启后试听。便携版首次向导预选普通话引导，保存时写入实际试听的模式。该设置不覆盖 `cosyVoices` 的音色或情绪指令。参考音的授权与获取见[月读酱参考音](PORTABLE.zh-CN.md#月读酱参考音)。

`config.example.json` 用 `danmakuSource: "web"` 启动 Web 弹幕输入，使用身份码时改为 `"blivechat"` 并设置 `blivechatConfig`。`ttsEmotionGainDb` 按情绪覆盖默认增益，允许 −12 到 +12 dB。`cosyVoices` 默认留空，添加音色时可填写 `{"id":"custom","prompt":"assets/voices/custom/prompt.gguf","instruction":"请用自然口语说话。"}`。每个 ID 须唯一且与 `voiceId` 不同，`prompt` 指向本地参考文件。

### 回复词表

在控制台「队列 → AI 回复关键词过滤」选择是否启用基础词表。开关默认关闭，保存在当前运行目录的 `settings.json`（`basicReplyFilter`），从下一轮生效。词表状态以当前连接的内核为准。新版默认人设会提示模型避免恶意复读、现实攻击和立场动员。升级只替换旧版原样默认人设，已自定义的人设请自行检查。

要增加自己的短语，退出程序后在所用配置文件顶层填写以下字段，保存并重启。示例只演示匹配，换成适合直播间的具体短语。

```json
{
  "blockedWords": ["一起去刷屏", "去围攻他"],
  "blockedWordsFile": ""
}
```

也可将 `blockedWordsFile` 设为 UTF-8 文本文件的绝对路径，每行一条，空行和以 `#` 开头的行会被忽略。两处词表在启动时合并去重。文件路径非空却无法读取时，启动会报错。关闭基础词表不影响这两项。要完全停用，关闭开关并清空这两项后重启。

启用回复词表后，如果某句只合成了部分音频，系统无法确定实际读到了哪个字，会停止本轮后续合成，保留字幕并标记播放未完成。整句没有产生音频时，后一句仍与前一个出音段的末尾一起检查。关闭所有词表后，单句合成失败仍允许继续播报后面的句子。

过滤复用本地流式检查，无额外模型请求。命中时如果还未输出字幕，会尝试用 `blockedReply` 转场。已有输出时会打断，播出的内容无法收回。词表无法判断语义，长词可能使流式输出等待更多字符。建议先试短语，并按[开播前的注意事项](PORTABLE.zh-CN.md#ai-回复关键词过滤)安排值守。

### 运行数据与回放

内核与桌面入口启动时统一到仓库根目录；相对配置、输入、录制和 `--runtime-dir` 路径均相对仓库根解释。

`runtime/settings.json`（或 `--runtime-dir` 对应文件）是 operator 保存的设置，启动时优先于配置文件中的 persona 等默认值。修改人设请用控制台；只修改 `config.local.json` 不会覆盖已保存的人设。`--runtime-dir <dir>` 会同时隔离 `settings.json`、`stage-state.json`、`memory.json`、会话 token 与 Electron 的 `desktop-profile/` 目录。

并行运行多个内核时，每个内核都要使用独立的端口和 `--runtime-dir`。**升级或回退前先退出使用同一运行目录的旧内核。** 只有两个内核都支持目录锁时，第二个内核才会在读取记忆前退出。旧版仍可能覆盖新版的记忆和 SC 撤回记录。

**回放会写入记忆和撤回记录。** 使用 `--input` 时禁止把 `--runtime-dir` 指向默认直播目录 `runtime`。如直播使用自定义目录，回放也应单独选目录。新录制在每行保存 `room`，回放按录制房间重建事件和撤回 ID。旧录制缺少该字段时沿用当前配置的房间号。需要从空记忆开始时，指定一个新的回放目录。

回放只接受内置录制器的两种 `source`，即 B 站 Web 的 `bilibili` 和 BliveChat 的 `blivechat-open`。升级后，手写 JSONL 若缺少 `source` 或沿用自定义来源名，回放会在该行报 `invalid recording` 并停止。外部适配器的 V1、V2 请求体不能直接用作回放文件。

`runtime/memory.json` 保存对话摘要。观众资料默认关闭，设置 `viewerProfilesEnabled: true` 后才会在完整有效的回复结束时按 UID 更新观众自述特征、命中次数和最近回复时间。`viewerProfileTtlDays` 默认 30 天，过期资料从提示词、导入、控制台导出和后续落盘快照中过滤。关闭开关会停止使用和更新资料，未过期的旧资料仍保留至 TTL 到期。使用 `--runtime-dir` 时，记忆文件写入对应目录。

控制台「记忆」把长期摘要分为固定事实（180 字）、未完成约定（140 字）和近期剧情（180 字）。前两栏每行一条，默认沿用未被更新的旧条目。近期剧情按批改写。格式错误或超限时，用原始批次重试一次，重新压缩事实，约定接近上限时也逐条缩写。旧版摘要在下次成功压缩后自动分栏。三栏共用撤回记录，撤回相关事件仍会清空整份摘要。

如果当前提示词引用了被撤回的醒目留言，内核会停止这一轮的后续播报，并跳过该回复的记忆写入。已经播出的内容无法收回。若本轮选中的是另一条仍有效的付费消息，只有声卡尚未接收音频且符合队列条件时才会重新排队。

新增约定会核对来源，合并常见的重复提醒。关闭旧约定需要本批提问原文中有对应的履约、取消或替换依据，单凭主播回复不能关闭。核对采用中文文本规则，改称、代词或同名事项可能引起误判。手工编辑时建议写清对象、数量和时间，把具体事项放在句尾。重要约定可在面板核对和修正。

未配置当前模型所需的密钥时，自动摘要暂停，手动压缩会提示缺少密钥，待处理对话保留到配置密钥并重启后继续处理。

历史摘要只在流返回 `done(stop)` 且正文非空时提交。失败时保留旧摘要和当前批次，记录 `summary.failed`，下次提交对话或重启时重试。记忆快照保存待摘要对话、在途批次和该批次的失败次数，关机取消不计次。同一批次累计失败 3 次后记录 `summary.dropped`，淘汰该批并计入 `droppedSummaryPairs`。已有下一整批时立即开始摘要。等待队列仍有容量上限，溢出丢弃的对话同样计入 `droppedSummaryPairs`。

`--demo-audit` 需与 `--demo` 同用。桌面端需新启托管内核，不能复用已有内核或指定 `--no-kernel`。审计写入 `artifacts/audits/<实例名>/stage-demo-<时间>/`，事件 JSONL 单会话最多 32 MiB，截断末尾带 `audit.limit`。音频录制仍按会话保留，由使用者管理时长。

### 可选的 VTube Studio 渲染

默认使用原生舞台。完成[VTS 配对、模型探测和参数标定](../tools/vts-bridge/README.md)后，在桌面「皮套 → 渲染端」选择 VTS，或用 `npm run desktop:vts` 启动。仅启动内核时可用 `npm run dev -- --renderer vts`。配对和启动必须使用同一运行目录。VTS 负责模型、视口和表情文件，字幕与声卡输出沿用原链路。

图形切换只适用于托管内核。预检失败会保留原舞台，成功后将重启桌面和内核，中断当前播报和直播间连接。请先保存修改。再次正常启动默认回到原生舞台，也可以显式指定 `--renderer live2d`。切回时默认检查上次角色。若角色文件缺失，可改选「配置默认」或「应声雀」再确认。没有原生角色时可直接选「应声雀」。下文的模型加载、视口和校准操作适用于原生舞台。

### 舞台与控制台特性

- **控制台标志**上的两瓣粉羽随 TTS 实际播放电平舒展，打断或断线时复位。系统开启「减少动态效果」后，粉羽只改变颜色。
- **鼠标直接构图（实时同步 OBS）**：在桌面「Live2D 舞台」窗口、浏览器舞台或控制台「视口」16:9 画板中，直接支持 **左键拖动平移、滚轮光标中心缩放、双击回中**，另提供全身 / 半身 / 特写 / 回中快捷预设；视口（`viewport:<modelId>`）与物理校准（`calibration:<modelId>`）按皮套模型独立记忆，切换模型前先校验资源并在写盘失败时自动回滚，加载期间到达的同目标视口快照自动合并应用，并通过 `STAGE_SYNC` 实时同步至 OBS 与 `runtime/stage-state.json`。
- **状态栏**显示 WS、LLM、TTS、声卡、弹幕状态，以及待回复轮数、上次成功回复时间、实时表情和 RMS 电平。缺少密钥、鉴权失败或连续两轮回复失败会提示操作员。限流时显示冷却倒计时。诊断页把候选淘汰轮数、涉及的输入条数、直连丢弃条数、桥接背压断连次数分开列出，这些数值不能相加。
- **「打断」**只停止当前播报。**「打断演示」**只停止本次提交的演示，保留待回复和聚合中的消息。重连后，面板会向内核核对已确认的演示 ID，只有同一场演示仍在播放时才恢复停止按钮。旧客户端的 `/demo` 指令 `interrupt` 和省略 `scope` 的 `BARGE_IN` 仍会清空队列。
- **「暂停接话」**让当前轮继续，仍接收消息，暂停自动接话、暖场和填充音。**「队列 → 紧急清空」**需在 5 秒内另点「确认清空全部」，即使页面还没显示付费消息也要确认。确认后打断当前轮，取消待回复和聚合中的消息，保留暂停状态。
- **「队列」**最多保留 6 个待回复轮次，其中普通候选最多 3 个。普通候选保留 15 秒，付费互动保留 60 秒，暂停期间照常过期。自动接话优先处理付费互动，可在组内置顶、跳过或空闲时指定回复一条。仅操作员能看到队列和最近 30 条付费处理记录。记录随内核退出清空，撤回后隐藏观众和正文。
- 在 **「路由 → 直播主题与暖场」** 填写本场主题和当前活动，各最多 100 字。保存后下一轮生效，关闭暖场也可使用。设置会保存在当前 runtime，活动结束后可清空再保存。
- 普通聊天、礼物、上舰和醒目留言通过入口归一化的类型区分。暖场优先参考近期同窗未选中的提问和已播出的聊天，再用备选话题。最多带入 3 个问题，重复次数仅表示出现次数。候选问题仅在本次进程最近 5 分钟、至多 8 轮内有效，不额外写入记忆文件。撤回、删除所在轮次、变更主题或完成一次暖场会影响后续选择。
- **「记忆」**区分已播、部分已播、仅字幕和未确认。设备回报下一段已到起播时间或本轮播放结束后，才将合成成功的完整片段作为发言交给下一轮和摘要。仅发字幕时保留字幕 2 秒再淡出。字幕字数按内核发出的内容统计，设备回执不代表 OBS 录到了声音。
- **情绪与口型**。语音的 `neutral`、`happy`、`angry`、`sad`、`surprised`、`pout` 标签驱动舞台表情。舞台跟随设备回执切换和释放动作。可通过 `ttsLoudnessNormalize`、`ttsTargetRmsDbfs`、`ttsEmotionGainDb` 及音色配置中的 `gainDb` 调整响度。
- **待机与思考动作**支持呼吸、视线漫游、65 ms 眼球扫视与 VOR 补偿、双眨眼、歪头和舒气。在控制台「校准 → 待机动作与呼吸」调节待机活泼度（0–1.5）和呼吸周期。回复弹幕时，角色先看弹幕区，首段可见正文到达后转回镜头。口型和表情仍跟随播放时钟。打断会解除本轮注视，舞台重连时恢复当前轮的思考动作。
- 对于用同名输入全权驱动头部角度的模型（如 `AngleX → ParamAngleX`），舞台把动作写入匹配的物理输入，让模型自行计算头部和发丝联动。其他模型沿用原来的参数绑定。

当前 native 口型由声卡 RMS + 情绪驱动，没有音素对齐；`visemes` 是保留的适配入口。

### 常用运行模式

- **桌面双窗**。请先按[环境准备](#环境准备)手动准备 Electron。
  - 直接双击根目录 `启动桌面.cmd`，缺少 `web/dist` 或 `web/src`、`contracts/` 有更新时会自动重新构建前端。也可在构建后运行 `npm run desktop`。若目标端口已有内核，桌面会直接连接，否则会启动托管内核。关闭舞台窗口会退出托管内核及子 worker。
  - 脚本在预检和自动构建期间清除 V1、V2 外部输入口令和来源绑定，启动桌面前恢复这些配置。两种桌面启动方式都会过滤 [Twitch 接收器](TWITCH.md#twitch-普通聊天)专用的 `TWITCH_ACCESS_TOKEN` 和 `CUETORI_EVENT_TOKEN`。内核也会忽略共享 `.env` 中的这两个变量。
  - 如需只附着外部内核、绝不自动启动，附加 `--no-kernel`。
- **生产前端构建**：`npm run build`（产物输出至 `web/dist`，内核直接托管）
- **前端开发热更**：内核使用 `npm run dev -- --dev`，另开终端运行 `npm run dev --workspace web`（访问 `http://127.0.0.1:5173`）。内核默认不信任 5173 Origin，仅 `--dev` 放行。
- **OBS 透明浏览器源**：`http://127.0.0.1:8787/?mode=obs`（配合 [tools/obs-refresh-hold.lua](../tools/obs-refresh-hold.lua) 保画面刷新时加 `&hold=1`；控制中心调整的视口与校准会通过内核实时同步至 OBS 并持久保存在 `runtime/stage-state.json`）
  - 刷新前必须在脚本设置中填写「限定场景集合」。留空、集合不符或等待时切换集合都会取消刷新。默认场景名为「场景」，浏览器源名为「浏览器」。在它上方放置默认隐藏的图像源「刷新占位」，并按实际名称修改脚本设置。
  - 首帧就绪标记默认为 `runtime/stage-ready`。指定了 `--runtime-dir` 时，把脚本里的标记文件改为该目录下的 `stage-ready`。留空则按固定时长保持静帧。
- **生成同音色预载抢答语气词（Filler WAV）**：
  ```powershell
  npm run prepare:fillers -- --config config.local.json --out-dir assets/tts/fillers-cosy
  ```
  将输出的 `fillerFiles` 列表填入配置文件即可在弹幕到达时极速播放语气词填补推理空白。

### BliveChat 身份码候选

内核默认使用原有 Web 输入。候选通过启动参数选择输入源，使用独立 `--config` 和 `--runtime-dir` 时，可以与正式目录分开验收。

1. 单独解压本地 BliveChat v1.10.4，在它启动前安装本地桥。Python 环境使用已安装 `aiohttp` 的项目 `.venv`。

   ```powershell
   $room = Read-Host '输入自己的数字房间号'
   $bridge = .\tools\install-blivechat-bridge.ps1 -BliveChatRoot '.\dependencies\blivechat' -Room $room
   ```

   已安装旧桥时，先关闭 BliveChat，用下面的命令更新脚本并保留原配置。旧桥和旧录制缺少金额字段，礼物会按免费处理。

   ```powershell
   $bridge = .\tools\install-blivechat-bridge.ps1 -BliveChatRoot '.\dependencies\blivechat' -UpdateScript
   ```

2. 启动该 BliveChat。在本地界面选主播身份码、开启服务端转发，使用与内核配置相同的房间。身份码只填在 BliveChat。安装命令返回桥配置的路径，凭据保存在 BliveChat 的插件目录。

3. 在候选目录启动内核。候选配置使用独立内核端口，桥接端口默认 `19451`。`启动桌面.cmd` 同样支持透传 `--danmaku-source` 与 `--blivechat-config`。

   ```powershell
   npm run dev -- --config config.blivechat-candidate.local.json --runtime-dir runtime/blivechat-candidate --danmaku-source blivechat --blivechat-config $bridge
   # 或使用桌面双窗：
   .\启动桌面.cmd --config config.blivechat-candidate.local.json --runtime-dir runtime/blivechat-candidate --danmaku-source blivechat --blivechat-config $bridge
   ```

4. 回退时关闭候选内核，用同一候选配置和状态目录选择 Web。Web 凭据继续使用原有 `BILI_COOKIE` 配置方式。

   ```powershell
   npm run dev -- --config config.blivechat-candidate.local.json --runtime-dir runtime/blivechat-candidate --danmaku-source web
   # 或桌面回退：
   .\启动桌面.cmd --config config.blivechat-candidate.local.json --runtime-dir runtime/blivechat-candidate --danmaku-source web
   ```

5. **控制台热切换与一键启停**。配置 `blivechatConfig` 后，在「路由 → 弹幕输入源」切换 Web 直连与 BliveChat 身份码。选择会保存到 `runtime/settings.json`，显式命令行 `--danmaku-source` 优先。仅用 Web 且未配置桥接和可执行文件时，启动不会探测 BliveChat，内核可以使用默认的 12450 端口。
6. **检测或启动 BliveChat**。内核端口和 `blivechatPort`（默认 12450）分开时，可点击此按钮检测外部实例。若要从控制台启动本地服务，请配置 `blivechatExecutable`，或把桥接配置放在原生宿主插件目录以便推导程序路径。退出时内核只停止自己启动的进程树。

**可选的托管撤回保护**。只在隔离候选里试用。默认关闭，普通连接仍按上面的步骤重连和切源。在桥接脚本旁的 `config.blivechat-bridge.local.json` 内保留原有的 `port`、`room` 和 `token`，增加布尔字段 `"strictHandoff": true`。用第 3 步的桌面命令显式指定来源、桥配置和独立运行目录。要求新启动托管内核，不能附着旧内核或热切源。核对 `kernel.ready` 中的 `strictHandoff: true`，旧版本可能直接忽略此选项。

- 恢复已保存的 BliveChat 来源时，若桥配置中 `strictHandoff` 或 `localEvidence` 为 `true` 或类型有误，即使端口、令牌或房间号也有错，启动仍会失败，不会自动切到 Web。没有未结标记时，两字段都省略或为 `false`，或无法读取、解析桥配置，仍按普通模式在桥启动失败时回退到 Web。
- 启用前按上面的 `-UpdateScript` 步骤更新桥脚本，核对实际运行的脚本和内核来自同一候选、读取同一份配置。旧桥可能把初始化失败报成就绪，或只记日志就跳过一帧。单看内核就绪无法确认桥端保护。
- 接管后，当前连接中断、本房关房、初始化明确失败或重复初始化、桥发现丢帧、协议关闭、缓冲满（1013）或业务投递失败，都会停止本场自动处理。首次成功初始化或首条业务都能使本房就绪。隐式就绪后，即使第一次看见初始化成功，也按再初始化停投。同一连接不能证明上游连续。重连或手动恢复不能续答。
- 1013 后，已收到的同批、同房 SC 删除（54）只处理到本房再初始化、关房、桥报告断点或连接结束为止。边界后的目标单列人工核账，不跨连接续收。批内夹有空号或无效目标时先停投，仍逐个核对有效目标的首次保存和回读。
- 当本批删除不能全部登记时，先停整场自动处理，再按原顺序撤回可受理的目标。首次写入失败或目标未确认也停场，关停重试成功不撤销本次失败。已播内容和外发请求无法收回。
- 开场前在运行目录独占创建 `blivechat-handoff.local.jsonl`，同时在桥配置路径后加 `.handoff.local.jsonl` 创建同场标记。任一文件已存在、损坏或无法检查都不能接管。退出码为零也不会自动解锁。故障记录含待核目标号，优先写运行目录，失败再尝试桥侧。两处都写不成时，标记仍然有效，丢失的明细须查独立流水。请勿公开这些文件。
- 重启、换目录或退回旧程序前，先离线核对两处场次号、最新记忆中的撤回标记、停音结果和上游增量。补齐未决删除并复核历史、摘要与画像后，才可将两份标记一同归档到受保护的位置，重新开场。不能确认时保持停机。两条路径同时更换或使用旧版本时，需要部署方核查原记录。不要用旧快照覆盖新增业务。
- 受保护的输入在普通事件入队或删除分流前，按房间和原号逐笔核对。昵称变化不产生新业务。类型、观众或可核业务字段发生冲突时立即停投，保留首笔事实。同批删除跳过冲突、非 SC 或归属不明的旧号，其余可核目标仍一起登记。先收到删除时，迟到的同号 SC 不会再答。回放中的删除目标只说明已通过身份核对，其中可能包含因撤回表容量不足而被拒的目标。核账时须逐笔核实是否受理、首次保存结果和离线回读结果，不能用回放替代上游流水。
- 本房礼物、会员或 SC（51–53）解码失败时立即停投。能按删除规则识别原号时，保留首笔身份并隔离该号，故障明细记为 `invalid_frame`，清单已满无法登记新号时记为 `capacity`。无法识别原号时记为 `input_gap`，需查独立流水。同批删除仍一次登记其余可核目标，隔离号交人工核对。普通模式的过滤行为不变。
- 正常排空时，运行目录中的 `blivechat-identities.local.json` 保存逐成员原号、类型、业务摘要和删除意图等核对信息。该文件属于私人交接材料，重启时须随同房间的最新记忆一起保留。收到原号不等于已投递或已答谢，删除意图也不能证明首次保存成功。缺少可靠交接、异常退出、故障记录标为 `incomplete` 或文件损坏时，先核对独立流水，不能直接清空记录开场。
- 开场时先按房间和原号归并历史、待摘要、摘要和画像引用。同号类型明确冲突，或清单中已冲突、已见删除的原号仍在上下文中，都会在桥开始监听和摘要恢复前拒绝接管。请按交接标记核对原号，修正后离线重读，不能靠重排历史消除冲突。
- 只有旧引用、无法确认类型时，命中该号才停投。一个 SC 原号还对应缺类型的回复或画像，或同时出现在尚未汇总的 SC 回复和旧摘要中，都会保留归属疑点（`ambiguous`）。后续压缩记忆不会自动消除疑点。归属清楚的 SC 移入摘要后仍可按原号删除。仅有类型不能证明重投内容相同。
- 隔离候选最多保留 65,536 个不同原号，包含跨场保留项和先删后到的目标。到限后遇到新号即停投并留待核对，不淘汰旧号腾位。故障明细中 `capacity` 表示无法登记新号，`conflict` 表示与已有身份不符或无法确认一致。该数值未按正式场次峰值验证。开场前按跨场不同原号数估算余量，已占 65,534 个就只剩 2 个，预计新增 3 个时须缩短范围或放弃本场。归档标记不会腾位。
- 出现 `input_gap` 时，记录连接代次、最后确认受理和空档。从最后确认受理处向后查，覆盖断点前仍在缓冲的最多 64 条、触发 1013 的那一笔、同批尾部与后续未知区间。故障明细只列已知项。缓冲内可能有 `received`、身份和回放却未交给业务的付费项，溢出和尾部也可能只留下身份。逐成员核对礼物、会员和 SC 的原号、受理及答谢，逐目标核对删除、保存及离线回读。没有回执就保留未决，不能凭重复计数销账或自动补答。宿主内部断点可能不可见，缺少覆盖空档的独立证据或未确认停音时保持停机。
- 旧端释放、写入排空、未决清零、最新副本回读通过且余量足够，才可由负责人归档两份标记并授权另开。分开记录新场首见和首笔实际受理。仅在没有新增受理、须保留的新写、外发或未知项时，才可从原停写档的独立副本退旧。其他情况先核实最新数据与旧端兼容，无法确认就保持停机。

**可选的本机核账记录**。在上述桥配置中同时设 `"strictHandoff": true` 和 `"localEvidence": true`，用独立运行目录新启托管内核，核对本次 `kernel.ready` 同时声明两项。只开保护不会留这份记录。开场前确认授权、保留期、目录访问权限、空间和同目录硬链接支持。每场在运行目录独占创建 `blivechat-evidence.<session>.local.d`，收尾时才写入。仅供停写后本机人工核对。代号可与原件关联，整目录按敏感材料管理，到期按授权处置，勿打包、贴日志或分享。

- 只采集本场 BliveChat。代号为 UTF-8 编码的 `JSON.stringify([session, 完整规范化事件键])` 的完整 SHA-256 十六进制，键含来源、房间和原号。不要按冒号拆原号。核对两处标记和成品的场次号，再用获准原件重算。冲突、重复及预删仍按身份清单和故障明细核对。
- `seen` 区分进入缓冲、触发 1013 和停投尾部（`buffer / overflow / tail`）。`input` 仅表示付费项已交给窗口。免费礼物不产生付费回执。按 `receipt.keys` 核最终组及件数，按 `attempt.keys` 核每次尝试。交回重排（`retry`）后成员可能变化。已受理的删除另列，不覆盖原回执，也不多计答谢。
- `accepted` 表示设备已接收，`started: true` 表示有分段回执在有效时限内起播，`ended` 为正常结束确认。`cut` 仅表示已有停止请求的综合结果，可能只涉及前置填充音。无请求为 `none`，未确认不能签释放。缺尝试或 `started: null` 一律保留未知，不推定没播，不自动补答。记录不能证明实际听感。
- `register` 按批逐目标列出新登记、已有待存、已有已存或拒绝（`new / pending / existing / rejected`）。`confirm` 按实际检查覆盖的目标列出已存、写失败或目标未确认（`saved / failed / unconfirmed`）。同一写入可覆盖多批，重复在途不另认首写。按目标核对，不能按行序或令 `batch = check` 配对。旧标记淘汰后重登须分开核，无法唯一配对时挂账。关停补存和离线读回不改变首写结果。
- 停音未确认或其他清理步骤出错时，整场标记不完整。封存前仍记录已返回的逐目标首写结果。每场上限 1 MiB，包含整个文件。超限或编码失败时停止追加，只保留此前的完整行。
- 记忆排空和复盘写入优先。封存只用最后写入阶段 3 秒内的剩余时间，并从内核首次收到关停请求起，给托管退出留出总宽限的最后 3 秒。任一预算耗尽就跳过封存。留证失败不改业务和退出码，不解锁场次。
- 核对 `record.local.json` 的 `v: 1`、`complete: 1`、`n` 与 `rows` 长度、同次启动日志 `blivechat.evidence_sealed` 的 `complete: true` 和正常退出。缺件、残留 `record.local.tmp`、超时、异常退出、条目不齐或关联不唯一时，只核独立可证的局部事实。文件可解析、标记完整或退出成功均不能代替逐笔核对，更不能证明上游无空档。

BliveChat 与 Web 直连共用聚合窗口、回复优先级和抢占限频。只有金瓜子金额大于零的礼物进入付费队列。免费礼物使用普通弹幕的名额和有效期，排在提问之后，不计入付费结算。`open_id` 保留在独立的观众标识空间，`--record` 写入的 BliveChat 消息可用现有 `--input` 回放。实际礼物和舰长都要验到回复前队列与声卡播放，再决定切生产。

---

### 通用插件 V1

**窗口识图**。在插件页启用[本地识图](PLUGIN-HOOKS.zh-CN.md#本地识图)，手动选择游戏窗口。默认使用 CPU，支持独显。插件停用时不采集。

**主播语音输入**。在「插件 → 语音识别 → 麦克风与对话」选择独立麦克风。按住说话、松开提交一条普通聊天，或开启仅监听，把最近的定稿作为短时背景。仅监听时切换面板或最小化桌面控制台会继续采集，可在控制台顶部查看状态并点「停止监听」。两种模式均可选择 SenseVoice Small 或 Vosk Small。插件默认停用，启用后仍要手动开始采集。可选依赖、中文模型及回放避让说明见[本地语音识别](PLUGIN-HOOKS.zh-CN.md#本地语音识别)。

**直播梗百科**。双击 `启动桌面.cmd`，打开「插件 → 梗百科 → 启用梗百科」。首次默认停用，不启动插件进程。开启后默认只做被动匹配，选中弹幕或 SC 后补充最多两条本地资料，不增加模型请求。模型主动查询需单独打开，允许模型查询梗义和例句，可能延迟首句，实际调用时多一次模型请求。

「管理明细」支持修改和测试。首次保存以[内置词库](../plugins/meme-wiki/entries.json)为底本，在当前运行目录创建 `plugins/meme-wiki/entries.json`。默认完整路径为 `runtime/plugins/meme-wiki/entries.json`。升级前请备份自己维护的词库，迁移方式见[插件接入指南](PLUGIN-HOOKS.zh-CN.md)。

[插件接入指南](PLUGIN-HOOKS.zh-CN.md)包含事件订阅与过滤、模型请求前补充资料、具名工具调用与结果回传，以及默认关闭的本机 `POST /v1/events` 和 [`POST /v2/events`](PLUGIN-HOOKS.zh-CN.md#v2-普通聊天)。V2 普通聊天、[结构化礼物](PLUGIN-HOOKS.zh-CN.md#v2-结构化礼物)和[聊天撤回](PLUGIN-HOOKS.zh-CN.md#v2-普通聊天撤回)需在启动前同时设置 `VTUBER_EVENT_TOKENS_V2` 和 `VTUBER_EVENT_SOURCES_V2`，逐来源绑定一个房间和授权。撤回须显式授予 `message.revoke.own`，收到 `202` 后按原目标复查至 `200`。V1 变量与 Twitch 适配器保持原样。可选清单 `plugins/meme-wiki/with-tools.json` 授予两个查询工具，模型主动调用会多一次请求。原 V1 插件可沿用原有权限和握手。

单独加 `--plugins-config <文件>` 时仅加载指定清单，保留清单授权和原有开关记录。若要同时保留内置梗百科、语音和视觉，在新内核的同一命令末尾加 `--with-builtin-plugins`，清单中只列外部插件。详见[组合加载与停用记录](PLUGIN-HOOKS.zh-CN.md#自定义清单)。回放沿用单独加载方式。

显式加载随包语音、视觉时须保留[完整输入保护](PLUGIN-HOOKS.zh-CN.md#协议与授权)。下面用独立端口和运行目录加载两个示例。启动前按上面的环境准备完成候选配置所需的模型和音色。

```powershell
npm run dev -- --config config.local.json --runtime-dir runtime/plugin-v1 --port 18787 --plugins-config plugins/examples/plugins.json
```

`stage-caption` 把舞台快照和字幕、情绪、播放事件写到内核的 stderr。`chat-greeting` 等 TTS 和音频设备首次就绪后提交一条普通聊天并打印 `chat.result`。`ok: true` 表示消息已交给内核输入入口。是否回复取决于去重、插件过滤、调度和 LLM 状态。`--input` 回放模式下，聊天提交返回 `replay_read_only`。

桌面版可以用 `.\启动桌面.cmd --plugins-config plugins/examples/plugins.json` 启动。端口已有内核时，单独传 `--plugins-config` 会沿用该内核已加载的插件，不会应用新清单。同时传 `--with-builtin-plugins` 时，桌面端会拒绝连接，请先关闭旧内核或选择空闲端口。回放未指定清单时不加载插件。

Windows 下每代插件由一个独立的 Python 进程监督，使用内核的 `python` 配置和标准库。停止、停用、重启或插件异常退出时，同一 Job Object 内的后代也会退出。需要独立常驻的服务应单独启动。监督进程不可用时插件页会报错。

在操作员控制台打开 **插件**。每张卡片显示实际授权、握手状态、PID、连续重试次数和最近 8 条运行记录。配置错误按清单顺序显示。管理接口仅向已认证的操作员开放。

| 操作 | 当前运行 | 下次使用同一清单和运行目录启动 |
| --- | --- | --- |
| 关闭启用开关 | 停止插件并取消重试 | 保持停用 |
| 打开启用开关 | 启动插件 | 自动启动 |
| 停止 | 仅停止该插件并取消重试 | 自动启动 |
| 启动 / 重启 | 拉起新进程，重新握手，重置重试次数 | 保持原设置 |

内置梗百科的启用、被动匹配和模型主动查询开关保存在 `--runtime-dir` 下的 `plugins-builtin.json`。调整功能会重启运行中的梗百科，已停止或停用时只保存选择。

自定义清单的开关记录在 `--runtime-dir` 下的 `plugins-<清单路径哈希>.json`，只保存停用的插件 ID。清单和相对路径按清单的真实位置解析。Windows 下，同一清单通过不同大小写、符号链接或目录联接访问时共用一份设置。移动清单或改用其他运行目录会使用独立设置。

首次升级建议沿用原来的启动路径。没有新版状态文件时，内核会从本次启动路径和清单真实路径对应的旧文件中合并停用记录，原子写入新版文件并保留旧文件。此后以新版文件为准。无法匹配的旧文件不会自动合并，内核日志会提示核对启用状态。匹配到的状态文件损坏时，该清单中的插件都不会启动。面板只显示简要错误，详细信息请查内核日志。

**接入新插件**。开发者可先做[清单静态检查和三个源码示例的离线验证](PLUGIN-HOOKS.zh-CN.md#从源码检查插件)，无需启动直播。参考 [舞台读取示例](../plugins/examples/stage-caption/index.mjs) 或 [弹幕提交示例](../plugins/examples/chat-greeting/index.mjs)，为插件创建 `plugin.json`，声明唯一的 `id`、`apiVersion: 1`、相对插件目录的 `entry` 和 `permissions`。在[加载清单](../plugins/examples/plugins.json)的 `plugins` 数组中注册 `{ "manifest": "相对清单的路径", "grant": ["stage.read"] }`，授权必须是声明权限的子集。内核默认用当前 Node 启动入口文件，也可以在清单中指定 `interpreter`，填可执行文件绝对路径或 PATH 中的命令。修改清单、入口路径或授权后重启内核。只修改插件程序时，在插件页单独重启它即可。

插件通过 UTF-8 JSONL 通信，每条消息以换行结尾，日志写 stderr。内核发 `hello` 后，插件在 3 秒内回 `ready`。`stage.read` 建连后先收 `stage.snapshot`，后续 `stage.event` 的 `caption.text` 是增量。队列积压时内核发送新的 `stage.snapshot`，插件用快照替换当前字幕和播放状态。`chat.publish` 握手后即可提交，内核按 `requestId` 返回 `chat.result`，并按插件隔离消息和观众 ID。需要等音频可用的插件可以等 `chat.audio_ready`，每次连接首次就绪时发送一次。完整字段见 [插件协议](../contracts/plugin.ts)。子进程以当前用户权限运行，请加载可信的本地插件。

## 常用维护与校验命令

| 命令 | 说明 |
|---|---|
| `npm run check` | TypeScript 严格类型检查（`tsc --noEmit`） |
| `npm run test:quick` | 快速检查对话、语音、舞台和操作台，完整分层与原生测试环境见[诊断与回归](DIAGNOSTICS.zh-CN.md#回归层次) |
| `npm test` | 运行 `tests/*.test.ts` 回归套件（单测超时上限 60 s） |
| `.venv/Scripts/python -m unittest discover -s tests -p "*_test.py"` | 先在同一环境安装 `workers/requirements.txt` 和 `workers/requirements-test.txt`，见[测试依赖](DIAGNOSTICS.zh-CN.md#回归层次) |
| `npm run build` | 构建前端生产产物（按 `obs` / 控制台动态分包） |
| `powershell -NoProfile -File tools/clean-runtime.ps1` | 仅预览 .cache 中明确列出的安装缓存；加 `-Apply` 删除 |
| `node tools/accept.mjs record --out artifacts/recordings/room.jsonl` | 录制房间弹幕（先创建父目录；排他创建，不含 Cookie/握手包） |
| `node tools/accept.mjs replay --input artifacts/recordings/room.jsonl --speed 10` | 回放弹幕流，默认使用 `runtime/replay/<配置房间号>`，空房间号用 `offline` |
| `node tools/accept.mjs tts --text "测试台词"` | 默认播放。可加 `--config <配置路径>`。加 `--out <新文件>` 只写 48 kHz 单声道 f32le 裸 PCM，不启动声卡，不覆盖已有文件 |

### 隔离首声和长稳验收

候选复制和运行清单共用[文件清单](../server/runtimeFiles.mjs)，包含三个内置插件的入口、依赖脚本和初始词库，以及 `tools/speak.ts`。旧清单缺少这些必需项，升级时请在新候选目录重新生成并核验，保留旧程序和旧清单用于回退。

以下命令需要本机准备好的独立测试配置、语音资产及音频路由。请先确认端口、录制路径和输出设备不会占用直播实例。

先运行 `node tools/accept.mjs doctor --config artifacts/bench.json --loopback --stage`。仅核对语音时可去掉 `--loopback --stage`。需要指定音色时加 `--voice <音色ID>`。运行 `.venv/Scripts/python -m sounddevice` 可查看声卡编号。

Windows 下还会检查 Worker 和配套 DLL 的文件头，在前 1 MiB 内查找 Worker 的协议及库标记。定制构建可能无法识别。检查不加载这些程序，不播放声音或访问模型服务。`PASS` 仍需配合实际推理和播放验证。Electron 与编译工具由对应的启动和构建入口检查。

以下示例需要自行指定的测试配置和回放文件。将 `--voice` 换成测试配置中的音色 ID，省略时使用配置中的 `voiceId`。两条命令都会在指定声卡实际播放，运行前核对 `device`、模型、参考音频和输出路由。测试使用新建的 `artifacts/acceptance/` 子目录保存状态，不读取导播台当前的音色选择，不连接直播间。

```powershell
node tools/accept.mjs latency --loopback --config artifacts/bench.json --eligible 4 --cold 1
node tools/accept.mjs soak --offline-tts --config artifacts/bench.json --input artifacts/recordings/room.jsonl --wall-hours 4 --min-turns 7000
```

- 默认模型端为本地 SSE，语音经真实 Cosy 与声卡输出。明确给 `latency` 加 `--live` 或给 `soak` 加 `--live-llm` 才会调用配置的模型端点，需在进程环境中设置当前模型选用的密钥变量。在线长稳会发送回放内容、生成摘要并产生大量模型调用。
- `latency --pilot --loopback` 必须指定 `--config`。用默认人设、空历史和五条合成事件分别跑 `disabled`、`low`，两档合计最多 10 次请求，含传输重试，每次最多请求 384 个输出 token。加 `--live` 会产生费用。小样测齐看 `observed.measured`，连续性看 `observed.continuous`，即使都为真也只记 `INCOMPLETE`。不与 `--cold`、`--eligible` 混用。
- 用 `node tools/accept.mjs snapshot --out <新清单路径>` 生成摘要。给 `doctor`、`latency --loopback`、`soak` 或新启动的内核、桌面端加 `--manifest <清单路径>` 校验文件。硬件验收另核对实际加载的 Worker 和 DLL。缺省不核对清单，不能用新生成的清单代替历史验收。
- `latency --loopback` 使用 Windows 的 `build/process-loopback.exe`，关闭填充音后按每轮底噪以上 12 dB 的首个 5 ms 窗计算正文首声。默认 5 轮独立冷启、200 轮暖机和 5 次实际打断。暖机的端到端和四段 P95 预算只看 `warmDisabled`（默认 150 轮）。`warmLow`（默认 50 轮）另列，`warm` 保留两档汇总。完整性和连续性仍检查所有轮次。用 `within800Ms / attempted` 计算达标率，`missed` 包含失败和无可用波形的轮次，另列超时和中止次数。各段分位数只使用有读数的样本。原始回环保存在报告的 `observed.sessions[].directory`。不带 `--loopback` 时仍为内存编排基准。
- `pcmToAudibleMs` 仍从首个非空 PCM 算到波形起音。`pcmToSubmitMs` 和 `submitToAudibleMs` 按首次递交设备的时间拆分，不能把两个分量的 P95 相加作为总 P95。打断前尚未起音或已经静音的样本不计入尾音分位数。
- `soak` 按录制间隔循环回放，达到墙钟时间和成功轮数两项条件才结束。每轮结果写入 `turns.jsonl`，每分钟把 Node、合成和声卡进程 RSS 及整卡显存写入 `resources.jsonl`。Windows 虚拟环境启动器与声卡进程按 PID 去重，重启后不跨进程计算内存增幅。长稳使用设备回报统计，不连续录制音频。报告保留时间截面与最终统计，`observed.rawUsageAt` 保存第 500、7000 个成功轮次的原始用量，供应商未返回时为 `null`。模型完成前取消或被本地安全策略拦截且没有用量数据时单列为 `stoppedEarly`，其他缺数仍计入 `missing`。
- `--out` 可指定 JSON 报告路径。退出码 0、1、2 分别表示通过、失败和证据不完整。长稳启动后提前停止会在 `observed.reason` 保留原因和已有统计。鉴权失败、连续五轮回复失败、有待处理消息却连续两分钟未成功播报、合成或声卡进程重启均判失败。离线结果不能签收线上时延、缓存和人格表现。长稳命令未包含独立弹幕进程和真实渲染器，完整直播长稳仍需另验。
- 用 `powershell -NoProfile -File tools/build-cosy-worker.ps1 -OutputDirectory artifacts/candidate` 编译独立候选。把测试配置的 `ttsExecutable` 指向候选，核对 `tts.ready` 中的 EXE SHA-256、实际加载的 `cosyvoice.dll` SHA-256、源码摘要和 Git 基线。源码摘要取 `cosy-worker.cpp` 和 `cosy-declick.h` 的小写 SHA-256，按此顺序以 LF 拼接后再次取 SHA-256。旧程序未嵌入或无法核实的字段显示为 `null`。候选构建不切换生产程序。
