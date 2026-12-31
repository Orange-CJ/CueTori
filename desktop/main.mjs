import { app, BrowserWindow, ipcMain, Menu, dialog, screen, session, shell } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { shutdownMs } from '../contracts/shutdown.mjs'
import { vtsPreflightMs } from '../contracts/vts.mjs'
import { bindLocale, checkLocalDirectory, initLocale, t } from './locale.mjs'
import { voiceSetupBase } from './setupCheck.mjs'
import { checkBliveChatHandoff, isNativeStart, portableDataDir, readBliveChatBridgeFile, readConfigSource,
  resolveBlivechatPort, stripReaderCredentials, usesBlivechat, withoutEventSources } from '../server/config-source.mjs'
import { controlExternalUrl, createOperatorHeaderFilter, exchangeVerifiedSession, probeKernelHealth } from './auth.mjs'
import { buildManagedKernelArgs, buildRelaunchArgs, desktopAppArgs, nativeCheckMessage, parseDesktopArgs, vtsCheckMessage } from './cli.mjs'
import { desktopExitCode, releaseControlCapture, stopManagedKernel } from './shutdown.mjs'

// Direct launches of the packaged app bypass both source launchers. Cover app.relaunch too.
stripReaderCredentials(process.env)
process.chdir(fileURLToPath(new URL('..', import.meta.url)))
const args = desktopAppArgs(process.argv, app.isPackaged)
const setupRequested = Boolean(portableDataDir && args[0] === '--voice-setup')
const makerOnly = Boolean(portableDataDir && args.length === 1 && args[0] === '--make-voice')
const studioArgs = setupRequested ? args.slice(1) : args
const cli = parseDesktopArgs(makerOnly ? ['--rehearsal'] : studioArgs)
if (setupRequested && (cli.configPath || cli.noKernel || cli.rehearsal || cli.playground))
  throw Error('--voice-setup requires a managed desktop with the default config')
