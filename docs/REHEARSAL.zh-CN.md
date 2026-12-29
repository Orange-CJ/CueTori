# 离线试播与 PNG 角色

先用应声雀看一条弹幕怎样变成表情、口型和字幕。试播用六条虚构弹幕和预设台词，不启动内核，不连接直播间、LLM 或 CosyVoice3，也不需要 Live2D、CUDA 或用户素材。

## 从源码打开

在项目根目录安装锁定依赖，然后只构建试播页。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run build:rehearsal
```

双击 `web/dist/rehearsal.html`。第一次安装依赖通常需要联网，生成的 HTML 可以单独复制到离线机器。构建试播页不会清空现有前端目录、读取 Vite 环境文件或复制 `web/public`。完整的 `npm run build` 也会生成它。请从文件系统直接打开，不要用内核的 HTTP 地址加载这个内联脚本页面。

[准备好 Electron](USAGE.zh-CN.md#环境准备) 后，也可以运行 `npm run rehearsal`。桌面版多了两个选项，分别是本机中文朗读和使用向导中的文件检查。Windows 便携版可以双击全新主包内的 `CueTori.exe` 或显式运行 `.\CueTori.exe --rehearsal`。

## 试播操作

- 点「开始试播」依次看完六轮。点任意一条弹幕可单独播放，点「打断」停止当前音频和后续连播，同时收起字幕。页面没有其他控件聚焦时，空格键可开始或打断。
- 默认静音。声音菜单可以选电子鸟鸣，**有声试播使用系统默认输出，独立于直播的 `device` 设置**。切换声音会停止当前试播。静音时用同一段鸟鸣的波形驱动口型。
- 选择 **English** 后，虚构昵称、弹幕和回复字幕切换为英文。选择 **Local Mandarin** 时仍朗读中文，字幕同时显示中文原句和英译。切换界面语言不打断当前试播。
- Windows 桌面版选择「本机普通话朗读」并开始试播后，会通过 Windows PowerShell 和 System.Speech 在内存中朗读固定中文台词。不传入观众或用户文字，不保存语音。缺少本机普通话声音或音频输出不可用时，会提示并继续静音试播。
- 全新便携版可打开[首次语音配置](PORTABLE.zh-CN.md#首次语音配置)。点开后会用包内 Python 列出声卡。可从 WAV 本地制作音色，提取模型支持按需下载或离线导入。选择「检查并试听」才会运行预检、加载合成模型和播放语音。确认听到后可以创建本地配置。
- 手动试播的「使用向导 → 检查本机」只读检查本地配置、文件和 GGUF 文件头，不读取 `.env`，也不执行配置里的程序或切换设备。仅配置在 `.env`、系统 PATH 或链接目录中的依赖需要手动核对。设备显示「已指定」仅表示填写了编号。
- `--rehearsal` 可搭配 `--runtime-dir` 隔离桌面档案，或用 `--config` 指定向导要检查的本地 JSON。桌面试播只使用该目录中的 `rehearsal-profile`，不读写直播记忆和舞台设置。

**现有的 `--demo` 仍是内核演示与验收模式，可能请求真实模型或向设备播放。** 测试直播环境请按[预检与试听](QUICKSTART.zh-CN.md#预检与试听)操作。试播页不能验证显卡、声卡、OBS、网络或语言模型速度。

## 在真实舞台上使用应声雀

正常启动 CueTori，打开「皮套 → 舞台角色 → 使用应声雀」。控制台会先试载并请求内核保存，再将选择同步给 OBS。也可以在新配置中指定 `"modelUrl": "builtin:cuetori"`。启动时已有的舞台状态优先，换角色请使用控制台。

角色会看向弹幕，按实际播放时间切换表情。呼吸、眨眼、口型和翅膀动作均在本地计算。OBS 浏览器源仍使用 `http://127.0.0.1:8787/?mode=obs`，需要嵌入字幕时追加 `&subtitle=1`。按实际端口替换 8787，声音单独采集一次。

## 两张透明 PNG 换自己的角色

准备画布大小和人物位置一致的闭嘴图 `idle.png`、张嘴图 `talk.png`。在同一目录新建 UTF-8 文件 `star.pngtuber.json`，内容如下。

```json
{
  "version": 1,
  "neutral": { "idle": "idle.png", "talk": "talk.png" }
}
```

| 使用方式 | 三个文件的存放目录 |
| --- | --- |
| 源码开发 | `web/public/models/star/`，内核使用 `--dev` |
| 源码正式运行 | 放入 `web/public/models/star/` 后执行 `npm run build` |
| Windows 便携版 | `data/web/public/models/star/`，无需重建 |

在控制台的「皮套 → 舞台角色」填写 `/models/star/star.pngtuber.json`，点击「加载模型」。用拖动、滚轮、双击回中或视口面板调整构图。在 OBS 中独立确认画面。PNG 目录直接按表格放置，`Import-Model.cmd` 仅用于 Live2D。

### 增加表情和前后景

```json
{
  "version": 1,
  "back": "tail.png",
  "neutral": {
    "idle": "idle.png",
    "talk": "talk.png",
    "blink": "blink.png",
    "talkBlink": "talk-blink.png"
  },
  "happy": { "idle": "happy/idle.png", "talk": "happy/talk.png" },
  "front": "desk.png"
}
```

- 从下到上依次绘制 `back`、表情图、`front`。身体随音量、视线和呼吸轻微移动。前后景相对角色画布固定。
- 支持 `neutral`、`happy`、`surprised`、`sad`、`angry` 和 `pout`。没有设置的表情使用整组 `neutral`。单独配置的表情至少填 `idle`，缺少 `talk` 时说话用 `neutral.talk`。未提供对应闭眼图时保持当前睁眼图。
- 只写实际存在的图片。图片路径使用当前目录或子目录下的相对文件名，分隔符为 `/`。不接受外部链接、绝对路径或上级目录。所有图片宽高一致，每边最多 4096 像素，每张最多 16 MiB。按不同路径累计不超过 33,554,432 像素。JSON 最多 2 MiB。
- 内核检查路径、文件头和尺寸，舞台还会解码图片。试载失败先修正文件，再重新加载。请勿把私人立绘、配置、音色、SDK 或已经运行过的目录提交或转发。

[应声雀绘制代码](../web/src/png/bird.ts)、[电子鸟鸣](../web/src/rehearsal/sound.ts)和[虚构台词](../contracts/rehearsal.mjs)由本项目提供，按仓库的 [MIT 许可](../LICENSE)使用。用户导入的角色、声音和第三方组件分别遵循其自身授权。
