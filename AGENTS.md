# AGENTS.md

本仓库是 Windows 上的 AI 虚拟主播程序。先按任务找到负责状态的模块，再看调用方和对应测试。
保持常规 CI 在没有角色、音色、模型权重或直播凭据的环境中也能运行。

## 公开版的同步边界

- 本仓的公共功能以 `Orange-CJ/CueTori` 已合并的 `main` 为基线。功能、修复和发布准备分别使用主题分支，Codex 新分支默认使用 `codex/` 前缀。草稿 PR、未合并分支和本地试用包不能计入已合并功能。
- 与独立的自用仓协作时，公共能力优先在本仓实现和验证。自用仓按已合并的公开提交回迁，保留自己的架构和本机适配。反向移植仅提取通用改动及测试，不合并私有历史，不引入个人配置、角色资源、设备标识或本机路径。
- 推送前复核目标远端、分支、待推的每个提交及文件内容。维护者从自用环境向公开仓提交时，核对作者和提交者均使用 GitHub noreply 邮箱。只推指定分支。开 PR 默认用草稿，合并前核对目标、最新提交和检查结果。推送或合并后重新核实远端指向。
- 正式打包使用干净的公开版检出，记录来源提交和组件校验结果。不要从使用过的直播目录重新打包。

## 版本管理与 Agent 协作

### 开工先确认归属

在准备修改的目录中运行以下只读检查。记录仓库根目录、Git 公共目录、当前分支、起点提交、目标分支和已有改动。

```powershell
git rev-parse --show-toplevel --path-format=absolute --git-common-dir HEAD
git status -sb -uall
git branch -vv
git worktree list
```

- 同一仓库的 worktree 共用 Git 公共目录，各自有独立的工作文件和暂存区。目录嵌套、分支名和聊天记录都不能证明仓库归属。新 worktree 不会继承未提交改动。
- 比较同仓分支时用 `git rev-list --left-right --count main...HEAD`。左列是当前分支落后的提交数，右列是领先数。再看 `git log --oneline main..HEAD` 和 `git diff --stat main...HEAD` 确认实际功能。跨独立仓库按文件、调用链和测试比较。
- `origin/*` 是本地缓存。需要确认云端时先核对远端地址，再用 `git ls-remote --heads origin` 查实际指向，另查 PR 的草稿、合并和 CI 状态。无法联网就标明未核实。

### 分工与交接

- 每项独立的并行开发任务使用单独分支和 worktree，从明确的已提交基线创建。新 worktree 放在其他仓库目录之外。接续同一任务时先核对原分支、工作目录和未提交改动。
- 主 Agent 明确目标仓库、基线、各自负责的文件和验证范围。共享契约和重叠文件指定一个写入者。其他 Agent 只处理分配范围，由主 Agent 复核差异、决定集成顺序并在集成后复验。
- 保留用户和其他 Agent 的改动，包括未跟踪文件。遇到重叠修改先核对归属，不擅自覆盖、重置、清理或暂存他人工作。需要依赖未提交改动时，先协调交接或在获准后固定为提交。
- 获准提交时按功能拆分，相关测试和文档随改动提交。按路径或片段暂存，复核 `git diff --cached --stat`、`git diff --cached` 和 `git diff --cached --check`。用户要求暂不提交时，明确列出仍在工作区的文件。
- 交接写清仓库和 worktree、分支、起点与当前提交、功能范围、待提交文件、验证结果与未验项、PR 和合并状态、下一步及负责人。对外内容省略本机路径和私有信息。

### 集成与清理

- 同步已有主线前检查工作区和提交祖先关系。能快进时用 `git merge --ff-only`，出现分叉先查两边独有提交，保留双方历史。区分本地提交、推送、开 PR、合并、发布和删除远端分支，逐项遵守用户授权。
- 清理前确认工作已交接、分支已合入目标主线，并逐个检查 worktree 的已修改、未跟踪和忽略文件。用 `git merge-base --is-ancestor` 核实包含关系。无法确认时保留分支，先保护验收资料、录制和用户数据。
- 获准清理本地时，用 `git worktree remove` 和 `git branch -d`，不强删。失效登记先用 `git worktree prune --dry-run --verbose` 核对。完成后复查分支、worktree 和工作区状态。

## 先隔离运行数据

- 排查配置时先读 [config.example.json](config.example.json)。已有运行目录的 `settings.json` 会覆盖部分配置默认值，例如人设。
- 测试实例使用独立的 `--config`、空闲的 `--port` 和新的 `--runtime-dir`。桌面端的 `desktop-profile/` 也随运行目录隔离。
- `--input` 回放会写入记忆和撤回记录，不要复用直播目录。`--demo` 仍可能请求外部模型。
- 用虚构弹幕做回归。发送真实观众数据、调用付费服务、操作直播实例、播放或录制音频前，先确认任务已授权相应操作。
- 排查缺失依赖时报告检查路径、缺失项和受影响的功能。不要自动安装系统依赖、修改 PATH 或更改用户的设备和 OBS 设置。