initLocale(cli.localeDir)
if (cli.playground) checkLocalDirectory(cli.userDataDir)
const firstVisit = Boolean(!cli.playground && portableDataDir &&
  (setupRequested || (!args.length && !existsSync(cli.userDataDir))) && voiceSetupBase())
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
  let notifying = false
  app.on('second-instance', async (_event, _argv, _cwd, data) => {
    if (shuttingDown) return
    const [window] = BrowserWindow.getAllWindows()
    if (window?.isMinimized()) window.restore()
    window?.focus()
    // The second launch can explain a conflict, never change this window's IPC access.
    if (data?.mode === mode || notifying) return
    const labels = { maker: t('制作音色', 'Voice maker'), setup: t('首次语音配置', 'Voice setup'), rehearsal: t('离线试播', 'Offline rehearsal') }
    const notice = {
      type: 'info', message: t('当前已打开「' + labels[mode] + '」。', labels[mode] + ' is already open.'),
      detail: data?.mode === 'setup'
        ? t('请先关闭当前窗口，再打开 CueTori。可在试播页选择「首次语音配置」，或在控制台的「窗口」菜单选择「重启并配置语音」。', 'Close this window and reopen CueTori. Choose Voice setup in the rehearsal, or Window → Restart for voice setup in the console.')
        : t('请先关闭当前窗口，再重新打开需要的功能。', 'Close this window before reopening the tool you need.'),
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
const existingConfig = () => ({
  type: 'info', message: t('已检测到本地配置，首次语音配置不会覆盖它。', 'A local configuration exists. Voice setup will leave it unchanged.'),
  detail: t('如需加载已有配置，请退出后重新打开 CueTori。', 'Quit and reopen CueTori to use your saved settings.'),
})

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

const configSource = rehearsal || cli.playground ? null : await readConfigSource(configPath)

let managedKernel = null
let closeControlOnExit = null
let kernelLogClosed = Promise.resolve()

let vtsReleaseWarning = false
let rendererCheck = null
let setupJob = null

function nodeRuntime(env = withoutEventSources()) {
  const nodeBin = app.isPackaged ? process.execPath :
    (process.env.NODE_EXE || process.env.npm_node_execpath || 'node').replace(/^"|"$/g, '')
  if (app.isPackaged) {
    env.ELECTRON_RUN_AS_NODE = '1'
    env.PYTHONDONTWRITEBYTECODE = '1'
  }
  return { nodeBin, env }
}

function checkRenderer(target, port, signal, { candidateDir, nativeStart } = {}) {
  const { nodeBin, env } = nodeRuntime()
  const vts = target === 'vts'
  const checkArgs = vts
    ? ['--import', 'tsx', 'tools/vts-bridge/main.ts', '--check', '--runtime-dir', candidateDir ?? runtimeDir,
      '--stage-port', String(port), ...(candidateDir ? ['--check-id'] : [])]
    : ['--import', 'tsx', 'server/checkNativeStage.ts', '--runtime-dir', runtimeDir, '--renderer', 'live2d',
      ...(nativeStart ? ['--native-start', nativeStart] : []),
      ...(danmakuSource === 'web' ? ['--danmaku-source', 'web'] : []),
      ...(cli.blivechatConfig ? ['--danmaku-source', 'blivechat', '--blivechat-config', cli.blivechatConfig] : []),
      ...(configPath === undefined ? [] : ['--config', configPath]),
      ...(explicitPort === null ? [] : ['--port', String(port)])]
  return new Promise(resolveCheck => {
    execFile(nodeBin, checkArgs, { env, signal, timeout: vts ? vtsPreflightMs : 8000, windowsHide: true, killSignal: 'SIGKILL' },
      (error, stdout) => {
        if (signal.aborted) return resolveCheck(t('已取消渲染端切换。', 'Renderer switch cancelled.'))
        if (error?.killed) return resolveCheck(vts ? t('VTS 预检超时，当前舞台未切换。请等皮套加载完成后重试。', 'VTS check timed out. The stage is unchanged. Wait for the avatar to load and try again.') : t('原生舞台预检超时，请检查角色资源后重试。', 'Native stage check timed out. Check the avatar files and try again.'))
        const status = stdout.trim()
        if (!error && status === 'ready') return resolveCheck(null)
        if (candidateDir && (status === 'model' || status === 'model_changed')) return resolveCheck(t('皮套已更换、改名或卸载。请加载刚才核对的皮套，或返回上一步重新读取。', 'The avatar changed, was renamed or unloaded. Load the original avatar or go back and scan again.'))
        if (candidateDir && status === 'auth') return resolveCheck(t('授权失效，请返回上一步重新连接。', 'Authorization expired. Go back and reconnect.'))
        // Never forward stderr, credentials or arbitrary child output to the page.
        resolveCheck(vts ? vtsCheckMessage(status, app.isPackaged) : nativeCheckMessage(status))
      })
  })
}

async function forceStop(child) {
  if (process.platform === 'win32') {
    const taskkill = process.env.SystemRoot
      ? join(process.env.SystemRoot, 'System32', 'taskkill.exe')
      : 'taskkill'
    await new Promise(resolveKill => {
      execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: shutdownMs.taskkill, env: withoutEventSources() }, error => {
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

async function exitApp(code = 0, failure = null, relaunchArgs = null) {
  if (shuttingDown) return
  shuttingDown = true
  rendererCheck?.abort()
  if (code === 0 && closeControlOnExit) await closeControlOnExit()
  if (setupJob) await waitForClose(setupJob, 'desktop.vts-setup', 3000)
  if (stopRehearsal) {
    if (cli.playground) {
      // The test session owns its child shutdown deadline.
      try { await stopRehearsal() } catch (error) {
        console.error('desktop.playground', String(error))
        code ||= 1
      }
    } else if (!await waitForClose(stopRehearsal(), 'desktop.rehearsal', 5000)) code ||= 1
  }
  const child = managedKernel
  managedKernel = null
  const started = performance.now()
  const result = await stopManagedKernel(child, forceStop, cli.demoAudit)
  const stopped = performance.now()
  if (result !== null && result.code !== 0) console.error('desktop.kernel.shutdown', result)
  // Child exit can precede the last pipe reads and the log file's close event.
  await waitForClose(kernelLogClosed, 'desktop.log', 2000)
  let exitCode = desktopExitCode(code, result)
  if (vtsReleaseWarning && !failure && exitCode === 0) {
    dialog.showMessageBoxSync({
      type: 'warning', title: t('VTS 释放未确认', 'VTS release unconfirmed'),
      message: t('请在 VTS 中检查嘴部和映射表情。再次使用桥接前，只关闭确认由桥接遗留的表情。', 'Check the mouth and mapped expressions in VTS. Before reconnecting, disable only expressions left active by the bridge.'),
      buttons: [relaunchArgs ? t('继续重启', 'Continue restart') : t('退出桌面', 'Quit')],
    })
  }
  if (relaunchArgs !== null) {
    // A killed child can have exited without flushing the previous session.
    if (exitCode !== 0 || result?.code !== 0) {
      exitCode ||= 1
      failure = { title: t('已取消桌面重启', 'Desktop restart cancelled'), message: t('托管内核未正常退出，请检查运行目录中的 desktop-kernel.log 后手动启动。', 'The managed kernel did not exit cleanly. Check desktop-kernel.log in the runtime folder and start CueTori manually.') }
    } else {
      try {
        app.relaunch({ args: relaunchArgs })
      } catch (error) {
        console.error('desktop.relaunch', String(error))
        exitCode = 1
        failure = { title: t('桌面重启失败', 'Restart failed'), message: t('托管内核已退出，请手动启动桌面。', 'The managed kernel has stopped. Start CueTori manually.') }
      }
    }
  }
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

  const { nodeBin, env } = nodeRuntime({ ...process.env })
  const kernelArgs = buildManagedKernelArgs(cli, port)

  const child = spawn(nodeBin, kernelArgs, {
    cwd: process.cwd(),
    env,
    stdio: cli.renderer === 'vts' ? ['pipe', 'pipe', 'pipe', 'ipc'] : 'pipe',
    windowsHide: true,
  })
  managedKernel = child
  if (cli.renderer === 'vts') child.on('message', message => {
    if (message === 'vts.release_unconfirmed') vtsReleaseWarning = true
  })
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
  if (cli.playground) {
    const { openPlayground } = await import('./playground.mjs')
    if (shuttingDown) return
    await openPlayground(cli, { onShutdown: stop => { stopRehearsal = stop } })
    return
  }
  if (configSource === null) {
    if (setupRequested && (!firstVisit || !voiceSetupBase())) {
      await dialog.showMessageBox(existingConfig())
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
  const blivechatPort = resolveBlivechatPort(configSource.blivechatPort, port, usesBlivechat(configSource, danmakuSource))
  const origin = new URL(`http://127.0.0.1:${port}`).origin
  const blivechatOrigin = new URL(`http://127.0.0.1:${blivechatPort}`).origin
  const localSession = session.fromPartition(`persist:live2d-${port}`)
  localSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  let usingVts = false
  const probeHealth = async () => {
    const probe = await probeKernelHealth(fetch, origin)
    if (probe.status === 'foreign') throw new Error(t(`端口 ${port} 已被其他服务占用，无法连接 CueTori 内核。`, `Another service is using port ${port}. Cannot connect to CueTori.`))
    if (probe.status === 'ready') {
      const renderer = probe.renderer ?? 'live2d'
      if (cli.renderer !== undefined && renderer !== cli.renderer)
        throw new Error(t(`端口 ${port} 的内核使用 ${renderer}，与 --renderer ${cli.renderer} 不一致。请关闭旧内核或更换端口。`, `Port ${port} uses ${renderer}, which conflicts with --renderer ${cli.renderer}. Stop that kernel or choose another port.`))
      usingVts = renderer === 'vts'
    }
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
        throw new Error(t(`等待已启动的内核完成初始化超时（${origin}）`, `Timed out waiting for the kernel at ${origin} to initialize.`))
      }
    }
    let kernelRunning = probe.status === 'ready'
    if (kernelRunning) {
      checkBliveChatHandoff(runtimeDir, cli.blivechatConfig ?? configSource.blivechatConfig)
      const strict = cli.blivechatConfig && (await readBliveChatBridgeFile(cli.blivechatConfig))?.strictHandoff
      if (strict !== undefined && strict !== false)
        throw new Error(t('受保护的 BliveChat 场次必须新启动内核。', 'Protected BliveChat sessions require a new kernel.'))
    }
    if (kernelRunning && cli.nativeStart)
      throw new Error(t('已有运行中的内核，无法指定本次启动角色。请关闭旧内核或使用空闲端口。', 'A running kernel already owns the avatar. Stop it or choose a free port.'))
    if (kernelRunning && cli.manifest !== undefined)
      throw new Error(t('无法用 --manifest 核对已运行的内核。请关闭旧内核或选择空闲端口。', 'Cannot verify a running kernel with --manifest. Stop it or choose a free port.'))
    if (kernelRunning && cli.includeBuiltins)
      throw new Error(t('无法对已运行的内核使用 --with-builtin-plugins。请关闭旧内核或选择空闲端口。', 'Cannot apply --with-builtin-plugins to a running kernel. Stop it or choose a free port.'))
    if (kernelRunning && cli.demoAudit)
      throw new Error(t('无法为已运行的内核启用 --demo-audit。请关闭旧内核或选择空闲端口。', 'Cannot enable --demo-audit for a running kernel. Stop it or choose a free port.'))
    if (kernelRunning && hasDanmakuSource && probe.danmakuSource !== danmakuSource) {
      throw new Error(
        t(`端口 ${port} 已有运行中的内核（当前弹幕源：${probe.danmakuSource ?? '未知'}），与请求的 --danmaku-source ${danmakuSource} 不一致；请先关闭旧内核或更换端口。`, `Port ${port} is using ${probe.danmakuSource ?? 'unknown'} instead of --danmaku-source ${danmakuSource}. Stop that kernel or choose another port.`)
      )
    }
    if (!kernelRunning) {
      if (noKernel) {
        throw new Error(t(`未检测到运行中的内核（${origin}），且已指定 --no-kernel。`, `No kernel found at ${origin} with --no-kernel enabled.`))
      }
      if (!existsSync(resolve('web/dist/index.html'))) {
        throw new Error(t('缺少前端构建产物 web/dist，请先执行 npm run build。', 'Missing web/dist. Run npm run build first.'))
      }
      const launched = await startManagedKernel(port)
      const deadline = Date.now() + 20000
      while (Date.now() < deadline) {
        if (launched.getSpawnError() !== null) {
          throw new Error(t(`启动 Node 内核失败：${String(launched.getSpawnError())}`, `Could not start the Node kernel. ${String(launched.getSpawnError())}`))
        }
        if (launched.child.exitCode !== null || launched.child.signalCode !== null) {
          throw new Error(
            t(`内核启动后提前退出（code=${launched.child.exitCode}）。\n日志：${launched.logPath}\n${launched.getStderr()}`, `Kernel exited during startup (code=${launched.child.exitCode}).\n${launched.logPath}\n${launched.getStderr()}`)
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
        throw new Error(t(`等待内核监听 ${origin} 超时，请查看日志：${launched.logPath}`, `Timed out waiting for ${origin}. Check ${launched.logPath}.`))
      }
    }

    await localSession.cookies.remove(origin, 'vtuber_session').catch(() => {})
    operatorSessionToken = await exchangeVerifiedSession({
      fetchFn: fetch,
      t,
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
    if (!metrics.ok) throw new Error(t('内核拒绝操作员会话。', 'The kernel rejected the operator session.'))
    if (managedKernel !== null) {
      const child = managedKernel
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(t(`内核在桌面启动期间退出（code=${child.exitCode}, signal=${child.signalCode}）。`, `Kernel exited during desktop startup (code=${child.exitCode}, signal=${child.signalCode}).`))
      }
      child.once('exit', (code, signal) => {
        if (shuttingDown) return
        console.error(`desktop.kernel unexpected exit (code=${code}, signal=${signal}); see ${resolve(runtimeDir, 'desktop-kernel.log')}`)
        void exitApp(1)
      })
    }
  } catch (error) {
    await exitApp(1, { title: t('无法启动或连接 CueTori 内核', 'Cannot start or connect to the CueTori kernel'), message: String(error) })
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
  const stage = usingVts ? null : new BrowserWindow({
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
    webPreferences: {
      ...preferences,
      preload: resolve('desktop/control-preload.cjs'),
    },
  })
  control.once('ready-to-show', () => {
    if (!shuttingDown && !control.isDestroyed()) control.show()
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
      `document.documentElement.lang = '${t('zh-CN', 'en')}'; document.body.classList.toggle('subtitle-unlocked', ${subtitleUnlocked})`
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
  const controlPage = `${origin}/operator?mode=operator&desktop=1${demoQuery}`
  const pages = [
    ...(stage ? [[stage, `${origin}/?mode=obs&desktop=1${demoQuery}`]] : []),
    [control, controlPage],
    [subtitle, `${origin}/subtitle?mode=subtitle&desktop=1`],
  ]
  let switchingRenderer = false
  let promptingSetup = false
  const isControlSender = event => !control.isDestroyed() && event.sender === control.webContents &&
    event.senderFrame === control.webContents.mainFrame && event.senderFrame.url === controlPage
  const assertControlSender = event => {
    if (!isControlSender(event)) throw new Error('Invalid desktop control request')
  }
  control.webContents.ipc.on('desktop:close-control', event => {
    if (!isControlSender(event)) return console.warn('desktop.control.invalid_close')
    control.close()
  })
  ipcMain.handle('desktop:renderer-state', event => {
    assertControlSender(event)
    const managed = managedKernel !== null
    return {
      current: usingVts ? 'vts' : 'live2d',
      managed,
      checking: rendererCheck !== null,
      switching: switchingRenderer,
      launchSource: danmakuSource,
      hasNativeDefault: Boolean(configSource.modelUrl),
      ...(managed ? {} : {
        reason: t('当前连接外部内核，无法由桌面端重启；请先停止旧内核，再用 --renderer 参数启动。', 'The console cannot restart an external kernel. Stop it and restart with --renderer.'),
      }),
    }
  })
  let setup
  const setupUnavailable = () => !managedKernel || shuttingDown || switchingRenderer || promptingSetup
  const cancelSetup = () => {
    if (!setup) return
    setup = undefined
    rendererCheck?.abort()
  }
  control.webContents.on('did-start-navigation', event => { if (event.isMainFrame) cancelSetup() })
  control.webContents.on('render-process-gone', cancelSetup)
  const ipc = control.webContents.ipc
  ipc.handle('desktop:vts-setup-state', async event => {
    assertControlSender(event)
    if (usingVts || setupUnavailable()) return { ok: false, message: t('请从托管的原生舞台打开首次配置。', 'Open setup from the managed native stage.') }
    try {
      const { vtsSetupState } = await import('./vtsSetup.mjs')
      return await vtsSetupState(runtimeDir)
    } catch {
      return { ok: false, message: t('无法读取 VTS 配置，请检查桌面组件。', 'Cannot read the VTS configuration. Check the desktop components.') }
    }
  })
  ipc.handle('desktop:vts-model-change', async (event, action) => {
    assertControlSender(event)
    if ((action !== 'prepare' && action !== 'resume') || !usingVts || setupUnavailable() || rendererCheck || setup)
      return { ok: false, message: t('请从托管 VTS 舞台操作，并先结束当前预检或配置。', 'Use the managed VTS stage and finish the current check or setup first.') }
    rendererCheck = new AbortController()
    const { signal } = rendererCheck
    try {
      setupJob = import('./vtsSetup.mjs').then(({ changeVtsModel }) => {
        signal.throwIfAborted()
        if (!isControlSender(event) || setupUnavailable()) throw Error('Desktop unavailable')
        return changeVtsModel(managedKernel, action, signal)
      })
      return await setupJob
    } catch {
      return { ok: false, message: t('未收到换模确认，请检查桌面与内核连接。', 'Avatar switch unconfirmed. Check the desktop connection to the kernel.') }
    } finally {
      rendererCheck = setupJob = null
    }
  })
  ipc.handle('desktop:vts-profiles', async (event, edit) => {
    assertControlSender(event)
    try {
      const { vtsProfiles } = await import('./vtsProfiles.mjs')
      if (!isControlSender(event) || setupUnavailable() || rendererCheck || setup)
        return { ok: false, message: t('请先结束正在进行的预检或配置。', 'Finish the current check or setup first.') }
      return vtsProfiles(runtimeDir, edit)
    } catch {
      return { ok: false, message: t('无法打开皮套档案，请检查桌面组件。', 'Cannot open avatar profiles. Check the desktop components.') }
    }
  })
  ipc.on('desktop:vts-setup-cancel', (event, id) => {
    if (isControlSender(event) && setup?.id === id) cancelSetup()
  })
  ipc.handle('desktop:vts-setup-preview', async (event, id, vtsPort, mode, choice) => {
    assertControlSender(event)
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || !Number.isInteger(vtsPort))
      return { ok: false, message: t('无效的 VTS 配置请求。', 'Invalid VTS setup request.') }
    if (setupUnavailable() || rendererCheck || setup || (usingVts && mode !== 'profiles'))
      return { ok: false, message: t('当前无法配置，请稍后重试。', 'Setup is busy. Try again later.') }
    rendererCheck = new AbortController()
    const { signal } = rendererCheck
    setup = { id }
    try {
      const kernel = managedKernel
      setupJob = import('./vtsSetup.mjs').then(({ prepareVtsSetup, changeVtsModel }) => prepareVtsSetup({
        ...nodeRuntime(), dir: runtimeDir, port: vtsPort, stagePort: port, signal, mode, choice,
        checkPrepared: usingVts ? async checkSignal => {
          const result = await changeVtsModel(kernel, 'check', checkSignal)
          return result.ok ? null : result.message
        } : undefined,
        approveReuse: async destination => {
          signal.throwIfAborted()
          const { response } = await dialog.showMessageBox(control, {
            type: 'question', signal, message: t('使用已有的 VTS 授权？', 'Use the saved VTS authorization?'),
            detail: t('无法从当前配置确认授权端口。请确认本机端口 ' + destination + ' 是你打开的 VTube Studio 插件 API。', 'The saved port is unknown. Confirm that local port ' + destination + ' belongs to your VTube Studio plugin API.'),
            buttons: [t('取消', 'Cancel'), t('确认并连接', 'Confirm and connect')], defaultId: 0, cancelId: 0,
          })
          return response === 1
        },
      }))
      const result = await setupJob
      if (signal.aborted || setupUnavailable() || !isControlSender(event))
        return { ok: false, message: t('已取消 VTS 配置。', 'VTS setup cancelled.') }
      if (!result.ok) return { ok: false, message: result.message }
      setup.draft = result
      return { ok: true, preview: result.preview }
    } catch {
      return { ok: false, message: t('无法启动 VTS 配置工具，请检查程序是否完整。', 'Cannot start VTS setup. Check your installation.') }
    } finally {
      if (!setup?.draft) setup = undefined
      rendererCheck = setupJob = null
    }
  })
  ipcMain.handle('desktop:switch-renderer', async (event, target, setupId, nativeStart) => {
    assertControlSender(event)
    if (target !== 'live2d' && target !== 'vts') return { ok: false, message: t('不支持的渲染端选项。', 'Unsupported renderer.') }
    if (nativeStart !== undefined && !isNativeStart(target, nativeStart))
      return { ok: false, message: t('不支持的原生角色选项。', 'Unsupported native avatar.') }
    if (shuttingDown || switchingRenderer || rendererCheck || promptingSetup) return { ok: false, message: t('正在检查或重启，请稍候。', 'A check or restart is in progress. Please wait.') }
    if (managedKernel === null) {
      return { ok: false, message: t('当前连接外部内核，无法由桌面端重启；请先停止旧内核，再用 --renderer 参数启动。', 'The console cannot restart an external kernel. Stop it and restart with --renderer.') }
    }
    const current = usingVts ? 'vts' : 'live2d'
    const draft = setup?.draft
    if (target === current && !(usingVts && draft?.preview.archive))
      return { ok: false, message: t('当前已处于所选渲染端。', 'This renderer is already in use.') }
    if ((setupId !== undefined || setup) && (target !== 'vts' || !draft || setup.id !== setupId))
      return { ok: false, message: t('配置预览已失效，请重新读取皮套。', 'Preview expired. Scan the avatar again.') }
    const relaunchArgs = buildRelaunchArgs(studioArgs, target, app.isPackaged, nativeStart)
    rendererCheck = new AbortController()
    const { signal } = rendererCheck
    try {
      if (draft) setupJob = draft.preflight(dir => checkRenderer(target, port, signal, { candidateDir: dir }), signal)
      const message = await (setupJob ?? checkRenderer(target, port, signal, { nativeStart }))
      if (message !== null) return { ok: false, message }
      if (shuttingDown || signal.aborted || !managedKernel || !isControlSender(event))
        return { ok: false, message: t('已取消渲染端切换。', 'Renderer switch cancelled.') }
      if (draft) {
        const failure = draft.save()
        if (failure) return { ok: false, message: failure }
        setup = undefined
      }
    } catch {
      return { ok: false, message: t('预检未完成，请检查运行目录和桌面组件。当前舞台未切换。', 'Preflight check failed. Check the runtime folder and desktop components. The stage is unchanged.') }
    } finally {
      rendererCheck = setupJob = null
    }
    switchingRenderer = true
    // Claim shutdown before returning to IPC so a concurrent quit cannot drop the relaunch.
    void exitApp(0, null, relaunchArgs)
    return { ok: true }
  })
  control.once('closed', () => {
    cancelSetup()
    ipcMain.removeHandler('desktop:renderer-state')
    ipcMain.removeHandler('desktop:switch-renderer')
    // With VTS the control owns shutdown, including direct window destruction.
    if (!stage && !switchingRenderer) void exitApp(0)
  })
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
  closeControlOnExit = async () => {
    if (control.isDestroyed()) return
    control.hide()
    // Keep the page alive for cancellation, then stop its polling before kernel shutdown.
    await releaseCapture()
    if (!control.isDestroyed()) control.destroy()
  }
  control.on('close', async event => {
    event.preventDefault()
    if (shuttingDown || switchingRenderer) return
    cancelSetup()
    rendererCheck?.abort()
    // A hidden native control stays alive. VTS exits only after the cancellation has settled.
    if (stage) control.hide()
    const released = await releaseCapture()
    if (shuttingDown || switchingRenderer || control.isDestroyed()) return
    if (!released) control.show()
    else if (!stage) control.destroy() // 'closed' exits without requesting the same release twice.
  })
  subtitle.on('close', event => {
    if (shuttingDown) return
    event.preventDefault()
    subtitle.hide()
  })
  const onStageClose = () => { void exitApp(0) }
  stage?.once('closed', onStageClose)
  const canSetupVoice = portableDataDir && !cli.configPath && voiceSetupBase() && managedKernel
  const buildMenu = () => Menu.buildFromTemplate([
    {
      label: t('窗口', 'Window'),
      submenu: [
        {
          label: t('显示控制台', 'Show console'),
          click: () => {
            if (!shuttingDown && !control.isDestroyed()) {
              control.show()
              control.focus()
            }
          },
        },
        {
          id: 'toggle-subtitle',
          label: t('显示字幕窗口', 'Show subtitles'),
          type: 'checkbox',
          checked: subtitle.isVisible(),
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
          label: t('解锁拖动字幕位置', 'Unlock subtitle position'),
          type: 'checkbox',
          checked: subtitleUnlocked,
          click: item => {
            subtitleUnlocked = item.checked
            applySubtitleDragMode()
          },
        },
        { type: 'separator' },
        {
          label: t('控制台置顶', 'Keep console on top'),
          type: 'checkbox',
          checked: control.isAlwaysOnTop(),
          click: item => {
            if (!control.isDestroyed()) control.setAlwaysOnTop(item.checked)
          },
        },
        {
          label: t('字幕窗口置顶', 'Keep subtitles on top'),
          type: 'checkbox',
          checked: subtitle.isAlwaysOnTop(),
          click: item => {
            if (!subtitle.isDestroyed()) subtitle.setAlwaysOnTop(item.checked)
          },
        },
        { type: 'separator' },
        ...(canSetupVoice ? [{
          label: t('重启并配置语音…', 'Restart for voice setup…'),
          click: async () => {
            if (promptingSetup || shuttingDown || rendererCheck || switchingRenderer) return
            promptingSetup = true
            try {
              if (!voiceSetupBase()) return await dialog.showMessageBox(control, existingConfig())
              const { response } = await dialog.showMessageBox(control, {
                type: 'question', message: t('退出当前控制台并打开首次语音配置？', 'Quit the console and open voice setup?'),
                detail: t('这会停止本次内核和播报。', 'This stops the kernel and speech playback.'), buttons: [t('取消', 'Cancel'), t('重启', 'Restart')], defaultId: 0, cancelId: 0,
              })
              if (response !== 1 || shuttingDown) return
              if (!voiceSetupBase()) return await dialog.showMessageBox(control, existingConfig())
              await exitApp(0, null, ['--voice-setup', ...args])
            } catch (error) {
              console.error('desktop.voice-setup', String(error))
            } finally {
              promptingSetup = false
            }
          },
        }] : []),
        {
          label: t('退出', 'Quit'),
          click: () => {
            void exitApp(0)
          },
        },
      ],
    },
  ])
  let appMenu = buildMenu()
  Menu.setApplicationMenu(appMenu)
  bindLocale(control.webContents, controlPage, () => {
    applySubtitleDragMode()
    appMenu = buildMenu()
    Menu.setApplicationMenu(appMenu)
  })
  subtitle.on('show', () => {
    const item = appMenu.getMenuItemById('toggle-subtitle')
    if (item) item.checked = true
  })
  subtitle.on('hide', () => {
    const item = appMenu.getMenuItemById('toggle-subtitle')
    if (item) item.checked = false
  })
  // Closing the stage can reject loadURL before Electron emits 'closed'.
  stage?.once('close', onStageClose)
  await Promise.all(pages.map(([window, page]) => window.loadURL(page)))
  if (shuttingDown) return
  stage?.off('close', onStageClose)
  if (!control.isDestroyed() && !control.isVisible()) control.show()
}).catch(async error => {
  await exitApp(1, { title: t('CueTori 桌面启动失败', 'CueTori desktop failed to start'), message: String(error) })
})
