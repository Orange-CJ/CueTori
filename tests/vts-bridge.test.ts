import assert from 'node:assert/strict'
import childProcess, { execFileSync, spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import { cp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { WebSocketServer } from 'ws'
import { vtsReleaseUnconfirmed } from '../contracts/shutdown.mjs'
import { vtsPreflightMs } from '../contracts/vts.mjs'
import { vtsProfiles } from '../desktop/vtsProfiles.mjs'
import { changeVtsModel, prepareVtsSetup, vtsSetupState } from '../desktop/vtsSetup.mjs'
import { Metrics } from '../server/Metrics'
import { StandaloneWSServer } from '../server/StandaloneWSServer'
import { VtsRenderer } from '../server/VtsRenderer'
import { Vts } from '../tools/vts-bridge/api'
import { Driver } from '../tools/vts-bridge/driver'
import { inspectVts } from '../tools/vts-bridge/inspect'
import { checkVtsProfile, DEFAULT_MAPPING, parseMapping, readProfile } from '../tools/vts-bridge/profile.mjs'
import { baseSettings, waitForWorker } from './fixtures'
import { fixtureDir } from './fixtures/workspace'
import { deferred } from './fixtures/turn'

const mood = { valence: 0.5, arousal: 0.4 }
const control = { type: 'control', id: 'turn', ...mood, mood_baseline: mood, emotion_tag: 'happy',
  gaze_target: 'camera', half_life_ms: 1000 } as const

test('VTS mouth expiry follows playout, while cutoff cancels even buffered frames', t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const driver = new Driver(200)
  let seq = 0
  const send = (type: string, data = {}) => driver.receive({ type, seq: ++seq, t_server: now, id: 'turn', ...data })
  send('control', control)
  send('playback_start', { ts: 65 })
  send('envelope', { ts: 65, frames: [0.3], hopMs: 20 })
  now = 85
  send('speech_end', { ts: 85 })
  send('speak_done', { ok: true })
  now = 260
  assert.equal(driver.sample().params.MouthOpen, 0)
  now = 280
  assert.ok(driver.sample().params.MouthOpen > 0.5)
  now = 285
  assert.equal(driver.sample().params.MouthOpen, 0)
  send('control', control)
  send('playback_start', { ts: now })
  send('envelope', { ts: now, frames: [0.4], hopMs: 20 })
  send('BARGE_IN')
  now += 220
  assert.equal(driver.sample().emotion, 'neutral')
  assert.equal(driver.sample().params.MouthOpen, 0)
  assert.throws(() => send('tick', { seq: 100 }), /sequence/)
})

test('reconnect captions cannot select an expression before the reported playout', t => {
  const stage = new StandaloneWSServer({ settings: baseSettings, metrics: new Metrics(), token: 'test',
    voices: [], modelUrl: '', onCommand: async () => {} })
  stage.publish({ ...control, text_chunk: 'First sentence. ' })
  stage.publish({ ...control, text_chunk: 'Second sentence.' })
  const [snapshot] = stage.stagePlaybackSnapshot()
  assert.ok(snapshot?.type === 'control')
  assert.equal(snapshot.text_chunk, 'First sentence. Second sentence.')
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const driver = new Driver(15)
  driver.receive({ ...snapshot, seq: 1, t_server: 0 })
  driver.receive({ type: 'playback_start', id: control.id, seq: 2, t_server: 0, ts: 25, index: 1, emotion: 'pout' })
  now = 39
  assert.equal(driver.sample().emotion, 'neutral')
  now = 40
  assert.equal(driver.sample().emotion, 'pout')
  driver.receive({ ...control, seq: 3, t_server: 40, text_chunk: 'Late caption' })
  assert.equal(driver.sample().emotion, 'pout')
})

async function fixture(t: TestContext) {
  const dir = await fixtureDir(t, 'vtuber-bridge-')
  const api = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(api, 'listening')
  t.after(() => {
    for (const client of api.clients) client.terminate()
    api.close()
  })
  const address = api.address()
  assert.ok(address && typeof address !== 'string')
  const profile = { model: 'test-model', port: address.port, expressions: { happy: 'test.exp3.json' } }
  await writeFile(join(dir, 'vts.json'), JSON.stringify(profile))
  await writeFile(join(dir, 'vts-token'), 'offline-fixture')
  return { dir, api, profile }
}

test('staged bridge imports its entire motion stack and exits on early IPC loss', async t => {
  const { dir, api } = await fixture(t)
  const stage = await fixtureDir(t, 'vtuber-bridge-stage-')
  execFileSync(process.execPath, ['tools/stage-sources.mjs', stage], { windowsHide: true, timeout: 10_000 })
  const ws = dirname(createRequire(import.meta.url).resolve('ws/package.json'))
  await cp(ws, join(stage, 'node_modules/ws'), { recursive: true })
  const connected = t.mock.fn()
  api.on('connection', connected)
  const child = spawn(process.execPath, [
    '--import', 'tsx', join(stage, 'tools/vts-bridge/main.ts'), '--managed', '--runtime-dir', dir, '--stage-port', '1',
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exit = once(child, 'exit')
  try {
    child.disconnect()
    assert.deepEqual(await waitForWorker(exit, 5000), [0, null])
    assert.equal(connected.mock.callCount(), 0)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
})

test('shutdown interrupts a pending VTS handshake', async t => {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const controller = new AbortController()
  const accepted = once(server, 'connection', { signal: t.signal })
  const connecting = Vts.connect(address.port, controller.signal)
  const [socket] = await accepted
  t.after(() => { socket.destroy() })
  controller.abort()
  await assert.rejects(waitForWorker(connecting, 1000), { name: 'AbortError' })
})

test('bridge shutdown keeps the previous exit until a replacement confirms ready', async t => {
  const { dir } = await fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const children: EventEmitter[] = []
  const mock = t.mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 1, connected: true, exitCode: null, signalCode: null,
      send() { child.emit('exit', 0, null) },
    })
    children.push(child)
    return child
  })
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  for (const [code, signal] of [[1, null], [null, 'SIGTERM'], [vtsReleaseUnconfirmed, null], [0, null]] as const) {
    for (const phase of ['backoff', 'connecting', 'ready']) {
      const renderer = await VtsRenderer.load(dir, 1)
      renderer.start()
      const first = children.at(-1)!
      first.emit('message', { state: 'ready' })
      first.emit('exit', code, signal)
      const count = children.length
      if (phase !== 'backoff') {
        t.mock.timers.tick(10_000)
        assert.equal(children.length, count + 1)
        children.at(-1)!.emit('message', { state: phase })
        first.emit('message', { state: 'ready' })
      }
      first.emit('close', code, signal)
      const closing = renderer.close()
      assert.equal(renderer.close(), closing)
      if (phase === 'ready') assert.equal(await closing, undefined)
      else if (code === 0 || code === vtsReleaseUnconfirmed) assert.equal(await closing, 'unconfirmed')
      else await assert.rejects(closing, /did not stop cleanly/)
      t.mock.timers.tick(10_000)
      assert.equal(children.length, phase === 'backoff' ? count : count + 1)
    }
  }
})

