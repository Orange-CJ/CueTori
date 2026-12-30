import { app, BrowserWindow, dialog, ipcMain, Menu, session, shell } from 'electron'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { portableDataDir } from '../server/config-source.mjs'
import { bindLocale, t } from './locale.mjs'
import { checkSetup } from './setupCheck.mjs'
import { renderRehearsalVoice } from './rehearsalSpeech.mjs'
import { isVoiceChoice, tsukuyomiPages } from '../contracts/rehearsal.mjs'
import { createVoiceSetup } from './voiceSetup.mjs'

export async function openRehearsal(cli, { firstVisit, makerOnly, studioArgs, onShutdown }) {
  const file = resolve('web/dist/rehearsal.html')
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(app.isPackaged
      ? t('缺少离线试播页 web/dist/rehearsal.html，请重新解压 Desktop 主包。', 'Missing web/dist/rehearsal.html. Extract the Desktop package again.')
      : t('缺少离线试播页 web/dist/rehearsal.html，请先执行 npm run build:rehearsal。', 'Missing web/dist/rehearsal.html. Run npm run build:rehearsal first.'))
  }
  const page = pathToFileURL(file).href
  const offline = session.fromPartition('cuetori-rehearsal')
  offline.setPermissionRequestHandler((_wc, _name, callback) => callback(false))
  offline.setPermissionCheckHandler(() => false)
  offline.webRequest.onBeforeRequest((details, done) => done({ cancel: details.url !== page }))
  Menu.setApplicationMenu(null)
  const window = new BrowserWindow({
    width: 1180, height: 800, minWidth: 780, minHeight: 610,
    backgroundColor: '#f6f6fb', title: t('CueTori · 离线试播', 'CueTori · Offline rehearsal'),
    show: false,
    webPreferences: {
      session: offline, sandbox: true, contextIsolation: true, nodeIntegration: false,
      preload: resolve('desktop/rehearsal-preload.cjs'),
      additionalArguments: firstVisit ? ['--first-visit'] : makerOnly ? ['--make-voice'] : [],
    },
  })
  const view = window.webContents
  bindLocale(view, page)
  view.setWindowOpenHandler(() => ({ action: 'deny' }))
  view.on('will-navigate', event => event.preventDefault())
  view.on('will-frame-navigate', event => event.preventDefault())
  const pending = new AbortController()
  const handle = (name, action) => {
    const channel = 'rehearsal:' + name
    ipcMain.handle(channel, (event, ...args) => {
      if (event.sender !== view || event.senderFrame !== view.mainFrame || event.senderFrame.url !== page)
        throw new Error('Invalid rehearsal request')
      return action(...args)
    })
    window.once('closed', () => ipcMain.removeHandler(channel))
  }
  let narration
  handle('voice', () => {
    narration ??= renderRehearsalVoice(pending.signal).catch(() => {
      narration = undefined
      return null
    })
    return narration
  })
  handle('check', () => checkSetup(cli.configPath))
  let setup
  onShutdown(async () => {
    pending.abort()
    await setup?.drain()
  })
  if (firstVisit || makerOnly) {
    const downloads = session.fromPartition('cuetori-voice-models', { cache: false })
    downloads.webRequest.onBeforeRequest((details, done) => done({ cancel: !details.url.startsWith('https://') }))
    setup = createVoiceSetup(async kind => {
      const picker = kind === 'onnx'
        ? { title: t('选择含两个 INT8 提取模型的文件夹', 'Choose the folder with both INT8 extraction models'), properties: ['openDirectory'] }
        : kind === 'wav'
        ? { title: t('选择自己的录音或已获授权的录音', 'Choose your own recording or one you have permission to use'), properties: ['openFile'], filters: [{ name: 'WAV', extensions: ['wav'] }] }
        : kind === 'cuda'
        ? { title: t('选择可信的 CUDA 12.8 安装目录或 bin 文件夹', 'Choose a trusted CUDA 12.8 installation or its bin folder'), properties: ['openDirectory'] }
        : { title: kind === 'model' ? t('选择 CosyVoice3 F16 权重', 'Choose the CosyVoice3 F16 weights') : t('选择已获授权的 GGUF 参考音色', 'Choose a GGUF reference voice you have permission to use'),
          properties: ['openFile'], filters: [{ name: 'CosyVoice3', extensions: ['gguf'] }] }
      const result = await dialog.showOpenDialog(window, picker)
      return result.filePaths[0]
    }, pending.signal, {
      makerOnly,
      fetchModel: (url, options) => downloads.fetch(url, options),
      progress: percent => { if (!pending.signal.aborted) view.send('rehearsal:progress', percent) },
    })
    handle('setup', async (action, value) => {
      if (typeof action !== 'string' || (action === 'verify' || action === 'save' ? !isVoiceChoice(value)
        : action === 'extract' ? typeof value !== 'string' || value.length > 600 : value !== undefined))
        throw Error('Invalid setup request')
      if (action === 'corpusPage' || action === 'samplePage') {
        await shell.openExternal(tsukuyomiPages[action])
        return {}
      }
      if (action === 'reveal' && setup.created) {
        shell.showItemInFolder(resolve(portableDataDir, 'voices', setup.created))
        return {}
      }
      if (action === 'downloadVc') {
        await shell.openExternal('https://learn.microsoft.com/' + t('zh-cn', 'en-us') + '/cpp/windows/latest-supported-vc-redist?view=msvc-170')
        return {}
      }
      if (action === 'modelPage') {
        await shell.openExternal('https://huggingface.co/Lourdle/Fun-CosyVoice3-0.5B-2512-GGUF/tree/ab01740bbbfcc059fd748163787554f7c8977e64/frontend-onnx')
        return {}
      }
      if (firstVisit && (action === 'downloadModel' || action === 'downloadCuda')) {
        const url = action === 'downloadCuda' ? 'https://developer.nvidia.com/cuda-12-8-0-download-archive'
          : 'https://huggingface.co/Lourdle/Fun-CosyVoice3-0.5B-2512-GGUF/blob/ab01740bbbfcc059fd748163787554f7c8977e64/CosyVoice3-2512_F16.gguf'
        await shell.openExternal(url)
        return {}
      }
      return setup.request(action, value)
    })
  }
  let switching = false
  const relaunch = args => {
    if (switching) return
    if (setup?.busy || pending.signal.aborted) throw Error('Setup unavailable')
    app.relaunch({ args })
    switching = true
    window.close()
  }
  // No-arg launches would re-enter the wizard when setup was skipped.
  if (firstVisit) handle('studio', () => relaunch(studioArgs.length ? studioArgs : ['--runtime-dir', resolve(cli.runtimeDir)]))
  // Never forward live arguments, including a --config used for offline checks.
  if (!makerOnly) handle('playground', () => relaunch([
    ...(app.isPackaged ? [] : ['desktop/main.mjs']),
    '--playground', ...(cli.runtimeOverride ? ['--runtime-dir', resolve(cli.runtimeOverride)] : []),
  ]))
  view.on('render-process-gone', () => window.destroy())
  // Closing while the page loads rejects loadURL before Electron emits 'closed'.
  window.once('close', () => pending.abort())
  window.once('closed', () => { pending.abort(); app.quit() })
  try {
    await window.loadURL(page)
  } catch (error) {
    if (!pending.signal.aborted) throw error
  }
  if (!pending.signal.aborted) window.show()
}
