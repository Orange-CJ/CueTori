# 本地组装 Windows x64 便携版

仅在没有个人资料的公开版干净检出上构建。Windows x64、Node 24、Git、7-Zip。只安装锁定依赖，禁用安装脚本。构建账户不配置模型密钥、弹幕登录信息或 Vite 私有变量。每个输出目录必须尚不存在，三个组件分别校验，均不包含 CUDA 运行库。

## 构建完整发行候选

从干净的公开版提交构建。先按[组件输入说明](#逐个组件准备输入)备好原始归档、已审阅的 Python 和 Cosy 组件、Python 清单。使用同一套 Node、npm、7-Zip 和已锁定的依赖复核。命令只操作本地文件，不创建标签或上传附件。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE) { throw 'npm ci failed' }
$inputs = @(
  'D:/out/candidate'
  'D:/in/electron-v44.9.1-win32-x64.zip'
  'D:/in/CueTori-ffmpeg-source-electron-44.9.1-2b68d2ba.zip'
  '--cosy', 'D:/in/cosy'
  '--python', 'D:/in/python'
  '--python-inventory', 'D:/in/python-inventory.json'
)
npm run release:build -- @inputs
if ($LASTEXITCODE) { throw 'build failed' }
npm run release:check -- @inputs
if ($LASTEXITCODE) { throw 'release check failed' }
```

构建时请确保输出目录尚不存在，父目录可写并位于源码和所有组件目录之外。两个命令均需要三组件输入，不使用分包选项 `--zip`。完整输出仅含下列三个文件。

| 文件 | 用途 |
|---|---|
| `CueTori-v<版本>-win-x64.zip` | 普通用户下载。含 Desktop、Python、Cosy 及三份组件清单，解压后只有一个 `CueTori/` 根目录。 |
| `CueTori-ffmpeg-source-electron-44.9.1-2b68d2ba.zip` | 随主程序在同一位置提供的对应源码。 |
| `SHA256SUMS.txt` | 两个 ZIP 的 SHA-256，每行以两个空格分隔摘要和文件名。 |

版本取自根目录 `package.json`，须与 `package-lock.json` 顶层和根包版本一致。使用 `X.Y.Z` 或附加 `-alpha.N`、`-beta.N`、`-rc.N`，例如 `0.1.0-beta.3`。更新时可以使用 `npm version 0.1.0-beta.4 --no-git-tag-version`，复核并提交版本差异后重新构建。若已有同名本地标签 `v<版本>`，须指向当前提交。包内 `README.zh-CN.md` 和 `resources/app/package.json` 均记录版本及完整 Git 提交号。

**复核已有候选。** 第二条 npm 脚本只读输出目录，在同级临时目录重新准备组件。它验证附件名、清单、来源版本、ZIP 目录和重复项，解压后对照独立生成的组件清单逐文件核验，缺失或多余的文件都会报错。只对自己构建的候选运行，不把第三方提供的 ZIP 或清单当作可信输入。保留最后一行 JSON 和试验记录，放在交付目录之外。

### 整包自动冒烟

只对已独立复核的本仓整包运行。此步骤会真实启动包内程序。保持检出版本和提交与包内记录一致，从可信构建日志取得整包的 64 位 SHA-256。不要给来路不明的文件自行生成一个摘要后直接执行。

```powershell
$version = (Get-Content -LiteralPath package.json -Raw | ConvertFrom-Json).version
$zip = Join-Path $inputs[0] "CueTori-v$version-win-x64.zip"
$digest = Read-Host '输入本次构建记录的整包 SHA-256'
npm run release:smoke -- $zip $digest
if ($LASTEXITCODE) { throw 'portable smoke failed' }
```

- 控制程序需要 Git、Node、项目依赖和 Windows PowerShell。脚本把 ZIP 复制到新建的临时目录，校验副本摘要后用 `Expand-Archive` 解压到含中文与空格的路径，检查包版本、提交号和初始数据目录。测试使用独立的用户目录、应用档案和精简的 PATH。
- 检查内置 Python 模块和 WASAPI 枚举，使用包内 Electron 与 tsx 写入并重载测试复盘。记录合成和 WAV 制作分别检测到的 VC++ 状态。只在独立 Node 子进程内把系统目录指向空目录，检查缺库拦截与恢复，未卸载运行库。首次启动与单独制音都使用原始包内程序和本机运行库。
- 脚本短暂打开真实桌面窗口，通过本机临时调试端口检查静音试播、回复字幕、打断、首次环境检查、CUDA 缺失引导、制音入口与退出。它不下载模型，不打开帮助网页，不启动直播内核。运行结束时检查未生成用户配置或内核档案，清理临时目录后打印 JSON。
- 以退出码 0 和末行 `status: PASS` 为准。请分别记录 `vc.host` 和 `vc.simulatedMissing`。主机缺少运行库但界面正确拦截时也可通过。此项不验证全新 Windows、运行库实际载入、显卡推理、真实播音、OBS 或 SmartScreen。

[Portable smoke 工作流](../.github/workflows/portable-smoke.yml) 可在工作流进入默认分支、对应 ZIP 已公开后手动运行。选择构建该 ZIP 的提交对应的分支或标签，输入独立保存的整包摘要。工作流只从本仓对应版本的公开 Release 读取 ZIP，在独立 Windows Runner 上运行同一命令。普通推送与 PR 不需要发行附件。工作流不创建标签、上传文件或发布版本。

### 发行前人工核对

- 确认提交已按发布计划审查，CI 通过，远端标签无冲突。检查签名状态、授权、第三方许可和 FFmpeg 对应源码。SHA-256 可用于比对文件，不能证明发布者身份。
- 从候选 ZIP 解压到新的可写目录，检查[试播、首次配置和 WAV 制音](PORTABLE.zh-CN.md)，再验收声卡、OBS、复盘保存、正常退出、旧版升级与回退。记录 Windows、显卡、驱动和未验证范围。
- 仅交付上述三个文件。不要回收运行过的目录。对最终候选再次执行 `release:check`，确保待发布字节与验收时记录的摘要一致。代码、依赖、签名或附件有改动时重新核验。

## 一次组装并验证

如需内部测试用的独立组件包，使用以下命令。先按[下方说明](#逐个组件准备输入)准备干净输入，确保输出目录的父目录已存在，且位于检出目录和各组件目录之外。命令从当前公开源码提交构建，已跟踪文件有改动或存在未忽略的新文件时会退出。请使用独立检出，保留原有运行目录。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
node tools/build-portable.mjs D:/out/preview D:/in/electron-v44.9.1-win32-x64.zip D:/in/CueTori-ffmpeg-source-electron-44.9.1-2b68d2ba.zip `
  --cosy D:/in/cosy --python D:/in/python --python-inventory D:/in/python-inventory.json
```

- 只做 Desktop 时删除示例最后一行，并去掉上一行末尾的续行符。Cosy 和 Python 也可以单独选装。每个输入目录只放该组件的交付文件。Python 清单放在组件目录之外。
- [组装工具](../tools/build-portable.mjs)调用下方单组件脚本，按提交短哈希命名各自的 7z。追加 `--zip` 可同时生成 ZIP。FFmpeg 对应源码 ZIP 保持原样，所有归档的摘要见输出目录的 `SHA256SUMS.txt`。工具只在本机生成文件，没有上传、打标签和发布步骤。
- 工具按独立审查过的摘要核验 Electron、FFmpeg DLL 和源码包、Node 运行依赖、公开配置样例及选装组件。核查插件、桌面入口和两个网页引用的资源，逐包解到空目录核对清单、文件内容和额外项，检查组件之间的路径冲突。完成全部核验后才创建最终交付目录。
- 当前 Cosy 与 Python 默认采用已审阅组件的 `cosy.sha256`、`python.sha256` 文件摘要。重新构建组件后，先按下方步骤独立核对来源、路径、内容及许可，再将已审阅清单的 SHA-256 传给 `--cosy-sha256` 或 `--python-sha256`。示例命令为 `Get-FileHash -Algorithm SHA256 -LiteralPath D:/review/python/CueTori/python.sha256`。这里的摘要覆盖整个组件清单，与 Python 输入 JSON 的摘要不同。
- 更新 Electron、Node 依赖、示例配置或 FFmpeg 源码包后，重新审查并更新工具中对应的固定摘要。文件校验无法替代源码审查、资产授权核对及解压后的首次启动、合成和播放验收。

## 逐个组件准备输入

```powershell
npm ci --ignore-scripts --no-audit --no-fund
node tools/stage-portable.mjs desktop D:/out/desktop D:/in/electron-v44.9.1-win32-x64.zip
node tools/stage-portable.mjs cosy D:/out/cosy D:/in/cosy
node tools/stage-portable.mjs python D:/out/python D:/in/python D:/in/python-inventory.json
```

- 主包用 Electron 原始归档，对照已锁定 npm 包的 checksums.json。7-Zip 在默认位置或通过 `SEVEN_ZIP` 指定。只复制清单中的三种语言、六个 Node 运行依赖和程序文件。前端关闭 Vite 的 public 与 env 目录。升级前端后按实际输出复核 [Web 许可](../LICENSES/Web-Licenses.txt)。
- Cosy 输入为中立目录中的 `bin/` 和 `licenses/`。按[独立构建步骤](#在独立目录构建-cosy-worker)从固定上游、固定 PCRE2 和[原生构建脚本](../tools/build-cosy-native.ps1)列出的四份默认补丁重建合成组件，整份源码、工具与中间文件都放在无个人标识的路径。使用 `-CudaArch '86-real;89-real;120-real'`，核对实际架构、所需 DLL 和二进制路径。另加入下述 CPU 提取工具。八个程序文件和九个许可及说明文件的名字见[组装脚本](../tools/stage-portable.mjs)。禁止直接复制开发环境 bin。
- Python 输入为从官方 Python 3.12 x64 嵌入包和[锁定的运行依赖](../workers/requirements.lock.txt)单独组装的 `.venv/`，不允许搬运开发环境。清单为独立审阅的 JSON 对象，键为 `.venv/` 开头、使用正斜线的相对文件名，值包含小写十六进制 `sha256`。必须包含解释器、标准库、PortAudio 和第三方许可，并测试插件监督、脚本同目录导入及 UTF-8 通信。
- 每次只在对应输出目录内归档 `CueTori/`。解到全新目录，按组件根目录的 `*.sha256` 核对全部文件及额外项。检查绝对路径、凭据、模型、音频和用户数据，实测首启、显式配置、三窗、退出及选装组件。不要重新压缩曾经运行的目录。

### 在独立目录构建 Cosy Worker

先核对公开仓来源和待用提交。把干净检出保留在 `D:/src/CueTori`，在不带 `.git` 的中立副本根目录执行以下命令。副本需要同一提交的 `tools/`、`workers/` 和[原生构建依赖](USAGE.zh-CN.md#构建原生语音程序)。请按实际位置修改 `$repo`。

```powershell
$repo = 'D:/src/CueTori'
$changes = git -C $repo status --porcelain
if ($LASTEXITCODE -or $changes) { throw 'Expected a clean source checkout' }
$rev = git -C $repo rev-parse --verify 'HEAD^{commit}'
if ($LASTEXITCODE) { throw 'Cannot read source commit' }
$origin = @('-SourceRepository', $repo, '-SourceRevision', $rev)
powershell -NoProfile -File tools/build-cosy-worker.ps1 -VerifySourceOnly @origin
if ($LASTEXITCODE) { throw 'Worker source verification failed' }
powershell -NoProfile -File tools/build-cosy-native.ps1 -CudaArch '86-real;89-real;120-real'
if ($LASTEXITCODE) { throw 'Native build failed' }
powershell -NoProfile -File tools/build-cosy-worker.ps1 @origin
if ($LASTEXITCODE) { throw 'Worker build failed' }
```

预检无需 MSVC 或 CUDA。编译时会再次核对完整的 40 位提交号与指定检出的 `HEAD`，并逐字节比对该提交中的 `workers/cosy-worker.cpp` 和 `workers/cosy-declick.h`。使用 `build-candidate.ps1` 时也可传入同一组 `@origin` 参数。请勿把检出路径或构建日志放入交付目录。

在隔离环境启动新 Worker，核对 `tts.ready` 的 `baseRevision`、`sourceSha256` 与构建输出。组件复用时，Worker 基线可以早于整包提交。另核对实际加载的 EXE 和 DLL 摘要、上游版本、补丁、许可及整份 `cosy.sha256`，再按上文更新已审阅摘要。

## 构建 WAV 提取工具

1. 在独立的中立目录中准备与合成组件相同提交的干净源码，分别置于 `cosy/`（含 `vendor/pcre2`）和 `ggml/`。提取工具无需直播补丁。使用 MSVC x64、CMake 和 Ninja。
2. 下载 [ONNX Runtime CPU 1.24.4 Windows x64](https://github.com/microsoft/onnxruntime/releases/download/v1.24.4/onnxruntime-win-x64-1.24.4.zip)，核对归档 SHA-256 为 `d2319fddfb6ea4db99ccc4b60c85c517bcd855721f5daa6a06d40d7cb2ee2357`，解压到同级的 `onnxruntime-win-x64-1.24.4/`。
3. 运行 `tools/build-voice-extract.ps1 -Root D:/build/extract`，将 Root 改为上述中立目录。仅从 `out/` 取 `cuetori-extract.exe` 和 `onnxruntime.dll` 放入 Cosy 输入的 `bin/`。核查 DLL 和路径，保留原有合成程序。
4. 将 ONNX Runtime 的 `LICENSE`、`ThirdPartyNotices.txt` 和 `Privacy.md` 复制到 Cosy 输入的 `licenses/`，加前缀 `onnxruntime-`，给 LICENSE 加 `.txt` 后缀。将 `cosy/vendor/miniaudio/miniaudio.h` 末尾许可正文保存为 `miniaudio.txt`。不包含 ONNX 模型、录音或生成的音色。

## 同步 FFmpeg 源码

分发 Windows 主包时，将 `CueTori-ffmpeg-source-electron-44.9.1-2b68d2ba.zip` 作为独立附件与主包放在同一下载位置，纳入同一份 SHA-256 清单。升级 Electron 后重新核对以下内容并更新文件名。

1. 从 [Electron v44.9.1 的 DEPS](https://github.com/electron/electron/blob/v44.9.1/DEPS) 取得 Chromium 版本，再从 [Chromium 152.0.7977.167 的 DEPS](https://chromium.googlesource.com/chromium/src/+/refs/tags/152.0.7977.167/DEPS) 取得 `ffmpeg_revision`。本版为 `2b68d2babae73714846961fb0ee47e3b3d2e39a9`。
2. 取该提交的[完整源码](https://chromium.googlesource.com/chromium/third_party/ffmpeg/+/2b68d2babae73714846961fb0ee47e3b3d2e39a9)，核对 Git 树，按 [Electron 补丁清单](https://github.com/electron/electron/tree/v44.9.1/patches/ffmpeg) 应用补丁。保留源码许可、补丁、两份 DEPS、`build/args/release.gn` 和 `all.gn`。检查 Win x64 的 Chrome 编解码配置。
3. 将桌面包 `ffmpeg.dll` 与已核验的 Electron 原始归档逐字节比对。记录 DLL 与对应源码版本的关系，在全新目录核对源码包能还原上述文件。桌面程序不从源码附件加载文件。

[使用说明](PORTABLE.zh-CN.md) · [第三方来源](../THIRD_PARTY.md)