test('model change loses the bridge before or after dispatch of prepare', async t => {
  const { dir } = await fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const send = t.mock.fn()
  const mock = t.mock.method(childProcess, 'spawn', () =>
    Object.assign(new EventEmitter(), { connected: true, send }))
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  for (const phase of ['waiting', 'timed out', 'sent']) {
    const renderer = await VtsRenderer.load(dir, 1)
    renderer.start()
    send.mock.resetCalls()
    const child = mock.mock.calls.at(-1)!.result!
    child.emit('message', { state: 'ready' })
    const gate = deferred()
    const release = t.mock.fn(() => {})
    const result = renderer.changeModel('prepare', async () => { await gate.promise; return release })
    if (phase === 'timed out') {
      t.mock.timers.tick(4000)
      assert.equal(await result, 'audio')
    }
    if (phase === 'sent') {
      gate.resolve()
      await new Promise(done => setImmediate(done))
    }
    child.emit('exit', 1, null)
    gate.resolve()
    assert.equal(await result, phase === 'timed out' ? 'audio' : 'lost')
    await new Promise(done => setImmediate(done))
    assert.equal(send.mock.callCount(), phase === 'sent' ? 1 : 0)
    assert.equal(release.mock.callCount(), phase === 'sent' ? 0 : 1)
    assert.equal(renderer.status.state, phase === 'sent' ? 'unconfirmed' : 'error')
    await renderer.close()
  }
})

test('model change rechecks readiness after cutoff even with IPC connected', async t => {
  const { dir } = await fixture(t)
  for (const state of ['offline', 'connecting']) {
    const renderer = await VtsRenderer.load(dir, 1)
    const send = t.mock.fn((_action: string, done: (error: Error) => void) => done(Error('unexpected dispatch')))
    Object.assign(renderer, { child: { connected: true, send }, workerStatus: { state: 'ready' } })
    const gate = deferred()
    const release = t.mock.fn(() => {})
    const result = renderer.changeModel('prepare', async () => { await gate.promise; return release })
    Object.assign(renderer, { workerStatus: { state } })
    gate.resolve()
    assert.equal(await result, 'busy')
    assert.equal(send.mock.callCount(), 0)
    assert.equal(release.mock.callCount(), 1)
    assert.equal(renderer.status.state, state)
    await renderer.close()
  }
})

test('model change timeout keeps admission closed until cutoff settles and never parks late', async t => {
  const { dir } = await fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const outcome of ['success', 'failure', 'shutdown']) {
    const renderer = await VtsRenderer.load(dir, 1)
    const send = t.mock.fn()
    Object.assign(renderer, { child: { connected: true, send }, workerStatus: { state: 'ready' } })
    const gate = deferred()
    const release = t.mock.fn(() => {})
    const hold = t.mock.fn(async () => {
      await gate.promise
      if (outcome !== 'success') throw Error('late device change')
      return release
    })
    const result = renderer.changeModel('prepare', hold)
    t.mock.timers.tick(4000)
    assert.equal(await result, 'audio')
    assert.equal(release.mock.callCount(), 0)
    assert.equal(await renderer.changeModel('prepare', hold), 'busy')
    assert.equal(hold.mock.callCount(), 1)
    if (outcome === 'shutdown') await renderer.close()
    gate.resolve()
    await new Promise(done => setImmediate(done))
    assert.equal(send.mock.callCount(), 0)
    assert.equal(release.mock.callCount(), outcome === 'success' ? 1 : 0)
    if (outcome !== 'shutdown') assert.equal(renderer.status.state, 'ready')
    await renderer.close()
  }
})

test('bridge stop cannot report success after a forced or abnormal exit', async t => {
  const { dir } = await fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const forced of [false, true]) {
    const renderer = await VtsRenderer.load(dir, 1)
    const child = Object.assign(new EventEmitter(), {
      pid: 1, exitCode: null, signalCode: null, connected: true,
      send() { if (!forced) child.emit('exit', 1, null) },
      kill() { child.emit('exit', 0, null) },
    })
    Object.assign(renderer, { child })
    const stopped = assert.rejects(renderer.close(), /did not stop cleanly/)
    if (forced) t.mock.timers.tick(6000)
    await stopped
  }
})

test('VTS profile bounds, mapping validation, and preflight codes fail before launch', async t => {
  const { dir, profile } = await fixture(t)
  const original = await readProfile(dir)
  assert.equal(original.bufferMs, 15)
  assert.deepEqual(original.mapping, DEFAULT_MAPPING)
  await checkVtsProfile(dir, profile.port === 8787 ? 8788 : 8787)
  await assert.rejects(checkVtsProfile(dir, profile.port), { code: 'VTS_PORT_CONFLICT' })
  await assert.rejects(VtsRenderer.load(dir, profile.port), /ports must differ/)
  for (const value of ['', '   \r\n', 'a'.repeat(65), 'not a token']) {
    await writeFile(join(dir, 'vts-token'), value)
    await assert.rejects(checkVtsProfile(dir, 1), { code: 'VTS_TOKEN_INVALID' })
  }
  await rm(join(dir, 'vts-token'))
  await assert.rejects(checkVtsProfile(dir, profile.port === 8787 ? 8788 : 8787), { code: 'VTS_TOKEN_MISSING' })

  const custom = parseMapping({ mouthOpenScale: 0.4, voicedCornerLift: true, fadeInSec: 0.35 })
  assert.equal(custom.mouthOpenScale, 0.4)
  assert.equal(custom.voicedCornerLift, true)
  assert.equal(custom.fadeInSec, 0.35)
  const warn = t.mock.method(console, 'warn', () => {})
  assert.deepEqual(parseMapping({ fadeOutSec: 0.35 }), DEFAULT_MAPPING)
  assert.match(warn.mock.calls[0].arguments[0], /fadeOutSec/)
  assert.equal(custom.browCenter, DEFAULT_MAPPING.browCenter)

  for (const invalid of [
    { bufferMs: 201 },
    { expressions: { happy: '../test.exp3.json' } },
    { expressions: { neutral: 'test.exp3.json' } },
    { mapping: { unknownKey: 1 } },
    { mapping: { mouthOpenScale: 0 } },
    { mapping: { voicedCornerLift: 'yes' } },
  ]) {
    await writeFile(join(dir, 'vts.json'), JSON.stringify({ ...profile, ...invalid }))
    await assert.rejects(readProfile(dir), /bufferMs|expression binding|mapping/)
  }
})

