import { BrowserWindow, dialog, Menu, session } from 'electron'
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseConfigJson } from '../server/config-source.mjs'
import { bindLocale, checkLocalDirectory, t } from './locale.mjs'
import { startWorker } from './playgroundSession.mjs'

async function confirmOptions(window, { model, audio }) {
  const options = {}
  const detail = []
  if (model) {
    const url = typeof model.url === 'string' && URL.parse(model.url)
    if (!url || url.username || url.password || url.search || url.hash ||
        !(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)) ||
        typeof model.name !== 'string' || !model.name.trim() || model.name.length > 128 ||
        typeof model.key !== 'string' || !model.key.trim() || /[\r\n]/u.test(model.key)) throw Error('model_config')
    options.model = { url: url.href, name: model.name.trim(), key: model.key.trim() }
    detail.push(url.href, model.name.trim(),
      t('此地址将收到 API Key、主播提示、测试输入和本轮会话历史，可能产生费用。',
        'This endpoint receives the API key, persona, test inputs and session history. Charges may apply.'))
  }
  if (audio) {
    if (audio !== 'silent' && audio !== 'audible') throw Error('audio_config')
    const file = await dialog.showOpenDialog(window, {
      title: t('选择受信任的本地音频配置', 'Choose a trusted local audio configuration'),
      properties: ['openFile'], filters: [{ name: 'CueTori JSON', extensions: ['json'] }],
    })
    if (file.canceled) return
    try {
      const path = file.filePaths[0]
      checkLocalDirectory(dirname(path))
      const info = await lstat(path)
      if (!info.isFile() || info.size > 1024 * 1024) throw Error()
      const bytes = await readFile(path)
      const raw = parseConfigJson(bytes.toString('utf8'))
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error()
      options.audio = audio
      options.config = { path, digest: createHash('sha256').update(bytes).digest('hex') }
      detail.push(t('仅使用可信配置。将在本地运行指定程序并合成回复。英语发音和数字读法未验证。',
        'Use trusted files only. Local programs will synthesize replies. English speech and number reading are unverified.'),
        path, String(raw.ttsExecutable ?? 'build/cosy-native/bin/cosy-worker.exe'),
        t('音色 ', 'Voice ') + String(raw.voiceId ?? 'bench'))
      if (audio === 'audible') detail.push(String(raw.python ?? '.venv/Scripts/python.exe'),
        t('会真实出声，请避免误播。输出设备 ', 'Sound will play. Check your stream routing. Output device ') +
        (raw.device == null ? t('系统默认', 'System default') : String(raw.device)))
      else detail.push(t('模拟播放，不出声', 'Simulated playback, no sound'))
    } catch { throw Error('audio_config') }
  }
  if (detail.length) {
    const { response } = await dialog.showMessageBox(window, {
      type: 'warning', message: t('使用所选服务新建测试会话？', 'Start a test with these services?'),
      detail: detail.join('\n'), buttons: [t('取消', 'Cancel'), t('确认并新建', 'Confirm and start')],
      defaultId: 0, cancelId: 0,
    })
    if (response !== 1) return
  }
  return options
}

export async function openPlayground(cli, { onShutdown }) {
  const page = pathToFileURL(resolve('web/dist/playground.html')).href
  const isolated = session.fromPartition('cuetori-interactive', { cache: false })
  isolated.setPermissionCheckHandler((_, permission) => permission === 'clipboard-sanitized-write')
  isolated.setPermissionRequestHandler((_, permission, done) => done(permission === 'clipboard-sanitized-write'))
  isolated.webRequest.onBeforeRequest((details, done) => done({ cancel: details.url !== page }))
  Menu.setApplicationMenu(null)
  const window = new BrowserWindow({
    width: 1160, height: 820, minWidth: 760, minHeight: 620, show: false, backgroundColor: '#f5f6fa',
    webPreferences: {
      session: isolated, contextIsolation: true, sandbox: true, nodeIntegration: false,
      preload: resolve('desktop/playground-preload.cjs'),
    },
  })
  const view = window.webContents
  bindLocale(view, page)
  view.setWindowOpenHandler(() => ({ action: 'deny' }))
  view.on('will-navigate', event => event.preventDefault())
  view.on('will-frame-navigate', event => event.preventDefault())
  function trusted(event) {
    return !closing && event.sender === view && event.senderFrame === view.mainFrame && event.senderFrame.url === page
  }
  let id = 0
  let closing = false
  let switching = false
  let current
  async function stop() {
    const worker = await current
    if (worker && !await worker.stop()) throw Error('audio_close')
  }
  onShutdown(async () => {
    closing = true
    await stop()
  })
  view.ipc.handle('test:start', async (event, request) => {
    if (!trusted(event) || switching) return { error: 'busy' }
    switching = true
    let replaced = false
    try {
      const options = await confirmOptions(window, request)
      if (!options || closing) return { error: 'cancelled' }
      const next = ++id
      replaced = true
      await stop()
      if (closing) return { error: 'cancelled' }
      current = startWorker(cli.runtimeDir, options, (state, error) => {
        if (next === id && !closing && !view.isDestroyed()) view.send('test:state', next, state, error)
      }).catch(cause => {
        // A directory or spawn failure leaves no worker for shutdown to drain.
        console.error('playground.start', cause?.code ?? 'start_failed')
        return undefined
      })
      const worker = await current
      if (!worker) {
        current = undefined
        return { error: 'start_failed', replaced }
      }
      const error = await worker.ready
      if (error) {
        await stop()
        return { error, replaced }
      }
      return { id: next }
    } catch (cause) {
      const error = ['audio_close', 'audio_config', 'model_config'].includes(cause?.message) ? cause.message : 'start_failed'
      return { error, replaced }
    } finally { switching = false }
  })
  view.ipc.handle('test:send', (event, owner, action) => {
    if (!trusted(event) || switching || owner !== id || !current) return false
    return current.then(worker => !closing && owner === id && worker.send(action))
  })
  view.on('render-process-gone', () => window.destroy())
  await window.loadURL(page)
  if (!closing) window.show()
}
