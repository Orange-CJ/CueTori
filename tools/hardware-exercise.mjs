import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import { listPages, openPage } from './hardware-cdp.mjs'
import { exchangeVerifiedSession } from '../desktop/auth.mjs'
import {
  checkHardwareDirectory, hardwareCandidate, hardwareHashes, hardwareVoice, hardwareWorker, obsStageUrl, recordHardwareAfter,
} from './hardware-config.mjs'

const dir = resolve(process.argv[2])
const root = resolve(import.meta.dirname, '..'), origin = 'http://127.0.0.1:8789'
await checkHardwareDirectory(root, dir)
const { device, deviceName, protectedFiles, manifest } = await hardwareCandidate(root)
const pids = JSON.parse(await readFile(join(dir, 'pids.json'), 'utf8'))
if (relative(root, pids.root) || manifest !== pids.manifest || !Number.isSafeInteger(pids.hostapi))
  throw new Error('Unexpected hardware session or candidate root')
const candidate = JSON.parse(await readFile(join(dir, 'candidate.json'), 'utf8'))
// The crash case needs synthesis to still be in flight after playout starts.
if (candidate.ttsPlaybackMode === 'sentence') throw new Error('Worker crash exercise does not support sentence mode')
const label = process.argv[3] === '--emotions' ? 'final' : process.argv[3] ?? 'final'
if (!/^[a-z0-9_-]+$/iu.test(label) || /^stop-session$/iu.test(label)) throw new Error('Invalid exercise directory')
const output = join(dir, label)
const state = join(dir, 'state')
const auditRoot = join(root, 'artifacts', 'audits', 'state')
let audit, socket, authorization, page
const cancelled = new AbortController()
const { signal } = cancelled
const readyOf = entries => entries.findLast(e => e.source === 'device' && e.type === 'ready')
const journal = async expected => {
  const raw = await readFile(audit, 'utf8')
  // Ignore only the incomplete final line while the kernel is mid-flush.
  const entries = raw.split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line))
  if (entries.some(e => e.type === 'audit.limit')) throw new Error('Audit journal was truncated')
  // The device binds the turn at first PCM, after the HTTP acknowledgement.
  if (expected) {
    const ready = readyOf(entries)
    if (ready?.launchCount !== expected.launchCount || ready.devicePid !== expected.devicePid)
      throw new Error('Device generation changed during ' + expected.name)
  }
  return entries
}
async function request(path, body) {
  // Once submitted, keep the response ID so cancellation can stop only this demo.
  if (body?.type !== 'stop_demo') signal.throwIfAborted()
  const r = await fetch(origin + path, {
    method: body ? 'POST' : 'GET', body: JSON.stringify(body), redirect: 'error',
    headers: { Authorization: authorization, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(5000),
  })
  if (!r.ok) throw new Error(path + ' HTTP ' + r.status)
  return r.json()
}
const demo = body => request('/demo', body)
const wait = async (label, predicate, ms = 90000) => {
  const until = Date.now() + ms
  while (Date.now() < until) {
    signal.throwIfAborted()
    const result = await predicate()
    if (result) return result
    await delay(50)
  }
  throw new Error('timeout: ' + label)
}
// This function runs in the OBS page. Closing the CDP socket does not undo page changes.
function installProbe(owner) {
  if (window.__cosyRegression) throw new Error('OBS probe already installed')
  const rows = []
  const captionEnabled = new URLSearchParams(location.search).get('subtitle') === '1'
  const renderer = PIXI.Renderer.prototype
  const render = renderer.render
  let last = 0
  let hooked
  function sample() {
    if (performance.now() - last < 40) return
    last = performance.now()
    const core = hooked.coreModel.getModel()
    const get = id => core.parameters.values[core.parameters.ids.indexOf(id)]
    const chat = document.querySelector('.subtitle-card[data-caption-id]')
    rows.push({
      at: Date.now(), mouth: get('ParamMouthOpenY'), eye: get('ParamEyeLOpen'),
      captionEnabled, captionId: chat?.dataset.captionId, text: chat?.textContent ?? '',
      visible: chat ? chat.classList.contains('opacity-100') : null,
    })
  }
  function measured(stage, ...args) {
    if (window.__cosyRegression === probe) {
      const model = stage.children.find(c => c.internalModel)?.internalModel
      if (model !== hooked) {
        hooked?.off('beforeModelUpdate', sample)
        hooked = model
        hooked?.on('beforeModelUpdate', sample)
      }
    }
    return render.call(this, stage, ...args)
  }
  // A lost debugger cannot run the normal cleanup. Bound even the 11-case batch.
  const expiry = setTimeout(() => probe.finish(owner), 60 * 60 * 1000)
  const probe = {
    rows,
    finish(id) {
      if (id !== owner) return null
      clearTimeout(expiry)
      if (renderer.render === measured) renderer.render = render
      if (window.__cosyRegression === probe) delete window.__cosyRegression
      hooked?.off('beforeModelUpdate', sample)
      return rows
    },
  }
  window.__cosyRegression = probe
  renderer.render = measured
  return { installed: true, url: location.href }
}
async function findStage() {
  let pages
  try { pages = await listPages(18982) } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return null
    throw error
  }
  const matches = pages.filter(p => p.url === obsStageUrl(8789))
  if (matches.length > 1) throw new Error('Expected one isolated OBS browser')
  return matches[0]
}
const evaluate = async expression => {
  const r = await page.command('Runtime.evaluate', { expression, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text)
  return r.result.value
}
const cases = []
const normal = '大家好，今天继续用现在的声音和大家聊天。窗外的灯已经亮了，我们先把这句话完整说完，再安静地等一会儿。'
const long = '接下来我会连续说一段比较长的话，请留意声音、字幕和嘴型是不是一起变化。窗外的风慢慢停了，路边的灯一盏一盏亮起来。桌上的小杯子里还有一点温水，我刚刚把今天想聊的话题记在纸上。我们可以先聊聊最近看过的电影，再说说今天遇到的小事情。有人喜欢安静的夜晚，也有人喜欢热闹的街道。我觉得把每一天的小事慢慢讲出来，也是一种很舒服的陪伴。这段话后面还有一些内容，用来确认打断或者故障以后，旧声音不会重新冒出来。'

async function checkDevice(expected) {
  const status = await demo({ type: 'status' })
  if (!status.ok || !Number.isSafeInteger(status.devicePid) || status.devicePid <= 0 ||
      status.directory !== dirname(audit)) throw new Error('Device or audit session changed')
  if (expected && status.id !== expected.id) throw new Error('Demo changed before fault injection')
  const ready = readyOf(await journal(expected))
  if (ready?.devicePid !== status.devicePid || !Number.isSafeInteger(ready.launchCount) || ready.launchCount <= 0 ||
      ready.device?.index !== device || ready.device.name !== deviceName ||
      ready.device.hostapi !== pids.hostapi || !(ready.device.max_output_channels > 0))
    throw new Error('Unexpected audio endpoint or PID: ' + String(ready?.device?.name ?? 'missing'))
  return ready
}

async function stopDemo(item) {
  item.interrupt = await demo({ type: 'stop_demo', id: item.id })
  if (item.interrupt.ok !== true || item.interrupt.id !== item.id) throw new Error('Device stop not confirmed')
}

async function run(name, text, action, emotion = name === 'normal' ? 'happy' : 'neutral') {
  await checkVoice()
  const { devicePid, launchCount } = await checkDevice()
  const submittedAt = Date.now()
  const reply = await demo({ type: 'speak', text, emotion })
  if (!reply.ok || typeof reply.id !== 'string' || !reply.id) throw new Error(reply.message || 'Missing demo ID')
  const item = { name, emotion, id: reply.id, submittedAt, devicePid, launchCount }
  cases.push(item)
  if (reply.devicePid !== devicePid || reply.directory !== dirname(audit)) throw new Error('Device changed during submission')
  console.log('submitted', name, reply.id)
  const done = e => e.source === 'hub' && e.type === 'speak_done' && e.id === item.id
  const play = await wait('playback ' + name, async () => {
    const events = await journal(item)
    const started = events.findIndex(e => e.source === 'device' && e.type === 'played' && e.id === item.id)
    if (started < 0) {
      item.terminal = events.find(done)
      if (item.terminal) throw new Error('Playback ended without playout')
      return null
    }
    if (!events.some((e, i) => i < started && e.source === 'device' && e.type === 'first_submit' && e.id === item.id))
      throw new Error('Missing device submission before playout')
    return events[started]
  })
  item.playAt = play.observedAt
  await delay(850, undefined, { signal })
  if (action) {
    item.terminal = (await journal(item)).find(done)
    if (item.terminal) throw new Error('Playback ended before ' + action)
  }
  if (action === 'interrupt') {
    item.actionAt = Date.now()
    await stopDemo(item)
  }
  if (action === 'crash') {
    const kernelPid = Number(pids.kernel)
    if (!Number.isInteger(kernelPid) || kernelPid <= 0) throw new Error('Invalid kernel PID in pids.json')
    const { tts } = await request('/metrics?diagnostics=1')
    if (!tts?.ready || !Number.isSafeInteger(tts.pid) || tts.pid <= 0) throw new Error('Missing current Cosy PID')
    await checkDevice(item)
    signal.throwIfAborted()
    const workerExe = join(root, hardwareWorker)
    const command = [
      "$ErrorActionPreference = 'Stop'",
      '$kernelPid = [int]$env:COSY_KERNEL_PID',
      '$expectedExe = $env:COSY_WORKER_EXE',
      "$p = @(Get-CimInstance Win32_Process -Filter ('ParentProcessId = ' + $kernelPid) | Where-Object { $_.Name -eq 'cosy-worker.exe' })",
      "if ($p.Count -ne 1) { throw 'Expected one owned Cosy worker' }",
      '$p = $p[0]',
      "if ($p.ProcessId -ne [int]$env:COSY_WORKER_PID) { throw 'Cosy PID differs from current kernel' }",
      "if ($p.ExecutablePath -ne $expectedExe) { throw 'Unexpected executable' }",
      '$record = $p | Select-Object ProcessId,ParentProcessId,ExecutablePath,CreationDate',
      "$current = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $p.ProcessId)",
      "if ($current.CreationDate -ne $p.CreationDate -or $current.ParentProcessId -ne $kernelPid) { throw 'Worker identity changed' }",
      '$record | Add-Member -NotePropertyName KillAt -NotePropertyValue ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())',
      'Stop-Process -Id $p.ProcessId -Force',
      '$record | ConvertTo-Json -Compress',
    ].join('; ')
    item.actionAt = Date.now()
    const { TEMP, TMP } = process.env
    const SystemRoot = process.env.SystemRoot?.trim() || process.env.WINDIR?.trim() || 'C:\\Windows'
    const powershell = join(SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
    item.killed = JSON.parse(
      execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
        encoding: 'utf8',
        windowsHide: true, timeout: 15000,
        env: {
          SystemRoot, WINDIR: SystemRoot, ...(TEMP && { TEMP }), ...(TMP && { TMP }),
          COSY_KERNEL_PID: String(kernelPid), COSY_WORKER_PID: String(tts.pid), COSY_WORKER_EXE: workerExe,
        },
      })
    )
    item.killCompletedAt = Date.now()
    console.log('killed exact worker', item.killed.ProcessId)
  }
  item.terminal = await wait('speak_done ' + name, async () => (await journal(item)).find(done))
  if (action && item.terminal.observedAt < item.actionAt) throw new Error('Playback ended before ' + action)
  console.log('terminal', name, item.terminal.ok, item.terminal.cancelled)
  if (item.terminal.cancelled !== (action === 'interrupt') || item.terminal.ok !== (action === undefined))
    throw new Error('Unexpected terminal: ' + name)
  if (action === 'crash') {
    if (item.terminal.observedAt < item.killed.KillAt) throw new Error('Playback ended before the worker was killed')
    const ready = await wait('replacement Cosy ready', async () => (await journal()).find(e =>
      (e.source === 'tts' || e.source === 'vox') && e.type === 'ready' && e.observedAt > item.killed.KillAt))
    item.recoveredAt = ready.observedAt
  }
  await delay(2500)
  await writeFile(join(output, 'cases.json'), JSON.stringify(cases, null, 2))
}
const savedVoice = hardwareVoice(candidate, JSON.parse(await readFile(join(root, 'runtime/settings.json'), 'utf8')))
async function checkVoice() {
  if (JSON.parse(await readFile(join(state, 'settings.json'), 'utf8')).voice !== savedVoice)
    throw new Error('Candidate voice mismatch')
  signal.throwIfAborted()
}
const baseline = await hardwareHashes(root, protectedFiles)
const before = JSON.parse(await readFile(join(dir, 'protected-before.json'), 'utf8'))
if (protectedFiles.some(name => before[name] !== baseline[name])) throw new Error('Hardware inputs changed since startup')
await mkdir(output)
const probeId = JSON.stringify(randomUUID())
const failures = []
let rows = []
const interrupt = name => cancelled.abort(new Error('Exercise interrupted: ' + name))
process.on('SIGINT', interrupt)
process.on('SIGTERM', interrupt)
try {
  await writeFile(join(output, 'protected-before.json'), JSON.stringify(baseline, null, 2), { flag: 'wx' })
  const sessionToken = await exchangeVerifiedSession({
    fetchFn: fetch, origin, tokenFiles: [join(state, 'desktop-token')],
    readToken: path => readFile(path, 'utf8'), isKernelExited: () => signal.aborted,
  })
  authorization = 'Bearer ' + sessionToken
  page = await openPage(await wait('isolated OBS browser', findStage))
  const status = await wait('TTS and device ready', async () => {
    const current = await demo({ type: 'status' })
    return current.ok && current
  })
  if (!status.directory || dirname(status.directory) !== auditRoot || !/^stage-demo-\d+(?:-[a-f0-9]+)?$/u.test(basename(status.directory)))
    throw new Error('Unexpected audit directory')
  audit = join(status.directory, 'events.jsonl')
  const { device: actualDevice } = await checkDevice()
  await wait('Live2D renderer', () => evaluate('!!window.PIXI?.Renderer'))
  console.log(await evaluate('(' + installProbe.toString() + ')(' + probeId + ')'))
  await wait('Live2D frame', () => evaluate('window.__cosyRegression?.rows.length > 0'))
  console.log('actual device', actualDevice.name)
  await checkVoice()
  let actualVoice
  socket = new WebSocket('ws://127.0.0.1:8789/ws?role=operator', { headers: { Origin: origin, Authorization: authorization } })
  socket.on('error', error => cancelled.abort(error))
  socket.on('close', () => cancelled.abort(new Error('Settings connection closed')))
  socket.on('message', data => {
    try {
      const frame = JSON.parse(data.toString())
      if (frame.type !== 'settings') return
      if (frame.settings.voice !== savedVoice) throw new Error('Voice mismatch: ' + frame.settings.voice)
      actualVoice = frame.settings.voice
    } catch (error) { cancelled.abort(error) }
  })
  await wait('settings handshake', () => actualVoice, 5000)
  await writeFile(join(output, 'active-settings.json'), JSON.stringify({ actualVoice, savedVoice, actualDevice: actualDevice.name, audit: status.directory }))
  console.log('actual voice', actualVoice)
  await delay(1000)
  await run('normal', normal)
  await run('interrupt', long, 'interrupt')
  await run('after-interrupt', '刚才的打断已经结束，现在这句话应该正常接上，旧内容不会补播。')
  await run('worker-crash', long, 'crash')
  await delay(1000)
  await run('after-recovery', '故障恢复以后，我又回来了。现在继续使用原来的声音，把这段新的回复完整说完。')
  if (process.argv.includes('--emotions')) {
    for (const emotion of ['neutral', 'happy', 'surprised', 'pout', 'sad', 'angry']) {
      await run('emotion-' + emotion, '现在继续和大家聊天，这句话用来确认语音和表情能够正常接上。', undefined, emotion)
    }
  }
  await checkVoice()
} catch (error) {
  failures.push(error)
  const last = cases.at(-1)
  if (last && !last.terminal && !last.interrupt) {
    try { await stopDemo(last) } catch (stopError) { failures.push(stopError) }
  }
} finally {
  try {
    if (page) rows = await evaluate('window.__cosyRegression?.finish(' + probeId + ')') ?? []
  } catch (error) { failures.push(error) }
  try { page?.close() } catch (error) { failures.push(error) }
  try { socket?.close() } catch (error) { failures.push(error) }
  await recordHardwareAfter(root, output, baseline, failures)
  for (const [name, data] of [['obs-renderer.json', rows], ['cases.json', cases]]) {
    try { await writeFile(join(output, name), JSON.stringify(data, null, 2)) }
    catch (error) { failures.push(error) }
  }
  process.off('SIGINT', interrupt)
  process.off('SIGTERM', interrupt)
}
if (failures.length) throw new AggregateError(failures, 'Hardware exercise failed')
if (!rows.length) throw new Error('Missing OBS renderer samples')
console.log('protected hashes equal', true, 'renderer samples', rows.length)