test('desktop VTS preflight validates a live model without pairing, driving or taking expressions', async t => {
  const { dir, api } = await fixture(t)
  const requests: string[] = []
  let fault = ''
  const replies = {
    Authentication: { authenticated: true },
    EventSubscription: {},
    CurrentModel: { modelLoaded: true, modelID: 'test-model' },
    InputParameterList: { modelID: 'test-model', modelLoaded: true, defaultParameters: [{ name: 'MouthOpen' }], customParameters: [] },
    ExpressionState: { modelID: 'test-model', modelLoaded: true, expressions: [{ file: 'test.exp3.json', active: false }] },
  }
  const order = Object.keys(replies)
  api.on('connection', ws => ws.on('message', raw => {
    const req = JSON.parse(raw.toString())
    const type = req.messageType.slice(0, -'Request'.length) as keyof typeof replies
    requests.push(type)
    const changed = () => ws.send(JSON.stringify({ ...req, messageType: 'ModelLoadedEvent', data: {} }))
    if (type === 'CurrentModel') {
      if (fault === 'reload') return changed()
      if (fault === 'offline' || (fault === 'gone' && requests.length > order.length)) return ws.close(1000)
      if (fault === 'timeout') return
    }
    const data = type === 'InputParameterList' && fault === 'mismatch'
      ? { ...replies[type], modelID: 'other' } : replies[type]
    ws.send(JSON.stringify({ ...req, messageType: type + 'Response', data }), () => {
      if (type !== 'ExpressionState') return
      if (fault === 'late') changed()
      if (fault === 'reset' || fault === 'gone') ws.terminate()
    })
  }))
  const check = async (status: string, scenario = '') => {
    fault = scenario
    requests.length = 0
    const closed = once(api, 'connection').then(([socket]) => once(socket, 'close'))
    const child = spawn(process.execPath, ['--import', 'tsx', 'tools/vts-bridge/main.ts',
      '--check', '--runtime-dir', dir, '--stage-port', '1'], { windowsHide: true, timeout: vtsPreflightMs })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    const [code] = await once(child, 'close')
    assert.equal(output.trim(), status)
    assert.equal(code, status === 'ready' ? 0 : 1)
    const retried = fault === 'reset' || fault === 'gone'
    assert.equal((await waitForWorker(closed, 1000))[0], retried ? 1006 : 1000)
    const allowed = retried ? [...order, ...order] : order
    assert.deepEqual(requests, status === 'ready' ? allowed : allowed.slice(0, requests.length))
    if (retried) assert.ok(requests.length > order.length)
  }
  await check('ready')
  for (const scenario of ['reload', 'late', 'mismatch']) await check('model_changed', scenario)
  await check('ready', 'reset')
  await check('offline', 'offline')
  await check('offline', 'gone')
  await check('timeout', 'timeout')
  replies.ExpressionState.expressions[0].active = true
  await check('mapping')
  replies.CurrentModel.modelID = 'other'
  await check('model')
  replies.Authentication.authenticated = false
  await check('auth')
})

async function setupPeer(t: TestContext, drive = false) {
  const { dir, api, profile } = await fixture(t)
  const file = join(dir, 'vts.json'), token = join(dir, 'vts-token')
  const options = {
    dir, stagePort: 1, port: profile.port, nodeBin: process.execPath, env: process.env,
    signal: new AbortController().signal, mode: 'new', approveReuse: async () => true,
  }
  const calls: string[] = []
  const model = { modelLoaded: true, modelID: 'model-one', modelName: 'Demo' }
  api.on('connection', ws => ws.on('message', raw => {
    const request = JSON.parse(raw.toString())
    const type = request.messageType.slice(0, -'Request'.length)
    calls.push(type)
    const replies = {
      ...(drive && { InjectParameterData: {}, Statistics: { framerate: 60 } }),
      AuthenticationToken: { authenticationToken: 'test-only-credential' },
      Authentication: { authenticated: true },
      EventSubscription: {},
      CurrentModel: model,
      InputParameterList: { ...model, defaultParameters: [{ name: 'MouthOpen', min: 0, max: 1, defaultValue: 0 }], customParameters: [] },
      ExpressionState: { ...model, expressions: [{ file: 'local.exp3.json', active: false }] },
    }
    assert.ok(Object.hasOwn(replies, type), 'setup must not drive the model')
    ws.send(JSON.stringify({ ...request, messageType: type + 'Response', data: replies[type as keyof typeof replies] }))
  }))
  const verify = async (scratch: string, preview = true) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'tools/vts-bridge/main.ts',
      '--check', ...(preview ? ['--check-id'] : []), '--runtime-dir', scratch, '--stage-port', '1'], { windowsHide: true, timeout: vtsPreflightMs })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    const [code] = await once(child, 'close')
    assert.equal(code, output.trim() === 'ready' ? 0 : 1)
    return output.trim()
  }
  return { dir, file, token, profile, options, calls, model, verify, api }
}

test('managed bridge with a legacy model name rejects a different ID on reconnect', { timeout: 16_000 }, async t => {
  const { file, profile, model, dir, api, calls } = await setupPeer(t, true)
  await writeFile(file, JSON.stringify({ ...profile, model: model.modelName, expressions: {} }))
  const stage = new StandaloneWSServer({
    settings: baseSettings, metrics: new Metrics(), voices: [], token: 'test', modelUrl: '',
    getVtsStatus: () => ({ state: 'connecting' }), onCommand: async () => {},
  })
  await stage.listen(0)
  t.after(() => stage.close())
  const renderer = await VtsRenderer.load(dir, stage.boundPort)
  const started = new Promise<void>(resolve => api.once('connection', ws => ws.on('message', raw => {
    if (JSON.parse(raw.toString()).messageType === 'InjectParameterDataRequest') resolve()
  })))
  renderer.start()
  try {
    await waitForWorker(started, 6000)
    const retried = new Promise<void>(resolve => api.once('connection', ws => ws.once('close', () => resolve())))
    model.modelID = 'different'
    for (const ws of api.clients) ws.terminate()
    const count = calls.length
    await waitForWorker(retried, 8000)
    assert.ok(calls.slice(count).includes('CurrentModel'))
    assert.ok(!calls.slice(count).includes('InjectParameterData'))
  } finally { await renderer.close() }
})

