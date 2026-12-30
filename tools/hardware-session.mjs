import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { createWriteStream } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, realpath, stat, writeFile, access } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { kernelGraceMs } from '../contracts/shutdown.mjs'
import { probeKernelHealth } from '../desktop/auth.mjs'
import { acceptanceVoices, validateVoiceConfig } from '../server/voice-config.mjs'
import { withoutEventSources } from '../server/config-source.mjs'
import {
  checkHardwareDirectory, hardwareCandidate, hardwareHashes, hardwareVoice, hardwareWorker,
  loadObsScene, obsStageUrl, obsUserIni, probeHardwareDevice, readHardwareSource, recordHardwareAfter,
} from './hardware-config.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
process.chdir(root)
if (!process.argv[2]) throw new Error('Acceptance directory argument required')
const obsRoot = process.env.LIVE2D_ACCEPTANCE_OBS
const evidence = process.env.LIVE2D_ACCEPTANCE_EVIDENCE
if (!obsRoot || !evidence || relative(resolve(evidence, '../scratch/obs'), resolve(obsRoot)) ||
    !/^run-[a-f0-9]{12}[/\\]evidence$/u.test(relative(resolve('artifacts/acceptance'), resolve(evidence))))
  throw new Error('Run through acceptance-sandbox.ps1 -ObsPort 8789')
const directory = resolve(process.argv[2])
await checkHardwareDirectory(root, directory, evidence)
const route = await hardwareCandidate(root)
await mkdir(directory, { recursive: true })
if (relative(directory, await realpath(directory))) throw new Error('Acceptance directory cannot be redirected')
const prior = (await readdir(directory)).find(name =>
  /^(?:stop-session|candidate\.json|empty-input\.jsonl|obs-scene-before\.json|obs-profile-before\.ini|protected-(?:before|after)\.json|pids\.json)$/i.test(name))
if (prior) throw new Error(`Use a fresh acceptance directory, found ${prior}`)
// Exclusive creation reserves the run before any backup or OBS mutation.
await mkdir(join(directory, 'state'))
await mkdir('artifacts/recordings', { recursive: true })
const userIni = obsRoot + '/config/obs-studio/user.ini'
const scenePath = obsRoot + '/config/obs-studio/basic/scenes/isolated.json'
const profilePath = obsRoot + '/config/obs-studio/basic/profiles/未命名/basic.ini'
for (const path of [scenePath, profilePath]) {
  if (relative(resolve(path), await realpath(path)) || (await stat(path)).nlink !== 1)
    throw new Error('Use independent OBS files without links')
}
const sceneBackup = join(directory, 'obs-scene-before.json')
const profileBackup = join(directory, 'obs-profile-before.ini')
await copyFile(scenePath, sceneBackup)
await copyFile(profilePath, profileBackup)
let obsSceneMutated = false
let obsProfileMutated = false
const protectedFiles = [...route.protectedFiles, scenePath, profilePath,
  'dependencies/obs-isolated/config/obs-studio/basic/scenes/isolated.json']
const before = await hardwareHashes(root, protectedFiles)
await writeFile(join(directory, 'protected-before.json'), JSON.stringify(before, null, 2))
const failures = []
const childEnv = { ...withoutEventSources(), PYTHONIOENCODING: 'utf-8' }
for (const key of Object.keys(childEnv)) {
  if (/^((deepseek|llm|gemini|openai|anthropic)_api_key|bili_cookie|blc_token|vtuber_plugin_data_dir)$/i.test(key)) delete childEnv[key]
}
// The kernel fills missing keys from the project's .env. Empty values prevent that fallback.
const kernelEnv = { ...childEnv, DEEPSEEK_API_KEY: '', LLM_API_KEY: '', GEMINI_API_KEY: '', OPENAI_API_KEY: '',
  ANTHROPIC_API_KEY: '', BILI_COOKIE: '', BLC_TOKEN: '',
  VTUBER_EVENT_TOKENS: '', VTUBER_EVENT_TOKENS_V2: '', VTUBER_EVENT_SOURCES_V2: '' }
