# CueTori

[简体中文](README.md) · [Download for Windows x64](https://github.com/Orange-CJ/CueTori/releases/download/v0.1.0-beta.5/CueTori-v0.1.0-beta.5-win-x64.zip) · [v0.1.0-beta.5 pre-release](https://github.com/Orange-CJ/CueTori/releases/tag/v0.1.0-beta.5) · [SHA-256 checksums](https://github.com/Orange-CJ/CueTori/releases/download/v0.1.0-beta.5/SHA256SUMS.txt)

CueTori is an open-source virtual host for Bilibili live streams. Pin a chat message, let your language model draft a reply and hear CosyVoice3 speak it locally. You can interrupt a reply mid-sentence. CueTori tracks playback so the next turn can account for how much the audience heard.

[Write your first plugin](docs/PLUGIN-HOOKS.en.md) · **Source checkout only.** Give one reply a custom topic and check what happens when you remove permission. No live account or model required.

[![The built-in bird reacting to a simulated chat message during an offline rehearsal](docs/brand/rehearsal.webp)](docs/REHEARSAL.zh-CN.md#试播操作)

## Interactive test in the current source

The download above is beta.5 and predates this feature. In a build that includes **Interactive test**, open CueTori, choose **English** → **Interactive test**, type a chat and click **Send**. When segment 2 says **Started**, choose **Stop current**. Check **Session memory**, then **Preview feedback**. The default test is silent and works without a GPU, API key or live account. Use `Interactive-Test.cmd` in new portable builds to enter directly, even after configuring the live console.

[Walkthrough and timeout exercise](docs/INTERACTIVE.en.md) · [English bug reports and hardware results](https://github.com/Orange-CJ/CueTori/issues/new?template=feedback-en.yml)

From a source checkout with dependencies installed, run `npm run build:rehearsal`, then `npm run desktop -- --playground`. Use `npm run rehearsal` to try the scripted rehearsal first.

For an authorized channel, see the experimental [Twitch chat reader](docs/TWITCH.md) in the source tree. Only synthetic chat has been tested so far.

## Try the published beta.5 offline

This older package uses Chinese controls.

1. Download `CueTori-v0.1.0-beta.5-win-x64.zip` (about 228 MiB). This pre-release is unsigned. You can check its SHA-256 against the linked manifest. Skip the FFmpeg source archive and GitHub’s source downloads.
2. Extract the entire ZIP into a new writable local folder. Open `CueTori` and double-click `CueTori.exe`. The app includes Python and runs without a separate Node.js installation.
3. Rehearsal starts muted. Choose **本机朗读** (Windows Mandarin voice) or **电子鸟鸣** (bird sounds), then click **开始试播** (start). If Mandarin speech is unavailable, you’ll hear bird sounds.

The demo uses fictional chat and scripted replies. You can try it without a dedicated GPU, API key, model weights or live account.

## Preview a custom voice

For local CosyVoice3 synthesis, you’ll need an AVX2 CPU, the x64 Visual C++ runtime, a compatible NVIDIA GPU and driver, and CUDA 12.8 runtime libraries. We tested Windows 11 x64 with an RTX 5060 Laptop GPU.

1. Open **首次语音配置** (voice setup). Follow the dependency checks. Click **下载指定 F16 权重** to download `CosyVoice3-2512_F16.gguf` (about 1.6 GB), then select it in the wizard.
2. Choose an authorized CosyVoice3 GGUF voice or click **从 WAV 制作音色** to make one. Use 5–12 seconds of clear speech from one speaker and enter the exact transcript. Use your own recording or get permission for voice synthesis. First-time extraction requires about 253 MB of additional models.
3. Pick headphones or speakers and click **检查并试听** (check and play). The first preview may take tens of seconds. Once you hear the whole line, click **听到了，保存配置** (save), then **进入控制台** (open console). Keep the selected files in place.

Need a recording? [Tsukuyomi-chan’s official corpus](https://tyc.rei-yumesaki.net/material/corpus/) includes a Japanese transcript for clip 002 in Vol.1 (about 7.5 seconds). Read the creator’s terms, download the files yourself and credit the source when streaming. See the [file and credit guide](docs/PORTABLE.zh-CN.md#月读酱参考音).

In builds from the current source, first-time setup defaults to **普通话引导** (Mandarin guidance). Try **跟随参考音** (no language instruction) for Mandarin recordings or other languages. Preview again after switching. The published beta.5 package predates this option.

## Go live

Configure your [model service and Bilibili room](docs/PORTABLE.zh-CN.md#配置和资源) before enabling live replies. In builds from the current source, open **队列** (queue) to review and enable the [optional reply keyword list](docs/PORTABLE.zh-CN.md#ai-回复关键词过滤). It’s off by default. Keep a moderator present because keyword matching can miss harmful replies.

- **Native stage (default).** Use the built-in bird, [your own PNGs](docs/PORTABLE.zh-CN.md#用自己的-png-角色) or a [Live2D character](docs/PORTABLE.zh-CN.md#可选的-live2d-舞台). In OBS, add `http://127.0.0.1:8787/?mode=obs` as a browser source for the character and captions.
- **VTube Studio (VTS, optional).** In OBS, [use Spout2](tools/vts-bridge/README.md#5-在-obs-加入-spout2) for the transparent character and `http://127.0.0.1:8787/?mode=subtitle` as a browser source for captions.

Both URLs use the default port. Capture audio separately, just once.

### Connect VTS and switch models

The [desktop wizard](tools/vts-bridge/README.md#首次使用桌面向导) handles first-time setup without a terminal or manual JSON edits. If you already have a single `vts.json` file, you can keep using it.

1. Load your model in VTS, enable the plugin API and check that `MouthOpen` controls the model’s mouth.
2. In the desktop console with a managed server, open **皮套 → 渲染端 → VTS 桥接**. Check the port, click **配对并读取皮套** (pair and read model) and approve the connection in the intended VTS window.
3. Check the model name and mouth input, then click **确认保存并重启** (save and restart). If the preflight check fails, CueTori keeps your current stage and settings. If it passes, CueTori saves the settings and restarts the desktop app and server. Do this before going live, as restarting interrupts speech and disconnects from the chat room.

CueTori keeps a separate [profile](tools/vts-bridge/README.md#管理多套皮套) for each model ID. You can back up and restore profiles independently, even for models with the same name. New profiles start with default motion settings and no [expression bindings](tools/vts-bridge/README.md#绑定表情).

- **To switch models**, click **准备换模 → 确认打断并准备** (pause speech and prepare). Wait for confirmation, load the new model in the same VTS window, then choose **管理皮套档案 → 识别当前皮套** (manage profiles → detect current model). Review the profile, then save and restart.
- **To resume with the original model**, reload it in VTS and click **恢复原档案** (restore original profile). Speech stays paused if you cancel or a check fails after preparation.

## Get involved

To try the code, start with a clean checkout and Node.js 22.x (22.12 or newer) or 24.x. Run `npm ci`, `npm run check` and `npm run test:quick` from the project root.

Keep `data/` private. It can contain credentials, chat history and voice data. Remove personal details from error messages before posting.

[Report a bug](https://github.com/Orange-CJ/CueTori/issues/new?template=bug-report.yml) · [Share hardware results](https://github.com/Orange-CJ/CueTori/issues/new?template=hardware-compatibility.yml) · [Suggest a feature](https://github.com/Orange-CJ/CueTori/issues/new?template=feature-request.yml)

[Contributing](CONTRIBUTING.md) · [Architecture](ARCHITECTURE.zh-CN.md) · [All guides](docs/INDEX.zh-CN.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY.md)
