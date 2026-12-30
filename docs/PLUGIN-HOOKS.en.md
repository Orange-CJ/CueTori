# Write your first CueTori plugin

Give the host a fact it can use for one reply. When a viewer asks “What is today's topic?”, your plugin will suggest **coral reefs**. Ask the same question in a paid chat and your plugin will return nothing.

[Start here](#1-make-your-own-copy) · [Permissions](#choose-a-permission) · [Compatibility](#load-lists-and-compatibility) · [Troubleshooting](#troubleshooting) · [Extension requests](#when-v1-cannot-express-your-idea) · [中文参考](PLUGIN-HOOKS.zh-CN.md#协议与授权)

**Allow about ten minutes after setup.** Use the source checkout containing this guide. The portable ZIP omits the developer examples and checker. Neither rehearsal nor Interactive test loads this plugin. You can do the entire exercise without a channel, API key, GPU or audio device.

- In **PowerShell 7**, open the repository root. Use Node.js 22.x (22.12 or later) or 24.x. Keep the same shell for all steps.
- For the host check on Windows, have `python` on PATH (3.11 or 3.12 recommended). It supervises the plugin process even when the plugin is written in JavaScript.
- Only run code you trust. Plugins are local programs with your OS permissions. A grant limits CueTori messages and actions. It cannot restrict file or network access.

## 1. Make your own copy

Start with [topic-note](../plugins/examples/topic-note/index.mjs). This step needs only Node and PowerShell. The commands create a new temporary folder outside the repository. The plugin's [manifest](../plugins/examples/topic-note/plugin.json) declares what it needs. The operator's separate load list grants just `context.provide`.

```powershell
$lab = (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) "CueTori note $([guid]::NewGuid())")).FullName
$src = 'plugins/examples/topic-note'
$entry = Join-Path $lab 'index.mjs'
$list = Join-Path $lab 'plugins.json'
(Get-Content "$src/plugin.json" -Raw).Replace('topic-note', 'reef-note') |
  Set-Content -LiteralPath (Join-Path $lab 'plugin.json') -NoNewline
(Get-Content "$src/index.mjs" -Raw).Replace('the night sky', 'coral reefs') |
  Set-Content -LiteralPath $entry -NoNewline
'{"plugins":[{"manifest":"plugin.json","grant":["context.provide"]}]}' |
  Set-Content -LiteralPath $list
$lab
```

Open `index.mjs` in the printed folder. Try another topic by changing `coral reefs` there after the walkthrough. The condition checks the first tag and the exact text. The plugin answers a request with a list of notes and echoes the request ID. It never posts a chat message.

## 2. Try two inputs directly

```powershell
@'
{"type":"hello","apiVersion":1,"id":"reef-note","granted":["context.provide"]}
{"type":"context.request","requestId":"c1","text":"What is today's topic?","tags":["chat"]}
{"type":"context.request","requestId":"c2","text":"What is today's topic?","tags":["sc"]}
'@ | node $entry
```

Expect exactly three lines on stdout.

```jsonl
{"type":"ready","apiVersion":1}
{"type":"context.result","requestId":"c1","entries":["Today's topic is coral reefs."]}
{"type":"context.result","requestId":"c2","entries":[]}
```

The empty result for Super Chat (`sc`) is your plugin's choice. A context provider can receive paid text. This pipe tests your code with a simulated `hello`. It bypasses the host's grants and time limits.

## 3. Check the list

Install dependencies once in a fresh checkout. Installation may need network access. All subsequent checks run locally.

```powershell
npm ci --ignore-scripts --no-audit --no-fund
```

```powershell
node --import tsx tools/check-plugins.ts --plugins-config $list
```

Look for exit code 0, `check: "configuration-only"`, numeric `apiVersion: 1`, `errors: []` and **one** plugin named `reef-note` with `granted: ["context.provide"]`. A valid empty list or empty grant can also exit 0. An invalid item can be skipped while others load. Check the ID, grants and errors together.

The [checker](../tools/check-plugins.ts) uses a fresh runtime. It never runs the plugin, reads your live preferences or checks whether an interpreter works. Use `--python PATH` to match a custom configured interpreter when checking bundled inputs.

## 4. Ask the real host for your note

This terminal check starts your copy under the [plugin host](../server/PluginHost.ts) and passes it a synthetic selected chat. Keep this code in the terminal. It uses internal APIs and test helpers specific to this checkout. Your plugin communicates only over JSONL.

```powershell
$runtime = (New-Item -ItemType Directory -Path (Join-Path $lab ([guid]::NewGuid().ToString()))).FullName
@'
import { setTimeout as wait } from 'node:timers/promises'
import { PluginHost } from './server/PluginHost.ts'
import { makeEvent } from './tests/fixtures.ts'

const [file, runtime] = process.argv.slice(2)
const host = await PluginHost.load(file, runtime, {
  onChat: () => 'invalid_chat', getStagePlayback: () => [],
  isPlaying: () => false, isAudioReady: () => false, count() {}
})
try {
  const { plugins, errors } = host.status()
  if (errors.length || plugins.length !== 1 || plugins[0].id !== 'reef-note')
    throw Error(errors.join(' / ') || 'Expected only reef-note')
  host.start()
  const signal = AbortSignal.timeout(6000)
  while (host.status().plugins[0].state !== 'ready') await wait(25, undefined, { signal })
  const chat = makeEvent({ text: "What is today's topic?" })
  console.log(await host.references(chat, signal))
} finally {
  await host.close()
}
'@ | node --import tsx --input-type=module - $list $runtime
```

Look for `plugin.reef-note ready` on stderr and one note containing **coral reefs** on stdout. The host accepted your note. No model was called. A model can choose whether to use it.

**Try removing access.** In the temporary `plugins.json`, change only `"grant":["context.provide"]` to `"grant":[]`. Repeat steps 3 (skip installation) and 4. The checker shows no grants. The plugin still becomes ready, but the host returns `undefined` because no provider is eligible. Restore the grant and repeat to get the note back. Step 2 alone would keep printing the same note throughout.

To keep your plugin, copy `index.mjs`, `plugin.json` and `plugins.json` from `$lab` to your own project. The other folders are temporary runtimes.

## Follow a complete turn

The repository includes a second check for the [three stock examples](../plugins/examples/hooks.json). These commands use the original list. They never load your temporary copy.

```powershell
node --import tsx tools/check-plugins.ts --plugins-config plugins/examples/hooks.json
node --import tsx tools/check-plugins.ts --plugins-config plugins/examples/hooks.json --with-builtin-plugins
node --import tsx --test --test-name-pattern="^V1 examples" tests/plugin-host.test.ts
```

The two reports should list **three** and **six** definitions respectively, with no errors. The two [example tests](../tests/plugin-host.test.ts) check the plugins' own replies for a paid message and run a real host with a local model stand-in.

1. [stage-caption](../plugins/examples/stage-caption/index.mjs) logs a stage snapshot and a new event to stderr. Use fictional data. Remove full-frame logging before working with real viewers.
2. [chat-rewrite](../plugins/examples/chat-rewrite/index.mjs) proposes changing an ordinary `!topic` to `What is today's topic?`. CueTori reclassifies the text and selects the question.
3. [topic-note](../plugins/examples/topic-note/index.mjs) adds the original **night sky** note to the model request's `untrustedPluginData`. The fixture checks that the note itself stays out of memory. Words the model actually speaks still follow normal memory rules. Disabling the rewrite leaves `!topic` unchanged, so this provider returns no note.

## Choose a permission

Start with the smallest `grant` that handles your use case. It must be a subset of the manifest's `permissions`. The host sends its `hello` with the plugin ID, version, actual `granted` list and any allowed tool and admin names. Wait for it before sending `ready`. The [frame definitions](../contracts/plugin.ts) and [host](../server/PluginHost.ts) describe V1.

| Grant | What the plugin receives or sends | Where its authority ends |
| --- | --- | --- |
| `stage.read` | Receive `stage.snapshot` and incremental `stage.event` frames with a sequence number, turn IDs, captions and playback events. | No reply. A full queue resyncs with a snapshot. A turn can end through interruption. |
| `event.read` | Receive `event.received` with a copy of the input as it was before filtering, excluding your own posts. | No reply. Under load notifications can be lost. Receipt says nothing about selection. |
| `chat.publish` | Send ordinary chat with `requestId`, `messageId`, `viewerId`, `nickname` and `text`. Match `chat.result` by `requestId`. | Success means handoff only. Rejections carry `forbidden`, `invalid_chat` or `replay_read_only`. The host may also send `chat.audio_ready` once per plugin process. It only signals that audio is ready. |
| `event.filter` | Receive `event.filter`, including your own posts. Reply with `event.result`. Set `action` to `pass`, `drop` or `replace`. Only `replace` takes `text`. | 40 ms. A filter can drop paid events. Only ordinary chat text can change. The host checks the new classification against any source priority limit. |
| `context.provide` | Receive `context.request` with selected text and tags. Reply with `context.result` and zero to three strings in `entries`. | 40 ms. A missing reply adds nothing. Each entry accepts up to 320 UTF-16 code units before cleaning and 160 code points after it. No direct writes to memory or persona. |
| `tool.provide` | Receive `tool.call` with a local name and validated arguments. Return `tool.result` with text. | 150 ms. Only allowed tools can be offered. Model settings can disable them. Missing results make the tool unavailable. |
| `admin.provide` | Receive `admin.call` with an allowed operator action and optional payload. Return `admin.result` with `ok` and data or an error. | Usually 2 seconds. A timeout after dispatch leaves the outcome unknown. Check before retrying a write. |

**Chat IDs and lost replies.** Use 1–96 ASCII letters, digits, dots, underscores or hyphens for each of `requestId`, `messageId` and `viewerId`. A missing or invalid `requestId` terminates the current plugin process. So does publishing when the host's reply queue for that plugin already holds 64 frames. Earlier messages may have been accepted even if their replies never arrive. Avoid resending them with new message IDs or through another route.

**Data and timing matter.** A filter request can arrive before the read notification for the same event. Both contain `source`, `id`, `ts`, `nickname`, `text`, `tags` and `intensity`. Super Chat IDs are digests. The event excludes viewer UIDs, raw packets, history and credentials. Filters and context providers each get their required input without `event.read`. The host rechecks authorization before using a filter, context or tool reply. Data already sent cannot be recalled.

Filters run concurrently. An authorized drop wins. Otherwise the first valid replacement in list order wins on completion. Under overload an undispatched request contributes no vote. If the window must release an unfinished head early, a valid drop already received still counts and replacements are ignored. Keep content safety in the core.

## Load lists and compatibility

- **Versions.** Use numeric `apiVersion: 1` in the manifest and `ready`. Unknown versions fail at load or handshake. HTTP event schema V2 is a separate protocol. It grants no plugin access to paid publication or deletion.
- **Paths.** Choose an ID matching `^[a-z0-9][a-z0-9_-]{0,47}$`. A relative `--plugins-config` path starts at the project root. Resolve `manifest` relative to the list and `entry` relative to the manifest. The entry must be a file inside the plugin directory. The plugin runs with that directory as its working directory.
- **Interpreter.** Set an optional `interpreter` to an absolute path or a command on PATH. For this example the default is Node.
- **Limit access by name.** In a third-party plugin's load list, `tools` narrows `tool.provide` and `adminActions` narrows `admin.provide`. Once you grant a capability, omitting its allowlist permits **every name the plugin declares** for it. For example, use `"adminActions": ["list"]` to allow only `list`. An empty allowlist (`[]`) makes the host skip the plugin. To deny the capability, remove it from `grant` and omit its allowlist. `"grant": []` is valid.
- **Loading.** With no list a new live kernel loads built-ins only, initially disabled. `--plugins-config FILE` selects only that list. Add `--with-builtin-plugins` to keep built-ins first. Start a new kernel after changing the list or grants. Connecting to an existing kernel does not reload them.
- **Reserved IDs.** Only the bundled inputs can use `voice-input` and `vision-input`. When loading a list alone, either input requires its bundled manifest and entry, the kernel's configured Python interpreter, and its full set of grants and admin actions. In combined mode the host reserves all three built-in IDs, including `meme-wiki`, even if a built-in is disabled or fails to load.
- **Storage.** Keep lists and manifests outside runtime preferences. Built-ins keep their own switches. External opt-outs follow the list's resolved path. The host sets `VTUBER_PLUGIN_DATA_DIR` to a per-ID directory under the runtime's `plugins` folder. Create it as needed. Reusing an ID across lists in that runtime shares data.
- **Replay.** Replay loads plugins only from an explicit list. Stage and event observations still work. Filters, context and tools are skipped. Authorized valid chat submissions return `replay_read_only`. Combined mode requires a new live or recording kernel.

When you later start a configured live kernel, check the **Plugins** tab for the exact ID and granted permissions. For a context provider compare **Hits**, **Misses** and **Timeouts** after asking the same question. A hit means the plugin supplied a note. The model may ignore it. Live requests may incur charges.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Checker exits nonzero | Read `errors` and stderr. `第 1 项` means the first item. `JSON 格式错误` means invalid JSON. Check file paths, numeric version, duplicate IDs and whether every grant is declared. |
| Windows reports `无法启动 Windows 插件监督进程` | The supervisor could not start. Check `python --version` for step 4. The live application uses its own configured Python. |
| Process starts but never becomes ready | Read the host's `hello` and send exactly one `ready` within 3 seconds. Use UTF-8, one JSON object per line. Flush stdout and keep it open. Put logs on stderr. For third-party plugins each output frame is limited to 8 KiB, or 64 KiB when granted `admin.provide`. |
| Ready, but the note is missing | Check `granted`, the exact question and the first tag. Match each `requestId`. Empty results, timeouts and lost authorization can all produce no note. In a full session the question must be selected and other notes can fill the three available slots. |
| Unexpected restart or stale reply | Exit on stdin EOF. The host allows up to three automatic restarts and restores that budget after 30 seconds of stable readiness. A stopped process cannot answer for its successor. Stopping lasts for this run. Disabling persists after a successful save. |

## When V1 cannot express your idea

Suppose a game awards a point when the host says a secret word. A caption can arrive before playback. Playback can stop halfway through. A snapshot can repeat an earlier caption. Even `turn_end` cannot prove that the word was spoken. Keep the score and a manual correction in the game. Leave uncertain hits unconfirmed.

The [feature request form](https://github.com/Orange-CJ/CueTori/issues/new?template=feature-request.yml) has three fields in Chinese. Use synthetic data.

1. **Problem.** Name the plugin and the fact it cannot get today.
2. **Expected behavior.** Specify the minimum information needed. Give a repeatable success and failure case. For this game, compare a completed reply with one cut off before the word. Cover repeats, withdrawal and loss of access.
3. **Current workaround (optional).** Explain what manual review misses.

For [bug reports in English](https://github.com/Orange-CJ/CueTori/issues/new?template=feedback-en.yml), share the version, step and redacted output. Remove file paths, credentials and private messages.

The core owns playback confirmation, paid outcomes and reply memory. V1 has no settlement feed. A future read-only feature would need a specific caller and separate review. Until then, keep scoring and storage in your plugin and use only documented frames and grants. Any incompatible change needs an explicit version and migration path.

[English home](../README.en.md) · [Chinese protocol reference](PLUGIN-HOOKS.zh-CN.md) · [Load list validation](../server/plugins/config.ts) · [Request limits](../server/PluginRPC.ts)
