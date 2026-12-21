import { app, BrowserWindow, ipcMain, Menu, session } from 'electron'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkSetup } from './setupCheck.mjs'
import { renderRehearsalVoice } from './rehearsalSpeech.mjs'

export async function openRehearsal(cli, firstVisit) {
  const file = resolve('web/dist/rehearsal.html')
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(app.isPackaged
      ? '缺少离线试播页 web/dist/rehearsal.html，请重新解压 Desktop 主包。'
      : '缺少离线试播页 web/dist/rehearsal.html，请先执行 npm run build:rehearsal。')
  }
  const page = pathToFileURL(file).href
  const offline = session.fromPartition('cuetori-rehearsal')
  offline.setPermissionRequestHandler((_wc, _name, callback) => callback(false))
  offline.setPermissionCheckHandler(() => false)
  offline.webRequest.onBeforeRequest((details, done) => done({ cancel: details.url !== page }))
  Menu.setApplicationMenu(null)
  const window = new BrowserWindow({
    width: 1180, height: 800, minWidth: 780, minHeight: 610,
    backgroundColor: '#f6f6fb', title: 'CueTori · 离线试播',
    show: false,
    webPreferences: {
      session: offline, sandbox: true, contextIsolation: true, nodeIntegration: false,
      preload: resolve('desktop/rehearsal-preload.cjs'),
      additionalArguments: firstVisit ? ['--first-visit'] : [],
    },
  })
  const view = window.webContents
  view.setWindowOpenHandler(() => ({ action: 'deny' }))
  view.on('will-navigate', event => event.preventDefault())
  view.on('will-frame-navigate', event => event.preventDefault())
  const pending = new AbortController()
  const handle = (name, action) => {
    const channel = 'rehearsal:' + name
    ipcMain.handle(channel, event => {
      if (event.sender !== view || event.senderFrame !== view.mainFrame || event.senderFrame.url !== page)
        throw new Error('Invalid rehearsal request')
      return action()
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
  if (firstVisit) handle('studio', () => {
    // Only a fresh, no-argument portable launch offers this explicit handoff.
    app.relaunch({ args: ['--runtime-dir', resolve(cli.runtimeDir)] })
    window.close()
  })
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
