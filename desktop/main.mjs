import { app, BrowserWindow, Menu, dialog, screen, session, shell } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { shutdownMs } from '../contracts/shutdown.mjs'
import { voiceSetupBase } from './setupCheck.mjs'
import { portableDataDir, readConfigSource, resolveBlivechatPort } from '../server/config-source.mjs'
import { controlExternalUrl, createOperatorHeaderFilter, exchangeVerifiedSession, probeKernelHealth } from './auth.mjs'
import { buildManagedKernelArgs, desktopAppArgs, parseDesktopArgs } from './cli.mjs'
import { desktopExitCode, releaseControlCapture, stopManagedKernel } from './shutdown.mjs'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))
const args = desktopAppArgs(process.argv, app.isPackaged)
const setupRequested = Boolean(portableDataDir && args[0] === '--voice-setup')
const makerOnly = Boolean(portableDataDir && args.length === 1 && args[0] === '--make-voice')
const studioArgs = setupRequested ? args.slice(1) : args
const cli = parseDesktopArgs(makerOnly ? ['--rehearsal'] : studioArgs)
if (setupRequested && (cli.configPath || cli.noKernel || cli.rehearsal))
  throw Error('--voice-setup requires a managed desktop with the default config')
const firstVisit = Boolean(portableDataDir && voiceSetupBase() &&
  (setupRequested || (!args.length && !existsSync(cli.userDataDir))))
const rehearsal = cli.rehearsal || firstVisit || setupRequested
app.setName('CueTori')
app.setPath('userData', rehearsal ? resolve(cli.runtimeDir, 'rehearsal-profile') : cli.userDataDir)

let shuttingDown = false
let stopRehearsal

// Only offline windows sharing this profile compete for the lock.
const mode = makerOnly ? 'maker' : firstVisit || setupRequested ? 'setup' : 'rehearsal'
const owner = !rehearsal || app.requestSingleInstanceLock({ mode })
if (!owner) app.exit(0)
if (rehearsal && owner) {
  const labels = { maker: '制作音色', setup: '首次语音配置', rehearsal: '离线试播' }
  let notifying = false
  app.on('second-instance', async (_event, _argv, _cwd, data) => {
    if (shuttingDown) return
    const [window] = BrowserWindow.getAllWindows()
    if (window?.isMinimized()) window.restore()
    window?.focus()
    // The second launch can explain a conflict, never change this window's IPC access.
    if (data?.mode === mode || notifying) return
    const notice = {
      type: 'info', message: '当前已打开「' + labels[mode] + '」。',
      detail: data?.mode === 'setup'
        ? '请先关闭当前窗口，再打开 CueTori。可在试播页选择「首次语音配置」，或在控制台的「窗口」菜单选择「重启并配置语音」。'
        : '请先关闭当前窗口，再重新打开需要的功能。',
    }
    notifying = true
    try {
      if (window) await dialog.showMessageBox(window, notice)
      else await dialog.showMessageBox(notice)
    } catch (error) {
      console.error('desktop.second-instance', String(error))
    } finally {
      notifying = false
    }
  })
}
const existingConfig = {
  type: 'info', message: '已检测到本地配置，首次语音配置不会覆盖它。',
  detail: '如需加载已有配置，请退出后重新打开 CueTori。',
}

const {
  configPath,
  runtimeDir,
  demo,
  noKernel,
  explicitPort,
  hasDanmakuSource,
  danmakuSource,
  tokenFile,
  desktopTokenFile,
} = cli

const configSource = rehearsal ? null : await readConfigSource(configPath)

let managedKernel = null
let releaseExternalCapture = null
let kernelLogClosed = Promise.resolve()

async function forceStop(child) {
  if (process.platform === 'win32') {
    const taskkill = process.env.SystemRoot
      ? join(process.env.SystemRoot, 'System32', 'taskkill.exe')
      : 'taskkill'
    await new Promise(resolveKill => {
      execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: shutdownMs.taskkill }, error => {
        if (error && error.code !== 128) {
          console.error('desktop.taskkill', String(error))
        }
        resolveKill()
      })
    })
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {}
    }
  } else {
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}