test('a failed stage reconnect cannot confirm a previous mouth release', { timeout: 16_000 }, async t => {
  const { file, profile, model, dir, api, calls } = await setupPeer(t, true)
  await writeFile(file, JSON.stringify({ ...profile, model: model.modelID, expressions: {} }))
  const stage = new StandaloneWSServer({
    settings: baseSettings, metrics: new Metrics(), voices: [], token: 'test', modelUrl: '',
    getVtsStatus: () => ({ state: 'connecting' }), onCommand: async () => {},
  })
  await stage.listen(0)
  t.after(() => stage.close())
  const renderer = await VtsRenderer.load(dir, stage.boundPort)
  renderer.start()
  try {
    const deadline = AbortSignal.timeout(6000)
    while (renderer.status.state !== 'ready') {
      deadline.throwIfAborted()
      await new Promise(done => setTimeout(done, 20))
    }
    const retried = new Promise<void>(resolve => api.once('connection', ws => ws.once('close', () => resolve())))
    for (const ws of api.clients) ws.terminate()
    await stage.close()
    const count = calls.length
    await waitForWorker(retried, 8000)
    assert.ok(calls.slice(count).includes('InputParameterList'))
    assert.ok(!calls.slice(count).includes('InjectParameterData'))
    assert.equal(await renderer.close(), 'unconfirmed')
  } finally { await renderer.close() }
})

test('desktop model change ignores stale replies and detaches on abort or kernel loss', async () => {
  let id = 0
  const kernel = Object.assign(new EventEmitter(), { connected: true,
    send: (message: { id: number }) => { id = message.id },
  })
  const controller = new AbortController()
  const request = changeVtsModel(kernel, 'prepare', controller.signal)
  kernel.emit('message', { type: 'vts.changed', id: id - 1, result: 'prepared' })
  kernel.emit('message', { type: 'vts.changed', id, result: 'unconfirmed' })
  assert.equal((await request).ok, false)
  assert.deepEqual(kernel.eventNames(), [])
  const resume = changeVtsModel(kernel, 'resume', controller.signal)
  kernel.emit('message', { type: 'vts.changed', id, result: 'ready' })
  assert.deepEqual(await resume, { ok: true })
  for (const result of ['ready', 'unconfirmed', 'busy', 'prepared']) {
    const check = changeVtsModel(kernel, 'check', controller.signal)
    kernel.emit('message', { type: 'vts.changed', id, result })
    assert.equal((await check).ok, result === 'prepared')
  }
  const interrupted = changeVtsModel(kernel, 'prepare', controller.signal)
  kernel.emit('disconnect')
  assert.equal((await interrupted).ok, false)
  const cancelled = changeVtsModel(kernel, 'prepare', controller.signal)
  controller.abort()
  assert.equal((await cancelled).ok, false)
  assert.deepEqual(kernel.eventNames(), [])
})

test('preparing a model change releases owned inputs, parks, and only resumes on the pinned model', { timeout: 16_000 }, async t => {
  const { dir, api, profile } = await fixture(t)
  await writeFile(join(dir, 'vts.json'), JSON.stringify({ ...profile, model: 'Shared name' }))
  const stage = new StandaloneWSServer({
    settings: baseSettings, metrics: new Metrics(), voices: [], token: 'test', modelUrl: '',
    getVtsStatus: () => ({ state: 'connecting' }), onCommand: async () => {},
  })
  await stage.listen(0)
  t.after(() => stage.close())
  stage.publish(control)
  stage.publish({ type: 'playback_start', id: control.id, latencyMs: 0, ts: Date.now() })
  const model = { modelLoaded: true, modelName: 'Shared name', modelID: 'first' }
  const inputs = { MouthOpen: 0, JawOpen: 0, MouthSmile: 0.5, CheekPuff: 0 }
  const owned = { file: 'test.exp3.json', active: false }
  let stale = false, disconnect = false, writes = 0
  api.on('connection', ws => ws.on('message', async raw => {
    const req = JSON.parse(raw.toString())
    const type = req.messageType.slice(0, -'Request'.length)
    let data: object = {}
    if (type === 'Authentication') data = { authenticated: true }
    if (type === 'CurrentModel') data = model
    if (type === 'InputParameterList') data = { ...model, customParameters: [],
      defaultParameters: Object.entries(inputs).map(([name, value]) => ({
        name, value: stale && name === 'MouthOpen' ? 0.7 : value,
      })) }
    if (type === 'ExpressionState') data = { ...model, expressions: [owned, { file: 'manual', active: true }] }
    if (type === 'ExpressionActivation') {
      assert.equal(req.data.expressionFile, owned.file)
      owned.active = req.data.active
    }
    if (type === 'Statistics') data = { framerate: 60 }
    if (type === 'InjectParameterData') {
      writes++
      for (const { id, value } of req.data.parameterValues) inputs[id as keyof typeof inputs] = value
      if (disconnect && req.data.faceFound) {
        await stage.close()
        await new Promise(done => setTimeout(done, 80))
      }
    }
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ ...req, messageType: type + 'Response', data }))
  }))
  const renderer = await VtsRenderer.load(dir, stage.boundPort)
  const release = t.mock.fn(() => {})
  const hold = t.mock.fn(async () => release)
  renderer.start()
  try {
    const deadline = AbortSignal.timeout(5500)
    while (renderer.status.state !== 'ready' || !owned.active) {
      deadline.throwIfAborted()
      await new Promise(done => setTimeout(done, 20))
    }
    assert.equal(await renderer.changeModel('check', hold), 'busy')
    const pending = renderer.changeModel('prepare', hold)
    assert.equal(await renderer.changeModel('prepare', hold), 'busy')
    assert.equal(await pending, 'prepared')
    assert.equal(await renderer.changeModel('check', hold), 'prepared')
    // The bridge sends its IPC reply independently of the peer's WebSocket close event.
    for (const client of api.clients) await once(client, 'close', { signal: deadline })
    assert.equal(api.clients.size, 0)
    assert.deepEqual(inputs, { MouthOpen: 0, JawOpen: 0, MouthSmile: 0.5, CheekPuff: 0 })
    assert.equal(owned.active, false)
    const previous = writes
    stage.publish({ type: 'BARGE_IN', id: control.id, reason: 'operator' })
    model.modelID = 'same-name-different-id'
    assert.notEqual(await renderer.changeModel('resume', hold), 'ready')
    assert.equal(writes, previous)
    assert.equal(release.mock.callCount(), 0)
    model.modelID = 'first'
    assert.equal(await renderer.changeModel('resume', async () => assert.fail('resume requested another hold')), 'ready')
    assert.equal(release.mock.callCount(), 1)
    stale = true
    assert.equal(await renderer.changeModel('prepare', hold), 'unconfirmed')
    assert.equal(await renderer.changeModel('check', hold), 'busy')
    stale = false
    disconnect = true
    assert.equal(await renderer.changeModel('resume', hold), 'unconfirmed')
    assert.equal(release.mock.callCount(), 1)
    assert.equal(hold.mock.callCount(), 2)
    assert.equal(await renderer.close(), 'unconfirmed')
  } finally { await renderer.close() }
})

