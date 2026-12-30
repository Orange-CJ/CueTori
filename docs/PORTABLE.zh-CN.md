# CueTori Windows x64 便携版

**完整 ZIP 只需解压一次。** 将 `CueTori-v<版本>-win-x64.zip` 解压到当前用户可写的空目录，打开 `CueTori` 文件夹，双击 `CueTori.exe`。整包已含 Desktop、Python 和 Cosy，首次离线试播无需下载其他文件。请勿在压缩包内直接运行。

正式合成还需 x64 VC++ 运行库、兼容的 NVIDIA 驱动、CUDA 运行库、语音权重和有权使用的音色。FFmpeg 源码附件仅供查阅。核对下载时，可在下载目录用 PowerShell 执行 `Get-FileHash -Algorithm SHA256 .\CueTori-v*-win-x64.zip`，按文件名比对同一版本的 `SHA256SUMS.txt`。

## 先离线试播

没有默认桌面档案时，如果 `data/config.local.json` 不存在，或仅含导入模型生成的有效 `modelUrl`，无参数双击先打开应声雀试播页。点「开始试播」或选一条虚构弹幕。默认静音，电子鸟鸣和本机中文朗读使用系统默认输出，与正式直播配置的声卡无关。选择 **English** 可查看英文弹幕和回复。此时选择 **Local Mandarin** 会朗读中文，同时显示原句和英译。Windows 普通话声音不可用时会提示并继续静音试播。

- 试播使用预设回复，不启动内核，不访问直播间或远端模型。要用自己的音色说第一句话，请点「首次语音配置」。
- 选择「进入控制台」并确认后，程序会重新启动并按配置拉起真实内核。已有其他配置或桌面档案时，双击直接进入正常流程。默认端口为 8787。
- 随时可运行 `.\CueTori.exe --rehearsal` 单独试播，可用 `--runtime-dir` 指定独立档案目录。手动试播不会自动转入直播。不要与会启动内核的 `--demo` 混用。
- 只要浏览器试播，可单独打开 `resources/app/web/dist/rehearsal.html`。它提供鸟鸣与静音，不包含本机朗读或文件检查。

## 首次语音配置

有一段自己的 WAV 录音或现成的 CosyVoice3 音色即可开始。以下步骤无需终端、手动编辑配置、API 密钥或 Live2D。

1. 若使用分包，先将 Desktop、Python、Cosy 三个组件解压到同一个父目录。双击 `CueTori.exe`，点「首次语音配置」。如已跳过向导，在控制台菜单「窗口 → 重启并配置语音」返回，重启会停止当前播报。此入口只在使用默认配置路径、尚无配置或只有导入的模型地址时显示。
2. **检查环境**。向导检查 Python、Cosy 和 x64 VC++ 运行库文件，列出 Windows WASAPI 声卡，并尝试定位 CUDA 12.8。缺少组件时补齐后点「重新检查」。也可选择从 NVIDIA 安装的 CUDA 12.8 文件夹或其中的 `bin`。请选择本地实际目录，避开网络路径、目录联接和符号链接。手选目录检查失败后，点「重新检查」可恢复自动查找。向导只保存检查通过且实际采用的手选目录。通过环境变量或自动查找定位的目录会在下次启动时重新检测。请只选择可信目录，试听会加载其中的 DLL。
3. **准备音色**。通过「下载指定 F16 权重」在浏览器中打开文件页，下载并选择 `CosyVoice3-2512_F16.gguf`。点击「从 WAV 制作音色」，或选择已有的 CosyVoice3 `prompt_speech` GGUF。向导记住文件位置，保存后请勿移动。放在 `data/assets/tts/cosy/` 的默认权重和 `reference.gguf` 会被自动识别。
4. **试听并保存**。首次向导默认选「普通话引导」，适合用日语等外语录音播中文。若原声就是普通话，或要播其他语言，可选「跟随参考音」对比。切换模式或设备后须重新试听。调低音量，按名称选择耳机或音箱，点击「检查并试听」。程序核对权重 SHA-256、GGUF 文件头、显卡和音频格式，再通过本机 Cosy 播放一句话。首次预热可能需要几十秒。听不到时可刷新并更换设备，虚拟声卡通常不会直接从扬声器出声。
5. 确认听到后点「听到了，保存配置」。向导会新建 `data/config.local.json`，或在仅有 `modelUrl` 的配置中保留模型并补齐语音设置。保存前会重新核对配置。若已添加其他设置或文件内容有变化，向导会停止保存。请避免在保存时用其他程序编辑该文件。点「进入控制台」启动。以后可在「路由 → 采样参数」再次试听。自动回复仍需单独配置模型接口。