const terminateChild = async (child, name) => {
  if (child === null || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise(done => child.once('exit', done))
  if (process.platform === 'win32' && child.pid) {
    const taskkill = process.env.SystemRoot
      ? join(process.env.SystemRoot, 'System32', 'taskkill.exe')
      : 'taskkill'
    await new Promise(done => {
      execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000, env: childEnv }, error => {
        if (error && error.code !== 128) console.error(`${name}.taskkill`, String(error))
        done()
      })
    })
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
  } else {
    try { child.kill('SIGTERM') } catch {}
  }
  await Promise.race([exited, delay(5000, undefined, { ref: false })])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await Promise.race([exited, delay(2000, undefined, { ref: false })])
    if (child.exitCode === null && child.signalCode === null) throw new Error(`${name} shutdown timeout`)
  }
}
let kernel = null, desktop = null, obs = null
const logsClosed = []
let interrupted = false
const interrupt = signal => {
  if (interrupted) return
  interrupted = true
  process.exitCode = signal === 'SIGINT' ? 130 : 143
  console.error('session interrupted', signal)
}
const checkStop = () => {
  if (interrupted) throw new Error('Session interrupted during startup')
}
process.on('SIGINT', interrupt)
process.on('SIGTERM', interrupt)
try {
  const configSource = await readHardwareSource(route.configPath)
  validateVoiceConfig(configSource)
  const voice = hardwareVoice(configSource, JSON.parse(await readFile('runtime/settings.json', 'utf8')))
  const manifest = JSON.parse(await readFile(route.manifest, 'utf8'))
  if (relative(resolve(hardwareWorker), resolve(configSource.ttsExecutable ?? hardwareWorker)) ||
      manifest.version !== 1 || manifest.files?.[hardwareWorker] !== before[hardwareWorker])
    throw new Error('Unexpected candidate worker or manifest')
  const scene = await loadObsScene(scenePath)
  if (await readFile(userIni, 'utf8') !== obsUserIni(scene.name)) throw new Error('Unexpected OBS profile or collection file')
  const browsers = scene.sources.filter(source => source.id === 'browser_source')
  if (browsers.length !== 1 || browsers[0].settings?.url !== obsStageUrl(8789))
    throw new Error('Unexpected OBS browser URL')
  const cover = scene.sources.find(source => source.name === '刷新占位')
  if (cover?.id !== 'image_source' || !cover.settings) throw new Error('OBS scene missing 刷新占位 source')
  cover.settings.file = resolve('artifacts/recordings/obs-hold.png').replaceAll('\\', '/')
  await access(cover.settings.file)
  let profile = await readFile(profilePath, 'utf8')
  if (!/^FilePath=/m.test(profile)) throw new Error('OBS profile missing FilePath')
  const recordingsDir = resolve(evidence, 'recordings').replaceAll('\\', '/')
  profile = profile.replace(/^FilePath=[^\r\n]*/m, () => 'FilePath=' + recordingsDir)
  const hostapi = probeHardwareDevice(configSource.python, route, childEnv)
  for (const port of [8789, 18981, 18982]) {
    const server = createServer(socket => socket.destroy()).listen(port, '127.0.0.1')
    await once(server, 'listening')
    await new Promise(done => server.close(done))
  }
  checkStop()
  obsSceneMutated = true
  await writeFile(scenePath, JSON.stringify(scene, null, 4))
  obsProfileMutated = true
  await writeFile(profilePath, profile)
  // Local playback uses an empty replay. It needs no live channel or model endpoint.
  const keys = ['python', 'ttsEngine', 'ttsExecutable', 'ttsModel', 'ttsSha256', 'cosyPrompt',
    'cosyPromptMode', 'voiceId', 'cudaBin', 'ttsPlaybackMode', 'cosyBufferSeconds', 'cosyFirstBufferSeconds',
    'cosyBackend', 'cosyDiffusionSteps', 'cosyThreads', 'cosyChunkTokens',
    'ttsBufferMarginMs', 'ttsLoudnessNormalize', 'ttsTargetRmsDbfs', 'ttsEmotionGainDb',
    'fillerFiles', 'modelUrl']
  const candidate = Object.fromEntries(keys.filter(key => key in configSource).map(key => [key, configSource[key]]))
  candidate.cosyVoices = acceptanceVoices(configSource.cosyVoices)
  candidate.port = 8789
  candidate.room = ''
  candidate.device = route.device
  await writeFile(join(directory, 'candidate.json'), JSON.stringify(candidate, null, 2), { flag: 'wx' })
  await writeFile(join(directory, 'state', 'settings.json'), JSON.stringify({
    revision: 0, mood_baseline: { valence: 0, arousal: 0.2 }, voice, idleTalkEnabled: false,
  }))
  await copyFile('runtime/stage-state.json', join(directory, 'state', 'stage-state.json'))
  await writeFile(join(directory, 'empty-input.jsonl'), '', { flag: 'wx' })
  const launch = async (bin, args, log, cwd = root, env = childEnv) => {
    const stream = createWriteStream(join(directory, log), { flags: 'wx' })
    await once(stream, 'open')
    logsClosed.push(new Promise(done => stream.once('close', done)))
    const report = error => failures.push(new Error(`${log}: ${error.message}`, { cause: error }))
    stream.on('error', report)
    try {
      checkStop()
      const child = spawn(bin, args, { cwd, windowsHide: log === 'kernel.log', stdio: ['pipe', 'pipe', 'pipe'], env })
      for (const pipe of child.stdio) pipe.on('error', report)
      child.stdout.pipe(stream, { end: false })
      child.stderr.pipe(stream, { end: false })
      child.once('close', (code, signal) => { stream.end(); console.log(log, 'close', code, signal) })
      await once(child, 'spawn')
      child.on('error', report)
      return child
    } catch (error) {
      stream.end()
      throw error
    }
  }
  kernel = await launch(process.execPath, ['--import', 'tsx', 'server/main.ts', '--managed', '--demo', '--demo-audit',
    '--manifest', route.manifest, '--config', join(directory, 'candidate.json'),
    '--runtime-dir', join(directory, 'state'), '--input', join(directory, 'empty-input.jsonl')],
    'kernel.log', root, kernelEnv)
  const deadline = Date.now() + 60000
  let ready = false
  while (Date.now() < deadline && !failures.length) {
    checkStop()
    if (kernel.exitCode !== null || kernel.signalCode !== null) throw new Error('kernel exited during startup')
    const probe = await probeKernelHealth(fetch, 'http://127.0.0.1:8789', { timeoutMs: 1000 })
    if (probe.status === 'foreign') throw new Error('Unexpected service on port 8789')
    ready = probe.status === 'ready'
    if (ready) break
    await delay(100)
  }
  if (!ready) throw new Error('kernel failed to become ready')
  desktop = await launch(resolve('node_modules/electron/dist/electron.exe'), ['--remote-debugging-port=18981',
    'desktop/main.mjs', '--no-kernel', '--demo', '--config', join(directory, 'candidate.json'), '--runtime-dir', join(directory, 'state')], 'desktop.log')
  obs = await launch(resolve(obsRoot, 'bin/64bit/obs64.exe'), ['--portable',
    '--collection', scene.name, '--remote-debugging-port=18982', '--disable-updater'],
    'obs.log', resolve(obsRoot, 'bin/64bit'))
  await writeFile(join(directory, 'pids.json'), JSON.stringify({
    root: resolve(root), manifest: route.manifest, hostapi, collection: scene.name,
    kernel: kernel.pid, desktop: desktop.pid, obs: obs.pid,
  }))
  console.log('session-started', directory, { kernel: kernel.pid, desktop: desktop.pid, obs: obs.pid })
  while (!failures.length && !interrupted) {
    try { await access(join(directory, 'stop-session')); break } catch (error) { if (error.code !== 'ENOENT') throw error }
    for (const [name, child] of Object.entries({ kernel, desktop, obs })) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${name} exited before session stop`)
    }
    await delay(250)
  }
} catch (error) {
  failures.push(error)
} finally {
  const results = await Promise.allSettled([terminateChild(obs, 'obs'), terminateChild(desktop, 'desktop')])
  for (const result of results) if (result.status === 'rejected') failures.push(result.reason)
  try {
    if (kernel !== null && kernel.exitCode === null && kernel.signalCode === null) {
      const exited = new Promise(done => kernel.once('exit', done))
      kernel.stdin.end('stop\n')
      let timer
      try {
        await Promise.race([
          exited,
          new Promise((_, fail) => {
            timer = setTimeout(() => fail(new Error('kernel shutdown timeout; inspect exact PID')), kernelGraceMs(true))
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    if (kernel !== null && kernel.exitCode !== 0) {
      throw new Error(`kernel shutdown failed (code=${kernel.exitCode}, signal=${kernel.signalCode})`)
    }
  } catch (error) {
    failures.push(error)
    try { await terminateChild(kernel, 'kernel') } catch (stopError) { failures.push(stopError) }
  }
  for (const [changed, backup, path] of [
    [obsSceneMutated, sceneBackup, scenePath],
    [obsProfileMutated, profileBackup, profilePath],
  ]) {
    if (!changed) continue
    try {
      await copyFile(backup, path)
    } catch (error) {
      failures.push(new Error(`OBS restore failed: ${path}`, { cause: error }))
    }
  }
  await recordHardwareAfter(root, directory, before, failures)
  const flushed = await Promise.race([
    Promise.all(logsClosed).then(() => true),
    delay(2000, false, { ref: false }),
  ])
  if (!flushed) failures.push(new Error('log close timeout'))
  process.off('SIGINT', interrupt)
  process.off('SIGTERM', interrupt)
  if (failures.length) throw new AggregateError(failures, 'Hardware session failed')
  console.log('session-stopped')
}