test('VTS first setup previews without writing live files, checks the same ID and never overwrites settings', async t => {
  const { dir, file, token, profile, options, calls, model, verify } = await setupPeer(t)
  assert.equal((await vtsSetupState(dir)).mode, 'configured')
  assert.equal((await prepareVtsSetup(options)).ok, false)
  await rm(file)
  assert.equal((await vtsSetupState(dir)).mode, 'inspect')
  assert.equal((await prepareVtsSetup({ ...options, mode: 'inspect', approveReuse: async () => false })).ok, false)
  await rm(token)
  assert.equal((await vtsSetupState(dir)).mode, 'new')
  assert.equal((await prepareVtsSetup({ ...options, mode: 'pair' })).ok, false)
  for (const port of [0, 1, 65536, 1.1, NaN])
    assert.equal((await prepareVtsSetup({ ...options, port })).ok, false)
  assert.deepEqual(calls, [])

  const draft = await prepareVtsSetup(options)
  assert.ok(draft.ok && draft.preview && draft.preflight && draft.save)
  assert.deepEqual(draft.preview, { name: 'Demo', port: profile.port, expressions: 1 })
  assert.doesNotMatch(JSON.stringify(draft), /test-only-credential|model-one|local\.exp3/)
  assert.deepEqual(await readdir(dir), [])
  // The new model's display name even matches the previous ID. An ordinary name fallback is unsafe.
  model.modelName = model.modelID
  model.modelID = 'model-two'
  assert.equal(await draft.preflight(verify), 'model')
  assert.deepEqual(await readdir(dir), [])
  model.modelID = 'model-one'
  assert.equal(await draft.preflight(verify), 'ready')
  const open = fs.openSync
  const broken = t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    if (args[0] === file) throw Error('simulated initial profile creation failure')
    return open(...args)
  })
  syncBuiltinESMExports()
  try { assert.ok(draft.save()) } finally { broken.mock.restore(); syncBuiltinESMExports() }
  assert.deepEqual(await readdir(dir), [])
  assert.equal(draft.save(), null)
  assert.equal(await readFile(token, 'utf8'), 'test-only-credential')
  assert.equal((await readProfile(dir)).model, 'model-one')
  assert.equal(calls.filter(x => x === 'AuthenticationToken').length, 1)
  assert.deepEqual((await readdir(dir)).sort(), ['vts-profiles.json', 'vts-token', 'vts.json'])
  model.modelID = 'model-two'
  assert.equal(await verify(dir, false), 'model')
  model.modelID = 'model-one'

  await rm(file)
  assert.equal((await vtsSetupState(dir)).mode, 'recover')
  await rm(join(dir, 'vts-profiles.json'))
  const resume = await prepareVtsSetup({ ...options, mode: 'inspect' })
  assert.ok(resume.ok && resume.preflight && resume.save)
  assert.equal(calls.filter(x => x === 'AuthenticationToken').length, 1)
  assert.equal(await resume.preflight(verify), 'ready')
  const edited = JSON.stringify({ ...profile, model: 'Named avatar', expressions: {}, mapping: { mouthOpenScale: 0.8 } })
  await writeFile(file, edited)
  assert.ok(resume.save())
  assert.equal(await readFile(file, 'utf8'), edited)
  await rm(file)
  assert.equal(resume.save(), null)
  model.modelID = 'model-two'
  assert.equal(await verify(dir, false), 'model')
  model.modelID = 'model-one'
  model.modelName = 'Named avatar'
  await writeFile(file, edited)
  await rm(token)
  assert.deepEqual(await vtsSetupState(dir), { ok: true, mode: 'pair', port: profile.port })
  const paired = await prepareVtsSetup({ ...options, mode: 'pair' })
  assert.ok(paired.ok && paired.preflight && paired.save)
  model.modelName = 'Renamed'
  assert.equal(await paired.preflight(verify), 'model')
  model.modelName = 'Named avatar'
  assert.equal(await paired.preflight(verify), 'ready')
  assert.equal(paired.save(), null)
  assert.equal(await readFile(file, 'utf8'), edited)
})

function profileList(dir: string) {
  const result = vtsProfiles(dir)
  assert.ok('profiles' in result)
  return result
}

test('an unbound profile key cannot automatically claim a different avatar by ID', async t => {
  const { dir, file, token, options, model } = await setupPeer(t)
  const original = JSON.stringify({ port: options.port, model: model.modelName, bufferMs: 62, expressions: {} })
  await writeFile(file, original)
  assert.ok(vtsProfiles(dir, { revision: profileList(dir).revision, index: 0, action: 'backup' }).ok)
  const index = join(dir, 'vts-profiles.json')
  const before = await readFile(index, 'utf8')
  model.modelID = model.modelName
  model.modelName = 'Other'
  const preview = (index: number | null) => prepareVtsSetup({ ...options, mode: 'profiles',
    choice: { revision: profileList(dir).revision, index, restore: false } })
  assert.equal((await preview(null)).ok, false)
  const explicit = await preview(0)
  assert.ok(explicit.preview?.archive?.unbound)
  assert.equal(explicit.preview.archive.byName, false)
  assert.equal(await readFile(file, 'utf8'), original)
  await rm(file)
  assert.equal((await preview(null)).ok, false)
  await rm(token)
  assert.equal((await prepareVtsSetup(options)).ok, false)
  assert.deepEqual(await readdir(dir), ['vts-profiles.json'])
  assert.equal(await readFile(index, 'utf8'), before)
})

test('pairing registers an exact ID without rewriting the active file and recovery previews the saved mapping', async t => {
  const { dir, file, token, options, model, verify } = await setupPeer(t)
  const original = JSON.stringify({ port: options.port, model: model.modelID, bufferMs: 51,
    expressions: { happy: 'local.exp3.json' }, mapping: { mouthOpenScale: 0.71 } })
  await writeFile(file, original)
  await rm(token)
  const pair = await prepareVtsSetup({ ...options, mode: 'pair' })
  assert.ok(pair.preview?.archive?.unbound && pair.preflight && pair.save)
  assert.equal(await pair.preflight(verify), 'ready')
  const lock = join(dir, 'vts-profiles.json.lock')
  await writeFile(lock, '')
  assert.ok(pair.save())
  await rm(lock)
  assert.deepEqual(await readdir(dir), ['vts.json'])
  assert.equal(pair.save(), null)
  assert.equal(await readFile(file, 'utf8'), original)
  const previous = { ...model }
  model.modelName = model.modelID
  model.modelID = 'another-model'
  assert.equal(await verify(dir, false), 'model')
  Object.assign(model, previous)

  await rm(file)
  await rm(token)
  const draft = await prepareVtsSetup(options)
  const saved = draft.preview?.archive
  assert.ok(saved?.recovery && draft.preflight && draft.save)
  assert.equal(saved.source, 'saved')
  assert.equal(saved.unbound, false)
  assert.equal(saved.bufferMs, 51)
  assert.equal(saved.bindings, 1)
  assert.equal(await draft.preflight(verify), 'ready')
  assert.equal(draft.save(), null)
  assert.equal(await readFile(file, 'utf8'), original)
})