## 按任务找入口

| 改动 | 先读 | 相关回归 |
| --- | --- | --- |
| 启动参数、桌面连接 | `server/config-source.mjs`、`desktop/cli.mjs`、`desktop/main.mjs` | `tests/desktop-cli.test.ts`、`tests/desktop-auth.test.ts` |
| 弹幕来源 | `server/DanmakuInputManager.ts`、`server/BliveChatInput.ts`、`workers/bili.py`、`workers/blivechat.py` | `tests/blivechat.test.ts`、`tests/blivechat_bridge_test.py`、`tests/bili_cookie_test.py` |
| 选题、付费顺序、撤回 | `server/DanmakuClient.ts`、`server/Window.ts`、`server/ReplyQueue.ts` | `tests/danmaku.test.ts`、`tests/turn-queue.test.ts`、`tests/turn-revocation.test.ts`、`tests/memory-and-revocation.test.ts` |
| 调度、生成、打断与试听 | `server/TurnCoordinator.ts`、`server/turn/LiveReply.ts`、`server/turn/LocalSpeech.ts`、`server/turn/types.ts` | `tests/turn.test.ts`、`tests/turn-preemption.test.ts`、`tests/turn-provider.test.ts`、`tests/turn-local.test.ts`、`tests/trace.test.ts` |
| 历史、观众画像、提示词 | `server/ContextManager.ts`、`server/memory/ViewerProfiles.ts`、`server/memory/prompt.ts` | `tests/context.test.ts`、`tests/memory-and-revocation.test.ts` |
| 模型请求、工具续轮、超时 | `server/LLMStreamWorker.ts`、`server/TurnWatchdog.ts` | `tests/turn-watchdog.test.ts`、`tests/turn-tools.test.ts`、`tests/turn-stream.test.ts` |
| 流式正文、表情与过滤 | `server/TurnTextStream.ts`、`server/ContentSafety.ts`、`server/SentenceStream.ts` | `tests/turn-emotion.test.ts`、`tests/turn-safety.test.ts`、`tests/sentence.test.ts` |
| 合成、播放回执 | `server/TTSPipeline.ts`、`server/PlaybackSession.ts`、`server/DeviceSink.ts` | `tests/tts.test.ts`、`tests/device.test.ts`、`tests/turn.test.ts` |
| 操作台命令与持久化 | `server/transport/control.ts`、`server/OperatorCommands.ts`、`server/StandaloneWSServer.ts` | `tests/turn-commands.test.ts`、`tests/memory-and-revocation.test.ts`、`tests/ws.test.ts` |
| HTTP 路由与鉴权 | `server/transport/HttpRoutes.ts`、`server/StandaloneWSServer.ts` | `tests/ws.test.ts`、`tests/desktop-auth.test.ts`、`tests/static.test.ts` |
| 舞台与 OBS | `server/StandaloneWSServer.ts`、`web/src/stageController.ts`、`web/src/Live2DHost.ts` | `tests/ws.test.ts`、`tests/stage-sync.test.ts`、`tests/stage-transitions.test.ts` |
| 本地插件 | `contracts/plugin.ts`、`server/PluginHost.ts`、`server/plugins/config.ts`、`server/PluginRPC.ts` | `tests/plugin-host.test.ts`、`tests/plugin-hooks.test.ts` |

内核从 [server/main.ts](server/main.ts) 组装各模块。跨进程改动先顺着[一条弹幕的处理路径](ARCHITECTURE.zh-CN.md)找到两端。
音频提交要同时看 `server/DeviceSink.ts` 和 `workers/device.py`。

## 改动时保留的行为

### 队列与撤回

- 付费消息优先于普通弹幕。同样置顶状态和排序等级下，付费消息按首次到达顺序处理。
- 合并礼物保留最早顺位，过期时间按最近一次到达计算。
- 付费回复重新入队前要检查设备是否已经接受音频（`firstAccepted`）。已经接受就不能重排。重排时换播放 ID，保留原事件和顺位，避免重复结算。
- 操作员发 `BARGE_IN` 时，`scope` 为 `current` 才保留聚合窗口和待回复队列。`all` 或省略 `scope` 都会清空两者。
- 停止单次演示用 `stop_demo` 并匹配演示 ID。演示接口的 `interrupt` 会全局打断，不能用来替代 `stop_demo`。
- 醒目留言（SC）的撤回按来源、房间和原始事件 ID 匹配。长 ID 按字符串处理，避免转成 `Number` 丢失精度。检查聚合窗口、排队项、当前轮、结算记录和持久化记忆，重启后也不能恢复已撤回的内容。

### 生成与播放