async function waitForClose(pending, name, timeoutMs) {
  let timer
  try {
    await Promise.race([pending, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('close timeout after ' + timeoutMs + ' ms')), timeoutMs)
    })])
    return true
  } catch (error) {
    console.error(name, String(error))
    return false
  } finally {
    clearTimeout(timer)
  }
}

async function exitApp(code = 0, failure = null) {
  if (shuttingDown) return
  shuttingDown = true
  // An attached kernel survives menu quit and app.quit().
  if (code === 0 && releaseExternalCapture) await releaseExternalCapture()
  if (stopRehearsal) {
    const drained = await waitForClose(stopRehearsal(), 'desktop.rehearsal', 5000)
    if (!drained) code ||= 1
  }
  const child = managedKernel
  managedKernel = null
  const started = performance.now()
  const result = await stopManagedKernel(child, forceStop, cli.demoAudit)
  const stopped = performance.now()
  if (result !== null && result.code !== 0) console.error('desktop.kernel.shutdown', result)
  // Child exit can precede the last pipe reads and the log file's close event.
  await waitForClose(kernelLogClosed, 'desktop.log', 2000)
  const exitCode = desktopExitCode(code, result)
  if (child !== null) console.log(JSON.stringify({
    type: 'desktop.stopped', kernelMs: Math.round(stopped - started),
    logMs: Math.round(performance.now() - stopped), exitCode,
  }))
  if (failure !== null) dialog.showErrorBox(failure.title, failure.message)
  app.exit(exitCode)
}