test('managed VTS checks the parked bridge before preview and on both sides of profile preflight', async t => {
  const { dir, options, calls, file } = await setupPeer(t)
  const original = await readFile(file, 'utf8')
  let parked = false
  const preview = () => prepareVtsSetup({ ...options, mode: 'profiles',
    choice: { revision: profileList(dir).revision, index: null, restore: false },
    checkPrepared: async () => parked ? null : 'prepare first',
  })
  assert.equal((await preview()).ok, false)
  assert.equal(calls.length, 0)
  parked = true
  const draft = await preview()
  assert.ok(draft.ok && draft.preflight)
  parked = false
  assert.equal(await draft.preflight(() => assert.fail('must not check active expressions')), 'prepare first')
  parked = true
  assert.equal(await draft.preflight(() => { parked = false; return null }), 'prepare first')
  parked = true
  assert.equal(await draft.preflight(() => 'mapping'), 'mapping')
  assert.equal(await draft.preflight(() => null), null)
  assert.equal(await readFile(file, 'utf8'), original)
})

test('VTS profiles isolate two IDs with the same name, preflight the selection and restore its own backup', async t => {
  const { dir, file, token, profile, options, calls, model, verify } = await setupPeer(t)
  const original = JSON.stringify({ ...profile, model: model.modelName, bufferMs: 42,
    mapping: { mouthOpenScale: 1.4, voicedCornerLift: true }, expressions: { happy: 'local.exp3.json' } })
  await writeFile(file, original)
  const preview = (index: number | null = null, restore = false, port = profile.port) =>
    prepareVtsSetup({ ...options, mode: 'profiles', port, approveReuse: async () => false,
      choice: { revision: profileList(dir).revision, index, restore } })
  const initial = profileList(dir)
  assert.equal(initial.profiles.length, 1)
  assert.equal((await preview(99)).ok, false)
  assert.equal((await preview(null, false, profile.port === 65535 ? 65534 : profile.port + 1)).ok, false)
  assert.equal(calls.length, 0)
  const first = await preview()
  assert.ok(first.ok && first.preview && first.preflight && first.save)
  assert.ok(first.preview.archive?.byName)
  assert.equal(await first.preflight(verify), 'ready')
  assert.equal(first.save(), null)
  assert.equal((await readProfile(dir)).model, model.modelID)
  // A direct start must not interpret a confirmed ID as another skin's display name.
  const bound = { ...model }
  model.modelName = model.modelID
  model.modelID = 'another-model'
  assert.equal((await preview(0)).ok, false)
  assert.equal(await verify(dir, false), 'model')
  Object.assign(model, bound)
  const savedLegacy = (await readdir(dir)).find(name => name.endsWith('.bak'))
  assert.ok(savedLegacy)
  assert.equal(await readFile(join(dir, savedLegacy), 'utf8'), original)
  assert.equal(vtsProfiles(dir, { revision: initial.revision, index: 0, action: 'remove' }).ok, false)
  assert.ok(vtsProfiles(dir, { revision: profileList(dir).revision, index: 0, action: 'backup' }).ok)
  const custom = JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), bufferMs: 30 })
  await writeFile(file, custom)

  model.modelID = 'model-two'
  assert.equal((await preview(0)).ok, false)
  const next = await preview()
  assert.ok(next.ok && next.preflight && next.save)
  assert.equal(next.preview?.archive?.source, 'new')
  const index = join(dir, 'vts-profiles.json')
  const prior = await readFile(index, 'utf8')
  model.modelID = 'model-three'
  assert.equal(await next.preflight(verify), 'model')
  assert.equal(await readFile(file, 'utf8'), custom)
  assert.equal(await readFile(index, 'utf8'), prior)
  model.modelID = 'model-two'
  assert.equal(await next.preflight(verify), 'ready')
  const rename = fs.renameSync
  const broken = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === file) throw Error('simulated active file replacement failure')
    rename(from, to)
  })
  syncBuiltinESMExports()
  try { assert.ok(next.save()) } finally { broken.mock.restore(); syncBuiltinESMExports() }
  assert.equal(await readFile(file, 'utf8'), custom)
  assert.equal(await readFile(index, 'utf8'), prior)
  assert.ok(!(await readdir(dir)).some(name => /\.(lock|tmp)$/.test(name)))
  assert.equal(next.save(), null)
  assert.equal((await readProfile(dir)).bindings.size, 0)
  assert.equal((await readProfile(dir)).mapping.mouthOpenScale, 1)
  const list = profileList(dir)
  assert.equal(list.profiles.length, 2)
  assert.doesNotMatch(JSON.stringify([list, next]), /model-one|model-two|offline-fixture|local\.exp3/)
  assert.doesNotMatch(await readFile(index, 'utf8'), /offline-fixture|vts-token/)
  assert.equal(vtsProfiles(dir, { revision: list.revision, index: 1, action: 'remove' }).ok, false)
  assert.ok(vtsProfiles(dir, { revision: list.revision, index: 0, action: 'rename', name: 'First' }).ok)

  model.modelID = 'model-one'
  const saved = await preview()
  assert.equal(saved.preview?.archive?.name, 'First')
  assert.equal(saved.preview?.archive?.bufferMs, 30)
  const restore = await preview(0, true)
  assert.ok(restore.ok && restore.preflight && restore.save)
  assert.equal(await restore.preflight(verify), 'ready')
  assert.equal(restore.save(), null)
  const restored = await readProfile(dir)
  assert.equal(restored.bufferMs, 42)
  assert.equal(restored.bindings.get('happy'), 'local.exp3.json')
  assert.equal(restored.mapping.mouthOpenScale, 1.4)
  assert.equal(restored.mapping.voicedCornerLift, true)
  assert.equal(await readFile(token, 'utf8'), 'offline-fixture')
  assert.equal((await preview(0, true)).preview?.archive?.bufferMs, 30)
  assert.ok(vtsProfiles(dir, { revision: profileList(dir).revision, index: 1, action: 'remove' }).ok)
  assert.equal(profileList(dir).profiles.length, 1)
  assert.ok(!calls.includes('AuthenticationToken'))
})

