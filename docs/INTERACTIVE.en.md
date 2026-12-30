# Try CueTori without going live

Start in a freshly extracted Windows x64 folder. Launch `CueTori.exe`, choose **English**, then **Interactive test**. Skip voice setup. If you already set up the console, double-click `Interactive-Test.cmd` in the same folder to enter directly. The test opens in its own window. It starts silent, with a fixed model reply, simulated synthesis and simulated playback. No API key, live account, GPU or extra download is needed.

- **Offline rehearsal** plays scripted chat and replies. Choose **English** for English captions. **Local Mandarin** reads the original Chinese lines and shows both languages. If the Windows Mandarin voice is unavailable, the rehearsal continues silently.
- **Interactive test** runs the reply engine with fictional viewers. Star gifts and paid chats move no money. Closing it ends the test. Reopen the app to return to rehearsal.
- **Open console** is for the live application. Its model calls can cost money, and its audio can reach your stream. Keep it closed for this walkthrough.

## CT-01 · Stop a reply

1. Choose Ava, keep **Chat** selected, type a message and click **Send**.
2. Wait until segment 2 says **Started**, then choose **Stop current** while it is playing. A start receipt does not confirm a whole sentence.
3. Look under **Session memory**. Expect **Partial** and only “I remember the first sentence.” If you see the full reply, try again with Kai and stop sooner. If no text is confirmed, wait for the second start before stopping.
4. Choose **Preview feedback**. Check the English report and choose **Copy feedback**. You can do this offline.

To test priority, send a **Star gift**, then a **Paid chat** from another viewer before the first audio write. Watch the selected reply, waiting order and paid receipts. Use **Pause queue** and **Withdraw** to try other inputs. Waiting items can expire.

## CT-02 · Try a timeout

Choose **New session** → **Reset to offline**. Select **Timeout next request**, send a chat and wait for `first_token`. The simulated model sends no token. Choose another viewer and send another message. The next reply should finish normally. Open **Preview feedback** to review the sequence.

## Optional services

Use **New session** to choose a trusted OpenAI-compatible chat completions endpoint, local Cosy synthesis, or both. Supply the full HTTPS endpoint (loopback HTTP is also supported), model ID and key. For synthesis, choose a trusted local CueTori JSON configuration. This runs local programs. English pronunciation and number reading are unverified. Sound requires a separate opt-in with real synthesis. The local worker uses your CUDA discovery settings only when you choose Cosy. Audible playback uses CueTori’s default adaptive buffering and loudness normalization. Check your output device and OBS routing first.

Review the destination, possible charges and output before confirming. The endpoint gets your key, persona, test input and session history. Existing messages are discarded when you start over. If a service is unavailable, correct the selection or reset to offline. If stopping fails, close the window and check the device before reopening.

## Send feedback when ready

[Report a bug or share hardware results in English](https://github.com/Orange-CJ/CueTori/issues/new?template=feedback-en.yml). Select the category and add the reviewed report or describe your own steps. Specify which services and devices you actually tested. Simulated timings say nothing about hardware performance.

The app uploads nothing automatically. Issues are public. Leave out keys, cookies, file paths, viewer text, memory contents, recordings and raw logs.
