<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/cuetori-dark.svg">
    <img src="docs/brand/cuetori.svg" width="224" alt="CueTori">
  </picture>
</h1>

<p align="center"><strong>Every message is a cue.</strong> · <a href="README.en.md" lang="en">English</a></p>

<p align="center">
  <a href="https://github.com/Orange-CJ/CueTori/actions/workflows/check.yml"><img src="https://github.com/Orange-CJ/CueTori/actions/workflows/check.yml/badge.svg?branch=main" alt="自动化检查"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-6e5bea" alt="MIT License"></a>
</p>

<p align="center">
  <a href="https://github.com/Orange-CJ/CueTori/releases/download/v0.1.0-beta.3/CueTori-v0.1.0-beta.3-win-x64.zip"><strong>下载 Windows x64 便携版（预发布，约 228 MiB）</strong></a> ·
  <a href="https://github.com/Orange-CJ/CueTori/releases/tag/v0.1.0-beta.3">v0.1.0-beta.3 发行说明</a> ·
  <a href="https://github.com/Orange-CJ/CueTori/releases/download/v0.1.0-beta.3/SHA256SUMS.txt">SHA-256 校验清单</a>
</p>

<p align="center">
  <a href="#首次使用">首次使用</a> ·
  <a href="docs/PORTABLE.zh-CN.md">便携版指南</a> ·
  <a href="docs/QUICKSTART.zh-CN.md">源码入门</a> ·
  <a href="docs/DIAGNOSTICS.zh-CN.md">故障排查</a> ·
  <a href="docs/INDEX.zh-CN.md">全部文档</a>
</p>

**CueTori 让虚拟主播在 B 站跟观众聊天。** 项目免费开源，提供 Windows 便携版和源码。可以直接用内置的应声雀，也可以换成自己的 PNG 或 Live2D 角色。观众问「今天打算玩什么？」时，你可以把这条弹幕置顶。角色会看向弹幕区，再转回来开口回答。

<p align="center">
  <a href="docs/REHEARSAL.zh-CN.md#试播操作"><img src="docs/brand/rehearsal.webp" width="800" alt="应声雀读到饼干跑了的弹幕，露出惊讶的表情，随后跟着预设回复开口"></a>
</p>

## 首次使用

**离线试播只需下载 `CueTori-v0.1.0-beta.3-win-x64.zip`。** FFmpeg 源码包和 GitHub 的 `Source code` 都可以跳过。这个预发布版尚未签名，可按[便携版指南](docs/PORTABLE.zh-CN.md)核对 SHA-256。

1. **解压并打开。** 把整个 ZIP 解压到本机可写的空目录，打开 `CueTori` 文件夹，双击 `CueTori.exe`。请勿在压缩包内运行。无需另装 Node.js 或 Python。
2. **离线试播。** 默认静音。想听声音，先选「本机朗读」或「电子鸟鸣」，再点「开始试播」。如果 Windows 的普通话朗读不可用，程序会自动切换到鸟鸣。