test('VTS profiles can keep an unbound legacy file for a second skin with the same name', async t => {
  const { dir, file, profile, model, options, verify } = await setupPeer(t)
  const original = JSON.stringify({ ...profile, model: model.modelName, bufferMs: 61, expressions: {} })
  await writeFile(file, original)
  const separate = () => prepareVtsSetup({ ...options, mode: 'profiles',
    choice: { revision: profileList(dir).revision, index: null, restore: false, separate: true } })
  const draft = await separate()
  assert.ok(draft.preview && draft.preflight && draft.save)
  assert.equal(draft.preview.archive?.source, 'new')
  assert.equal(await readFile(file, 'utf8'), original)
  assert.equal(await draft.preflight(verify), 'ready')
  assert.equal(draft.save(), null)
  assert.equal((await separate()).ok, false)
  const list = profileList(dir)
  assert.deepEqual(list.profiles.map(p => p.bufferMs), [61, 15])
  model.modelID = 'original'
  const old = await prepareVtsSetup({ ...options, mode: 'profiles',
    choice: { revision: list.revision, index: null, restore: false } })
  assert.ok(old.preview?.archive?.byName)
  assert.equal(old.preview.archive.bufferMs, 61)
})

test('VTS profiles reject stale drafts and protect damaged settings during recovery', async t => {
  const { dir, file, token, profile, model, options, verify, calls } = await setupPeer(t)
  await writeFile(file, JSON.stringify({ ...profile, model: model.modelID, expressions: {} }))
  const choice = () => ({ revision: profileList(dir).revision, index: 0, restore: false })
  const preview = (allow = true) => prepareVtsSetup({ ...options, mode: 'profiles', choice: choice(),
    approveReuse: async (port: number) => allow && port === profile.port })
  const edit = { ...choice(), action: 'rename', name: 'Stage' }
  const stale = await preview()
  assert.ok(stale.save)
  assert.ok(vtsProfiles(dir, edit).ok)
  assert.equal(vtsProfiles(dir, edit).ok, false)
  assert.ok(stale.save())
  const original = await readFile(file, 'utf8')
  const draft = await preview()
  assert.ok(draft.save)
  await writeFile(token, 'rotated')
  assert.ok(draft.save())
  assert.equal(await readFile(file, 'utf8'), original)
  await writeFile(file, '{broken')
  const count = calls.length
  assert.equal((await preview(false)).ok, false)
  assert.equal(calls.length, count)
  const repair = await preview()
  assert.ok(repair.preflight && repair.save)
  assert.equal(await repair.preflight(verify), 'ready')
  assert.equal(repair.save(), null)
  assert.equal(await readFile(file, 'utf8'), original)
  const recovery = (await readdir(dir)).find(name => name.endsWith('.bak'))
  assert.ok(recovery)
  assert.equal(await readFile(join(dir, recovery), 'utf8'), '{broken')
  await rm(file)
  assert.equal((await vtsSetupState(dir)).mode, 'recover')
  const auto = { ...options, mode: 'profiles', choice: { ...choice(), index: null } }
  const prior = calls.length
  assert.equal((await prepareVtsSetup({ ...options, mode: 'inspect' })).ok, false)
  assert.equal((await prepareVtsSetup({ ...auto, approveReuse: async () => false })).ok, false)
  assert.equal((await prepareVtsSetup({ ...auto, port: profile.port === 65535 ? 65534 : profile.port + 1 })).ok, false)
  assert.equal(calls.length, prior)
  const recover = await prepareVtsSetup(auto)
  assert.ok(recover.preview?.archive?.recovery && recover.preflight && recover.save)
  assert.equal(await recover.preflight(verify), 'ready')
  assert.equal(recover.save(), null)
  assert.equal(await readFile(file, 'utf8'), original)
  await writeFile(join(dir, 'vts-profiles.json'), '{}')
  assert.equal(vtsProfiles(dir).ok, false)
  assert.equal(await readFile(file, 'utf8'), original)
})

test('cancelled VTS setup closes the pending approval and removes its scratch directory', async t => {
  const { dir, api, profile } = await fixture(t)
  await rm(join(dir, 'vts.json'))
  await rm(join(dir, 'vts-token'))
  const cancel = new AbortController()
  api.on('connection', ws => ws.once('message', () => cancel.abort()))
  const result = await prepareVtsSetup({
    dir, port: profile.port, stagePort: 1, nodeBin: process.execPath, env: process.env,
    signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(8000)]), mode: 'new', approveReuse: async () => false,
  })
  assert.ok(cancel.signal.aborted)
  assert.equal(result.ok, false)
  assert.deepEqual(await readdir(dir), [])
})

test('custom declarative mapping scales outputs and optional voiced corner lift clears on cutoff', t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const base = new Driver(15, DEFAULT_MAPPING)
  const tuned = new Driver(15, parseMapping({
    mouthOpenScale: 0.4,
    cheekPuff: 0.34,
    voicedCornerLift: true,
  }))
  for (const driver of [base, tuned]) {
    driver.receive({ ...control, emotion_tag: 'pout', seq: 1, t_server: 0 })
    driver.receive({ type: 'playback_start', id: 'turn', seq: 2, t_server: 0, ts: 0, emotion: 'pout' })
    driver.receive({ type: 'envelope', id: 'turn', seq: 3, t_server: 0, ts: 0, frames: [0.3], hopMs: 20 })
  }
  now = 32
  const a = base.sample().params, b = tuned.sample().params
  assert.ok(a.MouthOpen > 0.5)
  assert.ok(Math.abs(b.MouthOpen / 0.4 - a.MouthOpen) < 1e-6)
  assert.equal(a.CheekPuff, 0.85)
  assert.equal(b.CheekPuff, 0.34)
  assert.ok(b.MouthSmile > a.MouthSmile)
  tuned.receive({ type: 'BARGE_IN', id: 'turn', seq: 4, t_server: now })
  assert.equal(tuned.sample().cutoff, true)
})