**已有语音配置**可在退出程序并备份 `data/config.local.json` 后，在顶层设置 `"cosyPromptMode": "mandarin"`，重启后试听。设为 `"original"` 或省略字段可保留原行为。仅基础音色使用此选项，另配的音色与情绪沿用各自指令。无需重做 GGUF。

### 检查未通过怎么办

- **VC++ 运行库缺失**。点「前往微软下载页」，在 [Visual C++ v14 可再发行组件](https://learn.microsoft.com/zh-cn/cpp/windows/latest-supported-vc-redist?view=msvc-170) 里选择 **X64**，运行安装程序并选择安装或修复。返回向导点「重新检查」，单独制作音色时点「重新检查组件」。程序不会代为安装。请勿从第三方网站下载单个 DLL。
- **解压不完整、应用目录中的 DLL 异常**。保留原来的数据，将完整 ZIP 重新解压到新的本地空目录。检查安全软件的隔离记录。仅安装 Python 或 CUDA 无法补全 Cosy 程序。
- **仍然无法启动**。自检只检查程序目录和 Windows 系统目录中的运行库文件与 x64 文件头，不核验 VC++ 版本或实际加载。先尝试修复最新的 x64 运行库。语音合成还需要检查显卡驱动、CUDA 和输出设备。缺少语音依赖时仍可离线试播。

## 月读酱参考音

没有自己的录音时，可以试试月读酱（つくよみちゃん，CV. 夢前黎）。在「准备音色」或「从 WAV 制作音色」展开「没有录音？推荐月读酱」，选择素材后点「查看官网条款和下载页」。只有点击才会用浏览器打开作者网站。作者允许按条件合成语音和直播，请按实际用途先核对规则。公开能听到的录音未必允许提取音色。

1. **首选 [Corpus Vol.1](https://tyc.rei-yumesaki.net/material/corpus/)。** 解压后从 `01 WAV（収録時の音量のまま）` 选 `VOICEACTRESS100_002.wav`，约 7.5 秒。打开 `04 台本と補足資料/★台本テキスト/` 中以 01 开头的文本，找到 `VOICEACTRESS100_002:`，只复制冒号后的日文到「录音原文」。若日文文件名乱码，用支持日文编码的解压工具按 Shift-JIS（CP932）重新解压。
2. **也可以用[官方样声](https://tyc.rei-yumesaki.net/material/voice/sample-voice/)。** 选择 02 平静的「名乗り＆セリフ」完整版，约 7.55 秒。逐字填写实际录音里的日文，不翻译，不把说话指令填进原文。无法确认原文时建议用有台本的 002。
3. 按[从 WAV 制作音色](#从-wav-制作音色)完成本机提取。建议先用「普通话引导」试读，检查口音、漏字和换气。单独的 `Make-Voice.cmd` 只制作文件，不会替你修改说话方式。

**自动播报。** 仅将互动、读弹幕等作为节目播出时，适用[官方第②类](https://tyc.rei-yumesaki.net/material/corpus/#terms2)与[角色许可](https://tyc.rei-yumesaki.net/about/terms/)。请勿用该声音批评、攻击现实人物、团体或商品，或号召支持或反对特定政治立场、宗教或思想。

作者在[第③类条款](https://tyc.rei-yumesaki.net/material/corpus/#terms3)中特别提到，AI 有时会失言，直播时也可能误读捣乱弹幕。作者理解这类意外，仍禁止故意将声音用于上述目的。遇到误播请及时打断，反复出现时先暂停接话、检查人设和输入来源。不要把这段说明当作无人值守的许可。

**直播署名。** 请在直播间说明等可见位置标明实际来源。用 Corpus 002 时可参考以下写法。

> 本直播的语音合成使用了免费素材角色「つくよみちゃん」（© Rei Yumesaki）公开提供的语音数据。
>
> つくよみちゃんコーパス（CV.夢前黎）
>
> https://tyc.rei-yumesaki.net/material/corpus/

只用样声时，第二行改成「つくよみちゃんのサンプルボイス（CV.夢前黎）」，链接换成 https://tyc.rei-yumesaki.net/material/voice/sample-voice/ 。混用多套素材时列出实际来源，混合其他说话人的声音也应说明。

请按[官方第⑤类](https://tyc.rei-yumesaki.net/material/corpus/#terms5)分享对应的官方下载页，不要转发原始录音或自己提取的 GGUF。向他人提供该音色的生成能力或允许观众截取对话再做视频时，需另核[第③类条款](https://tyc.rei-yumesaki.net/material/corpus/#terms3)。项目的 MIT 许可不覆盖这些素材。

## 从 WAV 制作音色

首次配置时点「从 WAV 制作音色」。单独制作可双击解压目录中的 `Make-Voice.cmd`，不用输入命令。单独制作需要 Desktop、新版 Cosy 组件和 x64 VC++ 运行库，使用本机 CPU，不启动内核，不改已有配置。同一档案目录下，离线试播、首次语音配置和独立制作共用一个窗口。重复打开同一模式会回到原窗口。切换模式时，请按提示先关闭原窗口，再打开需要的功能。

若缺少提取器所需的运行库（例如 `msvcp140_1.dll`），先按[上面的步骤](#检查未通过怎么办)修复，无需先下载提取模型。只使用已有 GGUF 音色时无需提取器。单独制作音色不需要 CUDA、Python 或合成专用的 `vcomp140.dll`。

1. 点「导入 WAV」，选择本人录音或已获语音合成授权的录音。请使用本地实际路径，避开网络共享、目录联接和符号链接。用 3–30 秒、最大 48 MB 的 PCM 或 32 位浮点 WAV，单声道或双声道，采样率 8–192 kHz。建议 5–12 秒清晰单人说话，剪掉音乐、回声和长停顿。
2. 逐字填入录音原文，保留标点，最多 300 字。无需填写角色设定或提示词。换录音后请重新填写。
3. 首次点「下载模型」从 Hugging Face 获取约 253 MB 的文件。也可以从[固定版本的模型页](https://huggingface.co/Lourdle/Fun-CosyVoice3-0.5B-2512-GGUF/tree/ab01740bbbfcc059fd748163787554f7c8977e64/frontend-onnx)下载 `campplus.int8.onnx` 和 `speech_tokenizer_v3.int8.onnx`，放进同一文件夹，点「选择本地目录」。校验通过后缓存到 `data/frontend-onnx/`，以后可离线制作。
4. 确认授权后点「制作音色」。向导自动选中新文件，可继续试听。单独制作时点「打开文件位置」查看新文件。每次生成的 `data/voices/voice-*.gguf` 都包含录音特征和原文，取消后续配置也会保留。录音和原文不会上传，请妥善保管生成的文件。

## AI 回复关键词过滤

当前源码的控制台在「队列 → AI 回复关键词过滤」显示下一轮使用的词表。已发布的 beta.5 没有这个开关。

- 展开「查看基础词表」可先看全部短语。基础词表默认关闭，打开后自动保存，从下一轮起生效，当前播报沿用本轮开始时的选择。
- 已在配置中设置自定义词表时，开启后显示「基础 + 自定义」。关闭基础词表仍会检查自定义词表。添加自己的短语见[使用指南](USAGE.zh-CN.md#回复词表)。
- 词表只检查 AI 回复和合成前的口播文本。弹幕仍可能发给模型。改写、谐音可能漏过，引用或劝阻也可能误中。手动演示和试听不经过这道检查。

**不建议无人值守直播。** 离开前点「队列 → 暂停接话」。要停止当前播报，另点顶部「打断」。暂停时仍会接收消息，回来后先看待回复列表，再点「恢复接话」。

## 启动真实内核后的状态

只解压 Desktop 主包时，控制台可能显示“声卡 异常”和“TTS 预热/离线”。打开 `http://127.0.0.1:8787/health`（端口按实际配置替换），`status` 为 `degraded` 表示内核已响应，部分功能暂不可用。可根据 `faults` 按需补齐组件。

| 状态码 | 常见原因和处理 |
|---|---|
| `llm_http` | 未配置模型密钥。需要自动回复时，核对服务地址和 `data/.env` 中的密钥。已配置时检查接口请求错误。 |
| `device_down` | 未安装 Python 包。需要播放声音时，安装后检查 `device` 指定的输出设备是否可用。 |
| `tts_exit` | 语音引擎正在预热或未能启动。若一直离线，检查 Cosy 包、CUDA、语音权重和参考音色。 |
| `config_io` | 缺少语音权重导致启动失败时，可能与 `tts_exit` 同时出现。也可能是设置、舞台状态或记忆读写失败。 |

补齐组件或修改配置后重启 CueTori。若出现 `config_io`，请查看 `data/runtime/desktop-kernel.log` 中最近一次启动的报错。若 `tts.start` 提示缺少语音权重，暂时不用语音时可稍后准备。若提示状态文件读写失败，请检查文件内容和目录权限。

## 三个组件

| 需要的功能 | 解压内容 |
|---|---|
| 舞台、控制台、字幕和内核 | Desktop 主包 |
| 音频输出、Web 弹幕、Windows 插件进程监督 | Python 包 |
| 本地 CosyVoice3 语音合成 | Python 包、Cosy 包，另装 CUDA，另备权重和参考音色 |

仅使用分包时需要合并目录。三个压缩包都以 `CueTori/` 开头。**退出程序，把所需包解压到同一个父目录**，然后检查下列相对位置。7z 与 ZIP 内容相同，每个组件只选一种格式。程序不会安装系统软件或自动下载模型。

- `CueTori.exe` 是入口，`data/` 保存你的资料。
- `resources/app/.venv/Scripts/python.exe` 是可移动的 Python 3.12 运行时。保留这个目录名。语音识别、视觉服务和相应权重另备。
- `resources/app/build/cosy-native/bin/` 应有两个 EXE 和六个 DLL。合成使用 `cosy-worker.exe` 和五个配套 DLL，制作音色还需要 `cuetori-extract.exe` 和 `onnxruntime.dll`。当前构建要求 AVX2，GPU 目标为 `sm_86`、`sm_89`、`sm_120a`，没有覆盖所有显卡。若缺少 MSVC 运行库，请从 Microsoft 安装 x64 Visual C++ Redistributable。
- Cosy 包不含 NVIDIA 驱动或 CUDA。请安装兼容驱动和 [NVIDIA CUDA 12.8](https://developer.nvidia.com/cuda-12-8-0-download-archive)，将配置里的 `cudaBin` 指向包含 `cudart64_12.dll`、`cublas64_12.dll`、`cublasLt64_12.dll` 的目录，或设置 `LIVE2D_CUDA_BIN`。该环境变量指定的目录存在时会优先于手选目录。如它指向旧版，请更新或移除该变量后重启。这个构建即使选 CPU 也需要这些动态库。

## 配置和资源

1. 若没有 `data/config.local.json`，从同目录的 `config.example.json` 复制一份再编辑。已有配置请勿覆盖。未指定 `--config` 时允许首次启动缺少此文件。显式指定的配置缺失会报错。命令行建议用绝对路径，配置中的相对文件路径以 `resources/app` 为基准。
2. 在本地 `data/.env` 配置模型接口所需的密钥。默认使用 `DEEPSEEK_API_KEY`。先核对服务地址，再填写对应凭据。将 `room` 留空可关闭直连弹幕。数据不会随安装包附送。
3. 需要声音时，将语音权重和参考音色放入 `data/assets/tts/cosy/`，核对示例中的 `ttsModel`、`ttsSha256` 和 `cosyPrompt`。更换权重后填写对应的 64 位十六进制 SHA-256。直播前选好 `device`，留为 null 会使用系统默认输出设备。
4. 启动后，可在「皮套 → 舞台角色」选「使用应声雀」，无需 Live2D。

## 用自己的 PNG 角色

在 `data/web/public/models/star/` 放两张同尺寸透明图片 `idle.png` 和 `talk.png`，分别为闭嘴和张嘴状态。同目录新建 UTF-8 清单 `star.pngtuber.json`。

```json
{ "version": 1, "neutral": { "idle": "idle.png", "talk": "talk.png" } }
```

在「皮套 → 舞台角色」输入 `/models/star/star.pngtuber.json` 并点「加载模型」。可再加 `happy`、`sad`、`angry`、`surprised`、`pout` 表情，以及 `blink`、`talkBlink` 闭眼图。单张 PNG 最多 16 MiB、每边最多 4096 像素，全套最多 33,554,432 像素。PNG 无需使用下方的 Live2D 导入命令。

## 可选的 VTube Studio 舞台

**带向导的版本**可以在托管内核的桌面控制台完成首次配置。在 VTS 中加载皮套并开启插件 API。打开「皮套 → 渲染端 → VTS 桥接」，核对插件端口，点「配对并读取皮套」，在对应的 VTS 窗口允许连接。核对预览后点「确认保存并重启」。预检失败会保留原舞台。切换会中断播报并断开直播间，请先保存修改。

已用托管 VTS 时，若「渲染端」卡片有「准备换模」，识别皮套、选用档案或恢复备份前都要先点它并确认打断。同一皮套也需等待释放完成。只整理档案可直接进入管理。换皮套时，等释放完成后再在同一 VTS 实例加载新皮套。进入「管理皮套档案 → 识别当前皮套」匹配或新建档案。想取消时，加载原皮套并点「恢复原档案」。取消配置或预检失败时仍会保持换模暂停。旧配置仍可直接使用。参数、动作和表情映射可按皮套备份和恢复，确认应用前会重新预检。请勿分享 `data/runtime` 下的档案、授权和备份。详见 [管理多套皮套](../tools/vts-bridge/README.md#管理多套皮套)。

**已发布的 beta.4** 使用 `VTS.cmd` 配对和探测，无需另装 Node.js 或 npm。在解压目录打开 PowerShell。以下以专用 VTS 端口 8002 为例，请先核对目标实例的插件 API 端口，第一次配对时在该窗口点允许。

```powershell
$VtsPort = 8002
.\VTS.cmd pair --vts-port $VtsPort
.\VTS.cmd inspect --vts-port $VtsPort
```

将探测结果中的 `suggestedProfile` 对象存为 `data/runtime/vts.json`，保留同目录的私有 `vts-token`。已配对时跳过第一条配对命令。先在正式控制台加载一个可用的原生角色，再在「皮套 → 渲染端」选择 VTS。切换会重启桌面与托管内核，先保存修改并暂停播报。详细步骤见 [VTS 桥接与 OBS 指南](../tools/vts-bridge/README.md)。

## 可选的 Live2D 舞台

1. 在控制台打开「皮套 → Live2D 组件」。阅读并确认授权协议，点击「安装 Framework 和适配器」。程序会从 jsDelivr 下载固定版本的 pixi-live2d-display 0.5.0-beta，校验 SHA-256 后在本机安装其中的适配器与 Cubism Web Framework。失败可重试。
2. 从 [Live2D 官网](https://www.live2d.com/zh-CHS/sdk/download/web/)自行阅读条款并下载 **Cubism SDK for Web**。拖入原始 ZIP 或点击选取，确认来源后只提取 `Core/live2dcubismcore.min.js`。ZIP 上限 128 MiB，Core 上限 8 MiB。舞台会执行这个脚本，格式和 CRC 检查无法验证来源，请勿使用别人转发的压缩包。
3. 两项都保存在 `data/dependencies/live2d/`。安装后无需联网加载它们。要更换 Core，请在同一位置展开更换选项。退出程序，准备有权使用的角色目录（根目录含一个 `.model3.json`），从程序目录的 PowerShell 执行下方命令。

```powershell
.\Import-Model.cmd --model-dir "D:\Characters\Example"
```

导入工具会写入 `data/web/public` 并合并 `data/config.local.json` 的 `modelUrl`，无需重建前端。可以先导入模型再配置语音，试听无需安装 Live2D 组件。重新启动 CueTori，并刷新已打开的 OBS 浏览器源。普通模型导入不会运行 ZIP 中的脚本来检查参数。需要离线提取参数或按参数自动匹配扩展表情时，可在命令中追加 `--core` 并指定从官方 SDK 解出的可信脚本路径，这会在 Node 里执行该脚本并替换 Core。启动时可指定独立端口和状态目录，例如 `.\CueTori.exe --port 19888 --runtime-dir "D:\CueTori State"`。默认状态、桌面配置和内核日志在 `data/runtime`，其中 `desktop-kernel.log` 可用于排查缺少的组件。

## FFmpeg 对应源码

主包中的 `ffmpeg.dll` 来自 Electron 44.9.1。需要查阅或修改时，可在同一下载位置获取 `CueTori-ffmpeg-source-electron-44.9.1-2b68d2ba.zip`。它包含 FFmpeg 源码、许可、Electron 补丁和构建说明，运行 CueTori 无需下载或解压此包。

## 升级与隐私

退出程序后把新版本解压到新的空目录，安装所需组件，再从旧版复制自己的 `data`。保留旧目录以便回退。旧版无法读取含 `basicReplyFilter` 的新设置，回退时请使用旧版原有的 `data`。不要同时运行使用同一个状态目录的实例。切勿转发使用过的整个目录，`data` 可能含密钥、登录信息、操作员令牌、记忆与个人资源。分享请用原始归档。

`desktop.sha256`、`python.sha256`、`cosy.sha256` 分别记录组件初始文件。第三方说明在 `resources/app/THIRD_PARTY.md` 与 `resources/app/LICENSES`，Electron 和 Chromium 许可在程序目录。