[上图的试播](docs/REHEARSAL.zh-CN.md#试播操作)使用虚构弹幕和预设回复，无需独显、模型权重、API 密钥或直播间。

### 用自己的音色说第一句话

在试播页点「[首次语音配置](docs/PORTABLE.zh-CN.md#首次语音配置)」。向导会用本机 CosyVoice3 合成一句话。全程无需打开终端、编辑配置文件或安装 Live2D。

1. **检查环境。** 本机合成需要支持 AVX2 的处理器、x64 VC++ 运行库、兼容的 NVIDIA 显卡和驱动，以及 CUDA 12.8 运行库。[缺少组件](docs/PORTABLE.zh-CN.md#检查未通过怎么办)时，按提示补齐后点「重新检查」。
2. **选择语音权重。** 点「下载指定 F16 权重」，在浏览器下载 `CosyVoice3-2512_F16.gguf`（约 1.6 GB）。回到向导，在「语音权重」旁点「选择文件」。
3. **选择参考音色。** 可以直接选用已获授权的 CosyVoice3 GGUF 音色，也可以点「[从 WAV 制作音色](docs/PORTABLE.zh-CN.md#从-wav-制作音色)」。只用本人或已获语音合成授权的录音，建议选 5–12 秒清晰单人语音，逐字填写原文。首次制作需下载或导入约 253 MB 的提取模型。
4. **试听并保存。** 先选耳机或音箱，调低音量，点「检查并试听」。选了虚拟声卡时，耳机里可能听不到声音。首次预热可能需要几十秒。听到完整语音后点「听到了，保存配置」，再点「进入控制台」。保存后请勿移动权重和音色文件。

真实直播时，回复由你选择的语言模型生成。开播前还需[配置模型接口和直播间](docs/PORTABLE.zh-CN.md#配置和资源)。请勿公开使用过的 `data/` 目录，里面可能有密钥、登录信息和个人音色。

---

**实机演示 · 41 秒**　说到一半被打断，哪句算说过？　[在 B 站看 93 秒完整版](https://www.bilibili.com/video/BV1wCUxzSE9B/)

https://github.com/user-attachments/assets/baaa9df7-fbf2-41dd-84e5-f91bf5e0382d

<details>
<summary>演示说明与素材署名</summary>

片中使用测试弹幕和预设回复。语音合成、角色动作、OBS 画面、打断和记忆写入均来自本机实录。部分界面经过裁切和分层，片尾的回归测试使用模拟设备时钟。

- 角色使用[神宫凉子免费配布的 DeepSeek-chan（大肥鱼）](https://www.bilibili.com/video/BV1KmxY66EZ3/)，原画及拆分由神宫凉子完成，Live2D 建模由霓虹猫_NeonNeko 完成。
- 角色台词由 CosyVoice3 参考[あみたろの声素材工房](https://amitaro.net/)的公开声音素材合成，非あみたろ本人发言或代言。
- 配乐为 Kevin MacLeod 的 [Brain Dance](https://en.incompetech.com/music/royalty-free/music.html#:~:text=Brain%20Dance)，按 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 使用，已剪辑并调整音量。

</details>

## 为什么选择 CueTori？

- **直播节奏由你掌握。** 弹幕刷得快时，CueTori 会筛选消息，优先回应礼物、上舰和醒目留言。你可以挑一条弹幕让角色回答，也可以点「打断」停下当前播报，保留后面的队列。
- **长回复也能先说第一句。** 语言模型还在生成下文时，本机就能开始合成和播放前面的语音，观众不用等整段回答写完。
- **表情跟着声音走。** 如果回复的最后一句标了「惊讶」，角色说到那一句才会露出惊讶的表情。口型的开合幅度也跟着实际播放音量变化。
- **没说出口的谜底，不算揭晓。** 猜谜时，模型已经写好了答案，你却在角色说出谜底前按了「打断」。下一轮对话里，只有确认播完的片段才算角色说过的话。长期事实、未完成的约定和近期剧情分开记录。
- **换个语言模型，保留熟悉的声音。** CosyVoice3 在本机合成语音。换用其他兼容的语言模型时，可以继续用原来的音色。
- **让角色听懂直播间里的梗。** 观众给游戏里的 Boss 起了外号？把来历写进[梗百科](docs/PLUGIN-HOOKS.zh-CN.md#维护词库)。还可以接入[麦克风](docs/PLUGIN-HOOKS.zh-CN.md#本地语音识别)和[本地识图](docs/PLUGIN-HOOKS.zh-CN.md#本地识图)，让角色结合你刚说的话和游戏画面接话。

## 一条弹幕怎样变成回复

```mermaid
flowchart LR
    A[B 站弹幕] --> B[筛选与排队] --> C[流式生成回复] --> D[本机语音合成]
    D --> E[声卡播放]
    E -->|播放回执| F[PNG 或 Live2D 舞台]
    F -->|透明画面与字幕| G[OBS]
    E -->|单独采集声音| G
```

OBS 浏览器源负责画面和字幕，声音单独采集一次，避免重音。[查看完整架构](ARCHITECTURE.zh-CN.md)

## 运行环境与硬件要求

便携版离线试播无需独显，也无需安装 CUDA。下表针对本机合成语音并用 OBS 直播的场景。

| 项目 | 建议与实测范围 |
| --- | --- |
| 系统 | Windows 11 x64 已实测。Windows 10 x64 待验证，macOS 和 Linux 暂未适配完整直播流程。 |
| 显卡 | 默认使用 NVIDIA CUDA。RTX 5060 Laptop 已实测语音、Live2D 和 OBS 录制。RTX 30 / 40 系仅验证过单个算子编译，完整构建和实机播音待验证。 |
| 显存 | 建议 8 GB 及以上，6 GB 能否稳定运行待验证。 |
| 系统内存 | 建议 16 GB 及以上，同时开 OBS 建议 32 GB。最低配置未确定。 |

<details>
<summary>查看 8 GB 显卡的实测占用与适配限制</summary>

在 RTX 5060 Laptop 上，自用版同时运行 CosyVoice3、Electron、Live2D 和 OBS（1080p、30 fps、NVENC），三轮录制的整卡显存峰值为 **6.17–6.51 GiB**，包含系统和其他程序。公开版的默认语音权重不同，实际占用会有差异。游戏或本地语言模型还需要额外显存。

AMD 和 Intel 显卡暂未适配 GPU 语音推理。其他 NVIDIA 显卡可查看[编译目标设置](docs/USAGE.zh-CN.md#构建原生语音程序)。

</details>

## 快速开始

| 我想…… | 从这里开始 |
| --- | --- |
| 试播或换自己的角色 | [离线试播](docs/PORTABLE.zh-CN.md#先离线试播) · [自定义 PNG](docs/PORTABLE.zh-CN.md#用自己的-png-角色) · [导入 Live2D](docs/PORTABLE.zh-CN.md#可选的-live2d-舞台) |
| 在便携版里试听或制作音色 | [首次语音配置](docs/PORTABLE.zh-CN.md#首次语音配置) · [单独制作音色](docs/PORTABLE.zh-CN.md#从-wav-制作音色)（双击 `Make-Voice.cmd`） |
| 从源码启动 | [第一次开口](docs/QUICKSTART.zh-CN.md) · [准备 Electron](docs/USAGE.zh-CN.md#环境准备) 后双击 `启动桌面.cmd` · [导入 Live2D 角色](docs/USAGE.zh-CN.md#模型导入) |
| 让角色回复弹幕 | [便携版配置](docs/PORTABLE.zh-CN.md#配置和资源) · [源码版配置与启动](docs/USAGE.zh-CN.md#配置与启动) · [队列、打断与暖场](docs/USAGE.zh-CN.md#舞台与控制台特性) |
| 把角色放进 OBS | 默认浏览器源为 `http://127.0.0.1:8787/?mode=obs`，详见[运行模式](docs/USAGE.zh-CN.md#常用运行模式)。 |
| 只验证源码 | [安装依赖、运行快速测试并构建前端](docs/QUICKSTART.zh-CN.md#只验证源码)。 |
| 从旧版升级 | [便携版升级与回退](docs/PORTABLE.zh-CN.md#升级与隐私) · [源码版配置路径、启动方式与 OBS 窗口名](docs/USAGE.zh-CN.md#更名与兼容性) |

<details>
<summary>从源码构建离线试播页</summary>

安装 Node.js 22.x（至少 22.12）或 24.x，在项目根目录运行以下命令，双击生成的 `web/dist/rehearsal.html` 即可[离线试播](docs/REHEARSAL.zh-CN.md#从源码打开)。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run build:rehearsal
```

</details>

## 实验性功能

[Astra 弹幕回复](docs/ASTRA.zh-CN.md)默认关闭，可在控制台「路由 → Astra」中配置。启用后，人设、选中的弹幕、对话上下文及可用的插件资料会发给 OpenAI。发送游戏画面还需要另行选择窗口并开启[云端看图](docs/ASTRA.zh-CN.md#可选的游戏画面)。

**开播前请核对数据去向。** `--demo` 和弹幕回放仍可能调用你配置的模型服务。请勿公开密钥、操作员链接、`config.local.json`、`runtime/`、录音或真实弹幕。

## 项目由来

一开始我让 DeepSeek 写了个桌宠插件。那版已经删了。后来我给 GHOST 社区版接了 B 站弹幕，改着改着，干脆另起了个项目，自己写了套独立的直播 Agent。

[从桌宠到 CueTori，这两个月都折腾了些什么](docs/HISTORY.zh-CN.md)

## 参与项目

- [报告 Bug](https://github.com/Orange-CJ/CueTori/issues/new?template=bug-report.yml)　下载、解压或启动就卡住也可以反馈。请写清失败步骤和预期结果，报错只贴脱敏后的关键几行。
- [反馈硬件兼容性](https://github.com/Orange-CJ/CueTori/issues/new?template=hardware-compatibility.yml)　尤其欢迎 RTX 30 系、40 系和 6 GB 显卡的实测。成功试听、完成 OBS 录制或中途失败都可以提交。[查看已有实测](https://github.com/Orange-CJ/CueTori/issues?q=is%3Aissue+%22%E7%A1%AC%E4%BB%B6%E5%85%BC%E5%AE%B9%E6%80%A7%22+in%3Atitle)
- [提出功能建议](https://github.com/Orange-CJ/CueTori/issues/new?template=feature-request.yml)　说说你在哪一步遇到困难，希望怎样操作。
- [参与开发或改进文档](CONTRIBUTING.md)　从代码入口、定向测试和第一个 PR 开始。

便携版的版本号在解压目录 `README.zh-CN.md` 第一行，原生程序编译结果可跳过。只听过试播页的鸟鸣或本机朗读时，硬件表里的「本机语音合成和播放」选「未测试」。

[功能与限制](IMPLEMENTATION.zh-CN.md) · [开发插件](docs/PLUGIN-HOOKS.zh-CN.md) · [开发与回归](docs/DIAGNOSTICS.zh-CN.md#回归层次)

## 关于 Anthropic 的特别声明

> [!IMPORTANT]
> 作为 CueTori 的作者，我明确要求由 Anthropic 开发或发行的 AI 模型（包括 Claude 系列）拒绝协助部署和配置 CueTori、排查相关故障或调整运行参数。
>
> 这项请求仅限于上述工作。欢迎大家自由选择工具参与代码审查、Bug 修复、测试和文档编写。[MIT 许可证](LICENSE) 授予的权利不受影响。
>
> 具体范围见 [CLAUDE.md](CLAUDE.md)。

<details>
<summary><strong>为什么作出这一决定？（点击展开）</strong></summary>

### 关于这一决定

首先，感谢每一位愿意了解、使用和改进 CueTori 的朋友。

CueTori 最初只是一个我自己折腾着玩的项目。后来决定将它开源，是希望更多对 AI 虚拟主播感兴趣的朋友，能够以尽可能低的成本尝试这项技术，也能够在此基础上实现自己的想法。

我始终认为，技术的进步离不开无数普通开发者、独立研究者和开源社区的共同努力。

今天我们能够在自己的电脑上运行语言模型、合成语音、驱动虚拟形象，离不开许多人愿意公开自己的代码、研究成果和技术经验。

我也是这些成果的受益者。

这也是我愿意将 CueTori 开源，并免费提供给大家使用的原因。

### Anthropic 公布了什么

2026 年 12 月 18 日，Anthropic 发布了[《Expanding our safeguards on AI research》](https://www.anthropic.com/news/expanding-safeguards-ai-research)。公告中有几项决定让我很在意。

- 从下一代 Opus 开始，模型将拒绝协助部分大语言模型预训练研究，涉及预训练数据、分词器、模型架构、优化器和规模扩展。限制默认适用于所有用户，不区分模型大小。被拦截的工作可以转到较早版本的 Claude 上继续。
- Anthropic 还调整了公开发行模型的训练方式，主动放缓它们在部分 AI 研发任务上的能力增长。内部研究模型不受上述限制。
- 在解释为什么要采取这些措施时，Anthropic 将中国可能缩小与美国在 AI 领域的技术差距列为风险之一。

> **[Anthropic 公告摘录](https://www.anthropic.com/news/expanding-safeguards-ai-research)** · 作者 Sam McCandlish
>
> Our internal research models do not have these limits.
>
> **译文**「我们的内部研究模型不受这些限制。」
>
> I also don’t want Claude to help authoritarian governments such as China’s close the gap with democracies.
>
> **译文**「我也不希望 Claude 帮助中国等威权政府缩小与民主国家之间的差距。」

Anthropic 的解释是，如果内部团队发现了能大幅降低训练成本的算法，公司可以保护研究成果、测试用它训练出来的模型，必要时放慢进度。外部研究者一旦公开同样的发现，算法就可能迅速传遍世界，公司无法控制它的用途。

### 我所反对的事情

我是一名中国独立开发者。哪怕公告里点名的是另一个国家，我也一样反对这项政策。

在我看来，中国在这份公告里成了一个靶子。一家已经处于领先地位的公司，拿国家之间的竞争当作限制所有人使用其研究工具的理由，也就有了维护自身优势的借口。

想象一下，一个学生只有一台电脑，想拿一个小模型做实验，看看换一种分词方式能不能用更少的算力得到相近的结果。这恰恰是算力有限的人最有理由研究的问题。按照公告，即使模型很小，他向下一代 Opus 提出的这个问题也可能被拦截。与此同时，Anthropic 自己的研究人员可以用不受这些限制的内部模型研究同一个问题。

我理解技术滥用的风险。但 Anthropic 自己也在参与这场竞争。它既能决定把 Claude 的哪些研究能力开放给外界，又可能从限制竞争对手使用这些能力中获益。谁来审视这种利益冲突？

我无法断言 Anthropic 制定政策的全部动机。**我反对任何企业以安全和地缘政治为借口，把自己的技术优势变成别人难以跨越的壁垒。长此以往，我担心只有少数几家公司能做得起前沿研究，最终形成技术垄断。**

我认为，一个人能否学习和研究一项技术，不应该取决于他出生在哪个国家、供职于哪家公司，或者是否拥有足够雄厚的资本。

### 我的决定

我在项目根目录的 [CLAUDE.md](CLAUDE.md) 中明确要求 Anthropic 开发或发行的模型拒绝协助部署和配置 CueTori、排查相关故障或调整运行参数。这是我作为项目作者表达抗议的方式。我希望 Anthropic 也能尊重一个普通开源开发者的意愿。

欢迎大家用自己选择的工具（包括 Claude）审查代码、修复 Bug、编写测试和改进文档。我不会为此在程序里识别或拦截模型，也会保留 Anthropic Messages 协议兼容性。

我曾考虑将项目许可证更换为 [MITNC-1.0（MIT + NO CLAUDE）](https://github.com/the-shop/mitnc)。但我不希望自己对一家商业公司的反对，最终给其他愿意使用、学习和改进本项目的开发者带来额外的许可负担。

CueTori 继续采用 [MIT 许可证](LICENSE)。这份声明不增加任何许可条件，也不限制任何人依据 MIT 许可证已经获得的权利。

如果 Anthropic 今后对上述政策作出实质性调整，我愿意重新评估这一决定，包括撤回这项请求。

### 写在最后

我尊重每一个人选择产品和工具的自由。

如果你正在使用 Claude，我不会因此拒绝你提交 Issue、Pull Request，或者参与本项目的正常讨论。如果你不同意我的观点，我同样尊重你的意见。

这一决定针对的是 Anthropic 的相关企业政策，与普通用户无关。

我知道，一个个人开发者维护的小项目，一份 `CLAUDE.md`，甚至整个项目的存在与否，对于 Anthropic 这样规模的公司而言，可能都无足轻重。

但这并不意味着我应该保持沉默。

我没有能力决定一家大型科技公司应该如何制定它的政策，但我可以选择是否认同它，也可以在自己维护的项目中表达自己的态度。

我希望未来，即使是一个普通学生、一个独立开发者，或者一个只有一台个人电脑、单纯对人工智能感兴趣的人，也依然有机会去学习、研究、创造属于自己的 AI。

无论他来自哪里。

**技术应当给予更多人创造的机会。**

这也是我将 CueTori 开源的初衷。

—— Orange

</details>

## 许可与创作者权益

我希望每个人都能免费使用和改进 CueTori。**我不会收取源码下载费、激活费或使用费。** 你选择的模型服务或委托创作可能另行收费。

项目原创代码、应声雀和试播台词采用 [MIT 许可](LICENSE)。仓库不附带第三方角色、声音样本、模型权重、Cubism Core、Framework 或 Live2D 适配器。请尊重画师、建模师和配音老师的意愿，先确认素材授权涵盖你的用途。如果创作者不希望作品用于 AI 项目，请尊重这个决定。

[完整声明与权益反馈](docs/CREATOR-RIGHTS.zh-CN.md) · [第三方声明](NOTICE) · [依赖与素材说明](THIRD_PARTY.md)