- `server/LLMStreamWorker.ts` 区分思考片段和正文。思考片段只发给操作员。正文依次经过内容过滤、分句和合成，测试过滤词跨分片的情况。
- 分开记录首块 PCM、设备接受和预计起播。字幕发出、PCM 合成完成或设备接受都不足以证明一句已经播完。
- 记忆中的已播正文取自 `PlaybackSession.confirmedText(pipeline)`。后一句到达设备起播时刻才确认前面的句子，正常结束回执确认尾句。
- 打断时按截止时刻计算已播部分。测试取消后设备回执和音频迟到的情况，避免上一轮的内容进入下一轮。

### 协议、权限与舞台

- 变更 `contracts/` 时一起检查边界解码、发送方、接收方、角色权限和重连快照。外部输入在入口校验，内部沿用已验证的类型。
- 内核默认监听 `127.0.0.1`。控制指令、`/plugins/admin` 和 `/metrics?diagnostics=1` 只对操作员开放。验证未登录的舞台无法执行这些操作。
- Electron 和 OBS 共用舞台代码。切换模型时检查试用、确认、回退和断线重连。按模型 ID 和版本检查回执，避免旧视口快照覆盖新操作。
- 接入通过标准流通信的 Worker 时复用 `server/WorkerProcess.ts`。标准输出只传协议帧，日志走标准错误。覆盖异常退出、取消和写入背压。
- 改 Cosy 请求时同时核对 `server/CosyEngine.ts` 和 `workers/cosy-worker.cpp`。帧长度按序列化后的 UTF-8 字节数计算。
- 插件清单的 `grant` 限制协议能力，无法隔离本机文件或网络访问。只运行可信插件。
- 梗百科以 `plugins/meme-wiki/entries.json` 为内置初始词库。用户编辑写到运行目录，已有用户词库优先。保留排他锁、版本冲突检测和原子替换。

## 按改动选择验证

在仓库根目录用 PowerShell 运行。Node.js 使用 22.x（至少 22.12）或 24.x，Python 推荐 3.11 或 3.12。
新检出且需要安装项目依赖时运行 `npm ci`。Python 环境见[环境准备](docs/USAGE.zh-CN.md#环境准备)。

| 范围 | 命令 |
| --- | --- |
| TypeScript 类型检查 | `npm run check` |
| 单个 Node 测试，按上表换文件名 | `node --import tsx --test tests/turn.test.ts` |
| 快速回归 | `npm run test:quick` |
| 完整 Node 回归 | `npm test` |
| Python 回归 | `.venv/Scripts/python -m unittest discover -s tests -p "*_test.py" -v` |
| 前端构建 | `npm run build` |

- 快速回归只覆盖部分模块。改队列、鉴权或插件时另跑相关测试。改 `.mjs` 时按 [CI](.github/workflows/check.yml) 对相关文件运行 `node --check`。
- Python 回归需要 `workers/requirements.txt` 和 `workers/requirements-test.txt`。`tools/acceptance-sandbox.ps1` 需要 PowerShell 7.2 及以上。其余脚本按 CI 检查 Windows PowerShell 5.1 语法。
- 纯文档改动核对路径、链接、命令和 Git 差异即可。修改启动或配置行为时同步示例和使用指南。
- 有独立配置时可运行 `node tools/accept.mjs doctor --config config.local.json` 做预检。它不验证实际推理和播放。
- 原生 CLI 测试用 `COSY_WORKER_EXE` 指定程序。原生推理协议测试由 `COSY_NATIVE_TEST_EXE` 启用，需另备 GPU、权重和参考音色。
- 报告实际跑过的检查、失败和跳过项。设备预计起播、WASAPI 回环测得的声音、OBS 录制结果分别记录。CI 通过不能证明真机链路通过。

## 提交前检查

- 先用 `git status --short` 查改动，只暂存本次任务涉及的文件或片段。再用 `git diff --cached --stat` 和 `git diff --cached` 复核。
- 不提交 `.env`、`config.local.json`、登录链接、Cookie、操作员令牌、运行目录、真实弹幕、录音或本地开发日志。示例、测试和报错摘录也要脱敏。
- 模型权重、参考音色、角色模型、贴图、动作和 Cubism Core 由使用者自行准备。不要为消除构建提示而下载或打包这些资产。
- `web/public/`、`web/src/modelParams.generated.ts` 和 `web/dist/` 保持在版本库外。缺少 Core 时前端仍可构建，运行舞台前按[模型导入](docs/USAGE.zh-CN.md#模型导入)准备资源。
- 保留 [MIT 许可](LICENSE) 和[第三方说明](THIRD_PARTY.md)。引入依赖或素材时核对来源、授权和分发范围。

## 进一步阅读

- [文档索引](docs/INDEX.zh-CN.md)和[功能与验证边界](IMPLEMENTATION.zh-CN.md)
- [插件协议、权限与示例](docs/PLUGIN-HOOKS.zh-CN.md)
- [回归层次和原生测试](docs/DIAGNOSTICS.zh-CN.md#回归层次)
- [隔离首声和长稳验收](docs/USAGE.zh-CN.md#隔离首声和长稳验收)