test('vts:inspect reports model identity, supported/missing inputs, expressions and suggested profile', async t => {
  const { dir, api, profile } = await fixture(t)
  const model = { modelLoaded: true, modelID: 'model-42', modelName: 'Sample Avatar' }
  let expressionModel = model.modelID
  api.on('connection', ws => ws.on('message', raw => {
    const request = JSON.parse(raw.toString())
    const type = request.messageType.slice(0, -'Request'.length)
    const send = (data: object) => ws.send(JSON.stringify({ ...request, messageType: type + 'Response', data }))
    if (type === 'Authentication') return send({ authenticated: true })
    if (type === 'CurrentModel') return send(model)
    if (type === 'InputParameterList') {
      return send({
        ...model, defaultParameters: [
          { name: 'MouthOpen', min: 0, max: 1, defaultValue: 0 },
          { name: 'Brows', min: 0, max: 1, defaultValue: 0.5 },
        ],
        customParameters: [],
      })
    }
    if (type === 'ExpressionState') {
      assert.equal(request.data.details, true)
      return send({
        ...model, modelID: expressionModel,
        expressions: [
          { file: 'blush.exp3.json', active: false, usedInHotkeys: [], autoDeactivateAfterSeconds: false },
          { file: 'busy.exp3.json', active: true, usedInHotkeys: [{ id: 'hk1' }], autoDeactivateAfterSeconds: true },
        ],
      })
    }
    send({})
  }))
  const report = await inspectVts(profile.port, join(dir, 'vts-token'))
  assert.deepEqual(report.model, { loaded: true, modelID: 'model-42', modelName: 'Sample Avatar' })
  assert.deepEqual(report.supportedInputs.map(p => p.name), ['MouthOpen', 'Brows'])
  assert.ok(report.missingInputs.includes('JawOpen'))
  assert.equal(report.expressions.length, 2)
  assert.equal(report.expressions[1].usedInHotkeys, true)
  assert.deepEqual(report.suggestedProfile, {
    model: 'model-42',
    port: profile.port,
    bufferMs: 15,
    expressions: {},
  })
  assert.equal(report.inputScope, 'vts-tracking-parameters')
  assert.doesNotMatch(JSON.stringify(report), /hk1|offline-fixture/)
  expressionModel = 'switched'
  await assert.rejects(inspectVts(profile.port, join(dir, 'vts-token')), /model changed/)
  model.modelLoaded = false
  await assert.rejects(inspectVts(profile.port, join(dir, 'vts-token')), /加载模型/)
})

for (const mode of ['slow shutdown', 'expression error', 'api disconnect', 'release refused', 'lost write replies', 'same file after cutoff'] as const) {
  test('managed VTS resets the mouth and recovers expressions on ' + mode, { timeout: 15_000 }, async t => {
    const { dir, api } = await fixture(t)
    const stage = new StandaloneWSServer({
      settings: baseSettings, metrics: new Metrics(), voices: [], token: 'test', modelUrl: '',
      getVtsStatus: () => ({ state: 'connecting' }), onCommand: async () => {},
    })
    await stage.listen(0)
    t.after(() => stage.close())
    stage.publish(control)
    stage.publish({ type: 'playback_start', id: control.id, ts: Date.now(), latencyMs: 0 })
    let expressionActive = false
    const replies: Record<string, object> = {
      Authentication: { authenticated: true },
      CurrentModel: { modelID: 'test-model', modelName: 'Test Model', modelLoaded: true, timeSinceModelLoaded: 60_000 },
      InputParameterList: { modelID: 'test-model', modelLoaded: true, defaultParameters: [{ name: 'MouthOpen' }, { name: 'JawOpen' }], customParameters: [] },
      Statistics: { framerate: 60 },
    }
    const events = new EventEmitter()
    const applied: boolean[] = []
    let connections = 0
    const opening = once(events, 'opening')
    const reset = once(events, 'reset')
    const reused = mode === 'same file after cutoff' ? once(events, 'reused') : null
    const recovered = mode === 'api disconnect' ? once(events, 'recovered') : null
    api.on('connection', ws => {
      const attempt = ++connections
      ws.on('message', raw => {
        const request = JSON.parse(raw.toString())
        const type = request.messageType.slice(0, -'Request'.length)
        const send = (messageType: string, data: object) => ws.send(JSON.stringify({ ...request, messageType, data }))
        if (type === 'ExpressionState') {
          return send('ExpressionStateResponse', {
            modelID: 'test-model', modelLoaded: true,
            expressions: [{ file: 'test.exp3.json', active: expressionActive }],
          })
        }
        if (type === 'ExpressionActivation') {
          events.emit('opening')
          if (request.data.active) assert.equal(request.data.fadeTime, DEFAULT_MAPPING.fadeInSec)
          else assert.equal(request.data.fadeTime, undefined)
          if (mode === 'release refused' && !request.data.active) return send('APIError', { errorID: 501 })
          if (mode === 'lost write replies') {
            applied.push(request.data.active)
            return
          }
          if (reused && !applied.length) {
            // Turn B starts before A's activation is acknowledged, reusing the same file.
            stage.publish({ type: 'BARGE_IN', id: control.id, reason: 'operator' })
            stage.publish({ ...control, id: 'next' })
            stage.publish({ type: 'playback_start', id: 'next', latencyMs: 0, ts: Date.now() })
          }
          if (mode === 'expression error') return send('APIError', { errorID: 501 })
          if (mode === 'api disconnect' && attempt === 1) {
            expressionActive = true
            applied.push(request.data.active)
            send('ExpressionActivationResponse', {})
            setTimeout(() => ws.terminate(), 50)
            return
          }
          setTimeout(() => {
            if (ws.readyState !== ws.OPEN) return
            expressionActive = Boolean(request.data.active)
            applied.push(request.data.active)
            send('ExpressionActivationResponse', {})
            if (reused && applied.length === 3) events.emit('reused')
            if (mode === 'api disconnect' && attempt >= 2 && request.data.active === false) events.emit('recovered')
          }, mode === 'slow shutdown' ? 1400 : reused && !applied.length ? 200 : 20)
          return
        }
        if (mode === 'lost write replies' && type === 'InjectParameterData' && request.data.faceFound) return
        if (type === 'InjectParameterData' && !request.data.faceFound) events.emit('reset', request.data.parameterValues)
        if (mode === 'api disconnect' && attempt >= 2 && type === 'InjectParameterData') {
          stage.publish({ type: 'BARGE_IN', id: control.id, reason: 'operator' })
        }
        send(type + 'Response', replies[type] ?? {})
      })
    })
    const renderer = await VtsRenderer.load(dir, stage.boundPort)
    renderer.start()
    try {
      await waitForWorker(opening, 6000)
      if (mode === 'expression error') await waitForWorker(reset, 3000)
      if (recovered) await waitForWorker(recovered, 8000)
      if (reused) await waitForWorker(reused, 3000)
      const closing = renderer.close()
      assert.equal(renderer.close(), closing)
      const unconfirmed = mode === 'release refused' || mode === 'lost write replies'
      assert.equal(await closing, unconfirmed ? 'unconfirmed' : undefined)
      assert.deepEqual(applied, reused ? [true, false, true, false] : mode === 'expression error' ? [] : unconfirmed ? [true] : [true, false])
      assert.deepEqual(await waitForWorker(reset, 500), [[{ id: 'MouthOpen', value: 0 }, { id: 'JawOpen', value: 0 }]])
    } finally { await renderer.close() }
  })
}