async function startManagedKernel(port) {
  await mkdir(runtimeDir, { recursive: true })
  const logPath = resolve(runtimeDir, 'desktop-kernel.log')
  const logStream = createWriteStream(logPath, { flags: 'a' })
  kernelLogClosed = new Promise(done => logStream.once('close', done))
  logStream.on('error', error => console.error('desktop.log', String(error)))
  const writeLog = chunk => {
    if (!logStream.destroyed && !logStream.writableEnded) logStream.write(chunk)
  }
  writeLog(`\n--- desktop launch ${new Date().toISOString()} ---\n`)

  const env = { ...process.env }
  const nodeBin = app.isPackaged ? process.execPath :
    (process.env.NODE_EXE || process.env.npm_node_execpath || 'node').replace(/^"|"$/g, '')
  if (app.isPackaged) {
    env.ELECTRON_RUN_AS_NODE = '1'
    env.PYTHONDONTWRITEBYTECODE = '1'
  }

  const kernelArgs = buildManagedKernelArgs(cli, port)

  const child = spawn(nodeBin, kernelArgs, {
    cwd: process.cwd(),
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  managedKernel = child
  child.stdin.on('error', error => console.error('desktop.stdin', String(error)))

  let spawnError = null
  let stderrTail = ''
  let captureStartupTail = true
  let droppedStderrBytes = 0
  child.on('error', error => {
    spawnError = error
    writeLog(`spawn error: ${String(error)}\n`)
  })
  child.stdout.on('data', writeLog)
  child.stderr.on('data', chunk => {
    if (captureStartupTail) stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1200)
    if (logStream.destroyed || logStream.writableEnded) return
    if (!logStream.writableNeedDrain && droppedStderrBytes > 0) {
      writeLog(`\n[desktop.log dropped ${droppedStderrBytes} bytes]\n`)
      droppedStderrBytes = 0
    }
    if (logStream.writableNeedDrain) droppedStderrBytes += chunk.length
    else writeLog(chunk)
  })
  child.once('close', (code, signal) => {
    if (code !== 0) writeLog(`\n[desktop.kernel exit code=${code} signal=${signal}]\n`)
    if (droppedStderrBytes > 0) writeLog(`\n[desktop.log dropped ${droppedStderrBytes} bytes]\n`)
    logStream.end()
  })

  return {
    child,
    logPath,
    getSpawnError: () => spawnError,
    getStderr: () => stderrTail.trim(),
    stopStderrTail: () => { captureStartupTail = false },
  }
}

app.on('before-quit', event => {
  // Closing the last window can request quit twice. Only exitApp may
  // finish shutdown after the voice job drains or reaches its deadline.
  event.preventDefault()
  void exitApp(0)
})

if (owner) app.whenReady().then(async () => {
  if (configSource === null) {
    if (setupRequested && (!firstVisit || !voiceSetupBase())) {
      await dialog.showMessageBox(existingConfig)
      return exitApp()
    }
    const { openRehearsal } = await import('./rehearsal.mjs')
    if (shuttingDown) return
    return openRehearsal(cli, {
      firstVisit, makerOnly, studioArgs,
      onShutdown: stop => { stopRehearsal = stop },
    })
  }
  const port = explicitPort === null ? configSource.port : Number(explicitPort)
  const blivechatPort = resolveBlivechatPort(configSource.blivechatPort, port)
  const origin = new URL(`http://127.0.0.1:${port}`).origin
  const blivechatOrigin = new URL(`http://127.0.0.1:${blivechatPort}`).origin
  const localSession = session.fromPartition(`persist:live2d-${port}`)
  localSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  const probeHealth = async () => {
    const probe = await probeKernelHealth(fetch, origin)
    if (probe.status === 'foreign') throw new Error(`端口 ${port} 已被其他服务占用，无法连接 CueTori 内核。`)
    return probe
  }

  /** @type {string} */
  let operatorSessionToken
  try {
    let probe = await probeHealth()
    if (probe.status === 'starting') {
      const waitDeadline = Date.now() + 20000
      while (probe.status === 'starting' && Date.now() < waitDeadline) {
        await new Promise(done => setTimeout(done, 150))
        probe = await probeHealth()
      }
      if (probe.status === 'starting') {
        throw new Error(`等待已启动的内核完成初始化超时（${origin}）`)
      }
    }
    let kernelRunning = probe.status === 'ready'
    if (kernelRunning && cli.manifest !== undefined)
      throw new Error('无法用 --manifest 核对已运行的内核。请关闭旧内核或选择空闲端口。')
    if (kernelRunning && cli.demoAudit)
      throw new Error('无法为已运行的内核启用 --demo-audit。请关闭旧内核或选择空闲端口。')
    if (kernelRunning && hasDanmakuSource && probe.danmakuSource !== danmakuSource) {
      throw new Error(
        `端口 ${port} 已有运行中的内核（当前弹幕源：${probe.danmakuSource ?? '未知'}），与请求的 --danmaku-source ${danmakuSource} 不一致；请先关闭旧内核或更换端口。`
      )
    }
    if (!kernelRunning) {
      if (noKernel) {
        throw new Error(`未检测到运行中的内核（${origin}），且已指定 --no-kernel。`)
      }
      if (!existsSync(resolve('web/dist/index.html'))) {
        throw new Error('缺少前端构建产物 web/dist，请先执行 npm run build。')
      }
      const launched = await startManagedKernel(port)
      const deadline = Date.now() + 20000
      while (Date.now() < deadline) {
        if (launched.getSpawnError() !== null) {
          throw new Error(`启动 Node 内核失败：${String(launched.getSpawnError())}`)
        }
        if (launched.child.exitCode !== null || launched.child.signalCode !== null) {
          throw new Error(
            `内核启动后提前退出（code=${launched.child.exitCode}）。\n日志：${launched.logPath}\n${launched.getStderr()}`
          )
        }
        if ((await probeHealth()).status === 'ready') {
          kernelRunning = true
          break
        }
        await new Promise(done => setTimeout(done, 250))
      }
      launched.stopStderrTail()
      if (!kernelRunning) {
        throw new Error(`等待内核监听 ${origin} 超时，请查看日志：${launched.logPath}`)
      }
    }

    await localSession.cookies.remove(origin, 'vtuber_session').catch(() => {})
    operatorSessionToken = await exchangeVerifiedSession({
      fetchFn: fetch,
      origin,
      tokenFiles: [desktopTokenFile, tokenFile],
      readToken: file => readFile(file, 'utf8'),
      isKernelExited: () => shuttingDown || (managedKernel !== null &&
        (managedKernel.exitCode !== null || managedKernel.signalCode !== null)),
    })
    const metrics = await fetch(`${origin}/metrics`, {
      headers: { Authorization: `Bearer ${operatorSessionToken}` },
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
    if (!metrics.ok) throw new Error('内核拒绝操作员会话。')
    if (managedKernel !== null) {
      const child = managedKernel
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`内核在桌面启动期间退出（code=${child.exitCode}, signal=${child.signalCode}）。`)
      }
      child.once('exit', (code, signal) => {
        if (shuttingDown) return
        console.error(`desktop.kernel unexpected exit (code=${code}, signal=${signal}); see ${resolve(runtimeDir, 'desktop-kernel.log')}`)
        void exitApp(1)
      })
    }
  } catch (error) {
    await exitApp(1, { title: '无法启动或连接 CueTori 内核', message: String(error) })
    return
  }

  if (shuttingDown) return
  const preferences = {
    partition: `persist:live2d-${port}`,
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    backgroundThrottling: false,
  }
  const display = screen.getPrimaryDisplay()
  const area = display.workArea
  const stageWidth = Math.floor(
    Math.min(1440 / display.scaleFactor, area.width - 16, ((area.height - 64) * 4) / 3)
  )
  const stageHeight = Math.floor((stageWidth * 3) / 4)
  const sideBySide = area.width >= stageWidth + 496 && area.height >= 760
  // OBS window sources and capture scripts match these native titles exactly.
  const stage = new BrowserWindow({
    title: 'Live2D 舞台',
    width: stageWidth,
    height: stageHeight,
    minWidth: 320,
    minHeight: 240,
    useContentSize: true,
    x: area.x,
    y: area.y,
    autoHideMenuBar: true,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: preferences,
  })
  const control = new BrowserWindow({
    title: 'Live2D 控制台',
    width: 480,
    height: 760,
    minWidth: 360,
    minHeight: 400,
    x: sideBySide ? area.x + stageWidth + 16 : area.x + area.width - 480,
    y: area.y,
    show: false,
    backgroundColor: '#f0f4f9',
    alwaysOnTop: true,
    webPreferences: preferences,
  })
  control.once('ready-to-show', () => {
    if (!control.isDestroyed()) control.show()
  })
  const subtitleWidth = Math.min(820, Math.max(420, stageWidth - 80))
  const subtitleHeight = 168
  const subtitle = new BrowserWindow({
    title: 'Live2D 字幕',
    width: subtitleWidth,
    height: subtitleHeight,
    minWidth: 320,
    minHeight: 96,
    x: Math.round(area.x + Math.max(0, (stageWidth - subtitleWidth) / 2)),
    y: Math.round(area.y + Math.max(0, stageHeight - subtitleHeight - 24)),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    autoHideMenuBar: true,
    alwaysOnTop: true,
    webPreferences: preferences,
  })
  subtitle.setIgnoreMouseEvents(true)
  let subtitleUnlocked = false
  const applySubtitleDragMode = () => {
    if (subtitle.isDestroyed()) return
    subtitle.setIgnoreMouseEvents(!subtitleUnlocked)
    void subtitle.webContents.executeJavaScript(
      `document.body.classList.toggle('subtitle-unlocked', ${subtitleUnlocked})`
    ).catch(() => {})
  }
  subtitle.webContents.on('did-finish-load', applySubtitleDragMode)

  localSession.webRequest.onBeforeSendHeaders({
    urls: [
      `${origin}/demo`,
      `${origin}/plugins`,
      `${origin}/plugins/admin`,
      `${origin}/live2d/adapter`,
      `${origin}/live2d/core`,
      `${origin}/metrics*`, // The header filter checks the exact pathname, including requests with a query.
      `${origin.replace(/^http:/, 'ws:')}/ws*`,
    ],
  }, createOperatorHeaderFilter({
    controlWebContentsId: control.webContents.id,
    port,
    getSessionToken: () => operatorSessionToken,
  }))
  const demoQuery = demo ? '&demo=1' : ''
  const pages = [
    [stage, `${origin}/?mode=obs&desktop=1${demoQuery}`],
    [control, `${origin}/operator?mode=operator&desktop=1${demoQuery}`],
    [subtitle, `${origin}/subtitle?mode=subtitle&desktop=1`],
  ]
  for (const [window, page] of pages) {
    window.on('page-title-updated', event => event.preventDefault())
    window.webContents.setWindowOpenHandler(
      window === control
        ? ({ url }) => {
            const external = controlExternalUrl(url, origin, blivechatOrigin)
            if (external !== null) void shell.openExternal(external)
            return { action: 'deny' }
          }
        : () => ({ action: 'deny' })
    )
    const restrictPage = event => {
      if (event.url !== page) event.preventDefault()
    }
    window.webContents.on('will-navigate', restrictPage)
    window.webContents.on('will-frame-navigate', restrictPage)
    window.webContents.on('will-redirect', restrictPage)
  }
  let releasing
  const releaseCapture = () => releasing ??= releaseControlCapture(control.webContents)
    .then(() => true, error => {
      console.error('desktop.control.close', String(error))
      return false
    })
    .finally(() => { releasing = undefined })
  if (managedKernel === null) releaseExternalCapture = () => !control.isDestroyed() && releaseCapture()
  control.on('close', async event => {
    event.preventDefault()
    if (shuttingDown) return
    control.hide()
    const released = await releaseCapture()
    if (shuttingDown || control.isDestroyed()) return
    if (!released) control.show()
  })
  subtitle.on('close', event => {
    if (shuttingDown) return
    event.preventDefault()
    subtitle.hide()
  })
  const onStageClose = () => { void exitApp(0) }
  stage.once('closed', onStageClose)
  let promptingSetup = false
  const appMenu = Menu.buildFromTemplate([
    {
      label: '窗口',
      submenu: [
        {
          label: '显示控制台',
          click: () => {
            if (!control.isDestroyed()) {
              control.show()
              control.focus()
            }
          },
        },
        {
          id: 'toggle-subtitle',
          label: '显示字幕窗口',
          type: 'checkbox',
          checked: true,
          click: item => {
            if (!subtitle.isDestroyed()) {
              if (!item.checked) subtitle.hide()
              else if (subtitleUnlocked) subtitle.show()
              else subtitle.showInactive()
            }
          },
        },
        {
          id: 'unlock-subtitle-drag',
          label: '解锁拖动字幕位置',
          type: 'checkbox',
          checked: false,
          click: item => {
            subtitleUnlocked = item.checked
            applySubtitleDragMode()
          },
        },
        { type: 'separator' },
        {
          label: '控制台置顶',
          type: 'checkbox',
          checked: true,
          click: item => {
            if (!control.isDestroyed()) control.setAlwaysOnTop(item.checked)
          },
        },
        {
          label: '字幕窗口置顶',
          type: 'checkbox',
          checked: true,
          click: item => {
            if (!subtitle.isDestroyed()) subtitle.setAlwaysOnTop(item.checked)
          },
        },
        { type: 'separator' },
        ...(portableDataDir && !cli.configPath && voiceSetupBase() && managedKernel ? [{
          label: '重启并配置语音…',
          click: async () => {
            if (promptingSetup || shuttingDown) return
            promptingSetup = true
            try {
              if (!voiceSetupBase()) return await dialog.showMessageBox(control, existingConfig)
              const { response } = await dialog.showMessageBox(control, {
                type: 'question', message: '退出当前控制台并打开首次语音配置？',
                detail: '这会停止本次内核和播报。', buttons: ['取消', '重启'], defaultId: 0, cancelId: 0,
              })
              if (response !== 1 || shuttingDown) return
              if (!voiceSetupBase()) return await dialog.showMessageBox(control, existingConfig)
              app.relaunch({ args: ['--voice-setup', ...args] })
              await exitApp(0)
            } catch (error) {
              console.error('desktop.voice-setup', String(error))
            } finally {
              promptingSetup = false
            }
          },
        }] : []),
        {
          label: '退出',
          click: () => {
            void exitApp(0)
          },
        },
      ],
    },
  ])
  Menu.setApplicationMenu(appMenu)
  subtitle.on('show', () => {
    const item = appMenu.getMenuItemById('toggle-subtitle')
    if (item) item.checked = true
  })
  subtitle.on('hide', () => {
    const item = appMenu.getMenuItemById('toggle-subtitle')
    if (item) item.checked = false
  })
  // Closing the stage can reject loadURL before Electron emits 'closed'.
  stage.once('close', onStageClose)
  await Promise.all(pages.map(([window, page]) => window.loadURL(page)))
  if (shuttingDown) return
  stage.off('close', onStageClose)
  if (!control.isDestroyed() && !control.isVisible()) control.show()
}).catch(async error => {
  await exitApp(1, { title: 'CueTori 桌面启动失败', message: String(error) })
})
