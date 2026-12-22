# 参与 CueTori

第一次参与，可以从复现一个问题、改一段不清楚的说明，或分享一次硬件实测开始。没有独显、直播账号或模型权重，也能运行快速测试和构建前端。

## 反馈问题和建议

先[搜索已有 Issue](https://github.com/Orange-CJ/CueTori/issues)。同一个问题有新线索时，直接补充到原讨论即可。

| 你想做什么 | 选择入口 | 最有用的信息 |
| --- | --- | --- |
| 排查下载、启动或使用故障 | [Bug 报告](https://github.com/Orange-CJ/CueTori/issues/new?template=bug-report.yml) | 版本、最短复现步骤、预期和实际结果。没能解压时可填 ZIP 文件名。 |
| 分享某台机器的实测 | [硬件兼容性反馈](https://github.com/Orange-CJ/CueTori/issues/new?template=hardware-compatibility.yml) | 显卡、驱动、实际听到了什么、最先失败的步骤。成功也欢迎。 |
| 提议新功能或改进操作 | [功能建议](https://github.com/Orange-CJ/CueTori/issues/new?template=feature-request.yml) | 描述具体场景和期望结果。大改动建议先对照[路线图](docs/ROADMAP.zh-CN.md)讨论范围。 |

**Issue 和 PR 都公开可见。** 用虚构弹幕举例。截图和报错只保留相关部分，遮住用户名、私人路径、密钥、Cookie、登录二维码和操作员链接。不要上传完整日志、配置文件、录音、音色文件或用过的 `data/` 目录。涉及作品署名或授权，请看[创作者权益说明](docs/CREATOR-RIGHTS.zh-CN.md)。

## 从源码开始

Fork 仓库，以 `Orange-CJ/CueTori` 最新的 `main` 为起点新建主题分支。请将开发目录和直播目录分开。**只改文档可以跳过安装**，检查链接、命令、截图和差异即可。

代码开发推荐 Windows x64、Git 和 Node.js 22.x（至少 22.12）或 24.x。在仓库根目录打开 PowerShell，首次检出后运行以下命令。

```powershell
npm ci
npm run check
npm run test:quick
```

想看界面时运行 `npm run build:rehearsal`，双击生成的 `web/dist/rehearsal.html`。它使用预设台词，适合检查试播页的表情、字幕和打断。首次语音配置需要[便携版](docs/PORTABLE.zh-CN.md#首次语音配置)。

## 找到代码和测试

从[一条弹幕的处理路径](ARCHITECTURE.zh-CN.md#一条弹幕怎样变成回复)看各模块怎样协作。改动跨进程消息时，一起检查 [contracts/](contracts/)、发送端、接收端和重连后的状态。

| 改动范围 | 先看 | 相关测试 |
| --- | --- | --- |
| 首次配置与 WAV 制音 | [向导界面](web/src/rehearsal/VoiceSetup.tsx)、[语音配置](desktop/voiceSetup.mjs)、[音色提取](desktop/voiceExtract.mjs) | [desktop-cli](tests/desktop-cli.test.ts) |
| 弹幕选择和排队 | [消息聚合](server/Window.ts)、[回复队列](server/ReplyQueue.ts) | [turn-queue](tests/turn-queue.test.ts) |
| 合成与播放 | [合成管线](server/TTSPipeline.ts)、[声卡输出](server/DeviceSink.ts)、[设备进程](workers/device.py) | [tts](tests/tts.test.ts)、[device](tests/device.test.ts) |
| 角色与 OBS 画面 | [舞台控制器](web/src/stageController.ts) | [stage-sync](tests/stage-sync.test.ts) |
| 插件 | [插件协议](docs/PLUGIN-HOOKS.zh-CN.md)、[宿主](server/PluginHost.ts) | [plugin-host](tests/plugin-host.test.ts)、[plugin-hooks](tests/plugin-hooks.test.ts) |

快速测试只覆盖部分模块。修复 Bug 时，尽量先用相关测试复现，再验证修复。例如，改了首次配置的路径检查，可以单独运行下面两条命令。这里的向导测试会模拟语音和设备进程。

```powershell
node --check desktop/voiceSetup.mjs
node --import tsx --test tests/desktop-cli.test.ts
```

改了前端请运行 `npm run build`。跨模块改动可以用 `npm test` 跑完整 Node 测试。改动 Python Worker 时，推荐用 Python 3.11 或 3.12。首次运行先创建虚拟环境，安装依赖时需要 Git 和网络。

```powershell
python -m venv .venv
.venv/Scripts/python -m pip install -r workers/requirements.txt -r workers/requirements-test.txt
.venv/Scripts/python -m pip check
.venv/Scripts/python -m unittest discover -s tests -p "*_test.py" -v
```

更多检查见 [CI 工作流](.github/workflows/check.yml)和[回归层次](docs/DIAGNOSTICS.zh-CN.md#回归层次)。手动启动内核时，请指定独立的 `--config`、`--runtime-dir` 和空闲的 `--port`。`--demo` 和弹幕回放可能调用模型服务，也可能写入记忆。

## 提交 Pull Request

1. 一个 PR 聚焦一个问题，按功能拆分提交。标题可以参考 `fix(setup): 保留重新检查前选择的录音`。配置、参数或用户操作有变化时，同步更新示例和说明。
2. 用 `git status --short` 核对范围，按文件暂存后检查 `git diff --cached` 和 `git diff --cached --check`。公开提交前确认作者邮箱，想隐藏私人邮箱可用 GitHub 提供的 noreply 地址。
3. 保留 [MIT 许可](LICENSE)和[第三方声明](THIRD_PARTY.md)。新增依赖或素材时说明来源、版本、授权和署名。请勿提交第三方角色、模型权重、Cubism Core、个人配置、运行数据或打包产物。
4. 向 `Orange-CJ/CueTori` 的 `main` 发起 PR。按[模板](.github/pull_request_template.md)写清改动影响、验证结果和未测项。还在等真机复测时可以先开草稿。

例如，改动涉及声音时，可以写「向导模拟测试通过，耳机听到完整短句，未测 OBS」。只通过预检时请写「预检通过」，不用为了提交 PR 开播。
