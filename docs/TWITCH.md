# Twitch chat for CueTori

[中文说明](#twitch-普通聊天) · [EventSub implementation](../tools/twitch/main.ts) · [Local V1 endpoint](PLUGIN-HOOKS.zh-CN.md#外部普通聊天)

This experimental source-only adapter reads ordinary text from one authorized Twitch channel. It has been exercised with synthetic events on loopback. A live channel and a real broadcast still need separate checks. The beta.5 archive predates this adapter.

**Before going live**, get permission from the channel owner. Tell viewers that messages may be read aloud, sent to the configured model and authorized plugins, and saved in local memory. Deleting a message on Twitch does not retract it from CueTori. The adapter cannot post in chat. It ignores the reader's own messages, shared copies from other channels, Cheers, reward messages and special message types.

## Set up two processes

Use a configured [source checkout](../CONTRIBUTING.md) with dependencies installed, Node.js 22.12+ in the 22.x line or 24.x, and PowerShell 7.2+. Run both shells from the repository root. The reader also starts through a Windows directory junction. Keep the shells separate so the server and its child processes never inherit Twitch credentials.

1. Get a [Twitch user access token](https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/) for your own registered application. Request only `user:read:chat`. Use the matching client ID, the token owner's numeric user ID and the target channel's numeric broadcaster ID. You can check the first two with [Twitch validation](https://dev.twitch.tv/docs/authentication/validate-tokens/). Supply the raw access token without a prefix. No client secret or refresh token is needed.
2. Generate a separate random local key in your password manager, for example 64 hexadecimal characters. Use a different key for each channel. Open two **fresh** shells, run the blocks below and enter the same local key at both masked prompts. The first block shows a single V1 source. If you already run other sources, keep their entries in the server-side map.

### 1. CueTori

Replace `42` in both blocks with the same broadcaster ID. Use your normal server port. Start the server with your usual model, audio and moderation settings. Replay mode disables V1.

```powershell
$channel = '42'
$sourceKeys = @{}
$sourceKeys["twitch-$channel"] = Read-Host 'Local V1 key' -MaskInput
$env:VTUBER_EVENT_TOKENS = $sourceKeys | ConvertTo-Json -Compress
.\启动桌面.cmd
```

### 2. Twitch reader

Enter your actual client and reader IDs. Stop only this reader with Ctrl+C. Close the two shells when finished to discard their process-local settings. Set `TWITCH_ACCESS_TOKEN` and `CUETORI_EVENT_TOKEN` only in the reader shell. The desktop launchers filter both variables and the server ignores them in the shared `.env`. Keep these credentials out of that file, plugin manifests and feedback.

```powershell
$env:TWITCH_BROADCASTER_ID = '42'
$env:TWITCH_READER_ID = '21'
$env:TWITCH_CLIENT_ID = Read-Host 'Twitch client ID'
$env:TWITCH_ACCESS_TOKEN = Read-Host 'Twitch user access token' -MaskInput
$env:CUETORI_EVENT_TOKEN = Read-Host 'Local V1 key' -MaskInput
$env:CUETORI_PORT = '8787'
node --import tsx tools/twitch/main.ts
```

The process [validates the token](https://dev.twitch.tv/docs/authentication/validate-tokens/) before opening a fresh connection and every 55 minutes. If access expires or authorization is revoked, obtain a new authorized token and restart the reader. For `chat_user_banned`, the reader account has lost access to the channel. Resolve that with the channel owner before restarting. A `subscribed` line means the [chat subscription](https://dev.twitch.tv/docs/eventsub/reference/chat) was confirmed. After permission to test, have a different account post a designated message. Open **Health → External inputs** and check the last accepted message time for your source against the reader's 30-second counters. The list shows locally enabled inputs. Only the reader can report its Twitch connection. A 429 in this panel means the local endpoint limited delivery.

| Output | Meaning |
|---|---|
| `accepted`, `lastAccepted` | V1 returned 202. The message may still be filtered, merged or skipped. |
| `local_403`, `local_404` | Check the source key and channel, then check that V1 is enabled on that port and replay is off. |
| `local_429`, `local_503` | Local capacity or shutdown. One retry after 150 ms within the two-second deadline. |
| `unknown`, `expired`, `overflow` | Delivery unconfirmed, deadline passed, or the eight-item queue was full. No automatic resend. |
| `migrated`, `migration_failed` | Twitch requested a [handoff](https://dev.twitch.tv/docs/eventsub/handling-websocket-events/). The original connection stays active until a replacement is welcomed. |
| `gap`, `upstream_429` | A fresh connection may miss messages until the next `subscribed`. Twitch does not replay the gap. Retries back off from 1 to 30 seconds and respect a later rate-limit reset. For a Twitch 429, the reader measures the wait from the response's `Date` to `Ratelimit-Reset`. It uses the local clock if the standard HTTP date is missing or invalid. |
| `Twitch HTTP 400` | Check the configured IDs. A [subscription request](https://dev.twitch.tv/docs/api/reference/eventsub) may also fail if its socket has already disconnected. The reader tries one fresh session for this case. A confirmed subscription restores that allowance. A 400 during token validation stops immediately. |

## Twitch 普通聊天

仅供源码版使用，当前验证范围为合成消息和本机回环。真实频道联调与实播均未验。先取得频道授权，告知观众聊天可能播出、交给模型和获准插件、写入本地记忆。Twitch 删除消息不会同步清除本地内容。只读本频道普通聊天，不回帖，不转发接收账号自己的消息、跨频道共享副本、Cheer、积分奖励或特殊消息。

在仓库根目录新开两个 PowerShell 7.2+ 窗口，分别执行上面两段命令。接收器也支持从 Windows 目录联接启动。第一段为内核配置本机来源密钥，第二段启动独立适配器。将两处 `42` 改成同一个频道数字 ID，`21` 改成令牌持有者的数字 ID。每个频道用独立随机密钥，本机两端输入同一把。Twitch 用户令牌只给第二个进程，使用所属应用的 Client ID 和 `user:read:chat` 权限。已有 V1 来源请在原映射内增加条目。回放模式关闭 V1。

`TWITCH_ACCESS_TOKEN` 和 `CUETORI_EVENT_TOKEN` 只在接收器窗口设置。桌面启动器会过滤这两个变量，内核也会忽略共享 `.env` 中的同名项。内核仍从 `VTUBER_EVENT_TOKENS` 读取 V1 来源密钥。请勿把接收器凭据写入共享 `.env`、插件清单或反馈。

适配器启动和断线重建前校验授权，持续运行每 55 分钟复验。令牌到期或授权撤销后停用，重新授权再启动。收到 `chat_user_banned` 表示接收账号被频道封禁，请先联系频道管理者。创建订阅时返回 400 可能是连接已断，允许重新验证并新建一次会话，订阅成功才恢复这次重试机会。校验令牌时返回 400 或任一步出现 401、403 都直接停用。收到 `subscribed` 后，用另一账号发约定测试消息。每 30 秒输出脱敏计数，`accepted` 只表示本机受理，`gap` 到下一次订阅成功之间可能漏收。Ctrl+C 可单独停用。无需修改插件清单，禁止同时经 `chat.publish` 转发相同消息。

在操作台「诊断 → 外部输入」按来源核对最近受理时间和拒绝原因。已启用只说明本机配置了入口，Twitch 连接状态看接收器输出。面板的 429 表示本机限流。

Twitch 返回 429 时（日志记为 `upstream_429`），接收器用同一响应的 `Date` 和 `Ratelimit-Reset` 计算等待时间，与重连退避取较长值。缺少有效的标准 HTTP 日期时才使用本机时钟。

## Offline check / 离线对照

```powershell
node --import tsx --test --test-name-pattern='^Twitch ' tests/plugin-hooks.test.ts
```

The synthetic test uses a local WebSocket, a simulated authorization service and the real HTTP route. A notification with chat ID `original`, notification ID `first` and timestamp `2026-01-01T00:00:00.123456789Z` produces this body. The bearer header is omitted.

```json
{"schemaVersion":1,"source":"twitch-42","type":"chat","ts":1767225600123,"payload":{"messageId":"original","viewerId":"33","nickname":"Viewer","text":"hello"}}
```

预期为 `202`，规范消息键是 `external:twitch-42::original`。进程内跨连接记住最近 1,024 对通知号与聊天号，任一重复都不另投。重启或超过缓存后不保证永久去重。投递串行复用一条本机连接，含在途最多 8 条，满时拒绝新消息。仅明确未受理的 `429` 和 `503` 在 2 秒内等 150 ms 后重试一次。断线、超时或回执不明时不补投。停用会取消未完成的投递，无法收回已受理的事件。
