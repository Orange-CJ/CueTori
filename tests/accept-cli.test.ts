import assert from 'node:assert/strict'
import childProcess, { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { defaults, loadConfig, readPersistedSettings } from '../server/config'
import { decodeControl } from '../server/transport/control'
import { parseLaunchArgs, parseSpeakArgs } from '../server/config-source.mjs'
import { attachChildSignals, isMainModule, runAcceptance } from '../tools/accept.mjs'
import { hardwareVoice, loadHardwareRoute, loadObsScene } from '../tools/hardware-config.mjs'

test('accept entrypoint matches Windows paths regardless of casing', () => {
  const moduleUrl = 'file:///C:/Repo/tools/accept.mjs'
  assert.equal(isMainModule(String.raw`c:\repo\tools\accept.mjs`, moduleUrl, 'win32'), true)
  assert.equal(isMainModule(String.raw`c:\repo\tools\other.mjs`, moduleUrl, 'win32'), false)
})

test('B12 original wrapper argv interception verifies record/replay isolation and invalid flags', t => {
  const originalSpawn = childProcess.spawn
  const calls: string[][] = []
  const originalEnv = process.env
  const keys = ['VTUBER_EVENT_TOKENS', 'VTUBER_EVENT_TOKENS_V2', 'VTUBER_EVENT_SOURCES_V2']
  const readerKeys = ['Twitch_Access_Token', 'CUETORI_EVENT_TOKEN']
  const inherited: number[] = []
  const signals = ['SIGINT', 'SIGTERM'] as const
  const originalListeners = signals.map(signal => process.listeners(signal))
  childProcess.spawn = ((_bin: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    calls.push(args)
    const env = options.env ?? process.env
    assert.deepEqual(readerKeys.filter(key => key in env), [])
    inherited.push(keys.filter(key => env[key] === 'fixture').length)
    return new EventEmitter()
  }) as typeof childProcess.spawn
  syncBuiltinESMExports()
  try {
    process.env = { ...originalEnv, ...Object.fromEntries([...keys, ...readerKeys].map(key => [key, 'fixture'])) }
    runAcceptance(['record', '--out', 'fixture.jsonl', '--config', 'isolated.json', '--runtime-dir', 'isolated-state'])
    runAcceptance(['replay', '--input', 'fixture.jsonl', '--config', 'isolated.json', '--runtime-dir', 'isolated-state'])
    assert.deepEqual(calls.map(args => args.slice(3)), [
      ['--record', 'fixture.jsonl', '--config', 'isolated.json', '--runtime-dir', 'isolated-state'],
      ['--input', 'fixture.jsonl', '--speed', '1', '--config', 'isolated.json', '--runtime-dir', 'isolated-state'],
    ])
    assert.throws(() => runAcceptance(['record', '--out', 'fixture.jsonl', '--config']), /argument/u)
    assert.throws(() => runAcceptance(['replay', '--input', 'fixture.jsonl', '--runtime-dri', 'isolated-state']), /Unknown option/u)
    for (const args of [['record', '--out', '-h'], ['record', '--out', '-myfile'], ['replay', '--input', '-v'],
      ['record', '--out', 'fixture.jsonl', '--runtime-dir', '-c']])
      assert.throws(() => runAcceptance(args), /requires a value/u)
    assert.equal(calls.length, 2)
    runAcceptance(['record', '--out=-h', '--runtime-dir=-c'])
    runAcceptance(['replay', '--input', '-'])
    runAcceptance(['tts', '--text=-h'])
    const record = parseLaunchArgs(calls[2].slice(3))
    assert.equal(record.options.get('--record'), '-h')
    assert.equal(record.options.get('--runtime-dir'), '-c')
    assert.equal(parseLaunchArgs(calls[3].slice(3)).options.get('--input'), '-')
    assert.equal(parseSpeakArgs(calls[4].slice(3)).text, '-h')
    runAcceptance(['dev'])
    runAcceptance(['dev', '--input', 'fixture.jsonl'])
    runAcceptance(['doctor'])
    assert.deepEqual(inherited, [3, 0, 3, 0, 0, 3, 0, 0])
    assert.ok(readerKeys.every(key => process.env[key] === 'fixture'))
    t.diagnostic('B12: both original argv lists included --config and --runtime-dir; invalid flags did not launch a child')
  } finally {
    process.env = originalEnv
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
    signals.forEach((signal, index) => {
      for (const listener of process.listeners(signal)) {
        if (!originalListeners[index].includes(listener)) process.removeListener(signal, listener)
      }
    })
  }
})

function childSignals(platform: NodeJS.Platform) {
  const signals = new EventEmitter()
  const kills: Array<NodeJS.Signals | number | undefined> = []
  const child = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill(signal?: NodeJS.Signals | number) {
      kills.push(signal)
      return true
    },
  })
  attachChildSignals(child, { platform, forceKillMs: 10, signals })
  return { signals, child, kills }
}

test('accept Windows first SIGINT leaves the child to exit gracefully and clears its deadline', async () => {
  const { signals, child, kills } = childSignals('win32')
  signals.emit('SIGINT')
  assert.deepEqual(kills, [])
  child.emit('exit', 0)
  assert.deepEqual(signals.eventNames(), [])
  await delay(30)
  assert.deepEqual(kills, [])
})

test('accept Windows second SIGINT force-kills immediately', () => {
  const { signals, child, kills } = childSignals('win32')
  signals.emit('SIGINT')
  signals.emit('SIGINT')
  assert.deepEqual(kills, [undefined])
  child.emit('error', new Error('child failed'))
  assert.deepEqual(signals.eventNames(), [])
})

test('accept Windows first SIGINT force-kills a stalled child at the deadline', async () => {
  const { signals, child, kills } = childSignals('win32')
  signals.emit('SIGINT')
  await delay(30)
  assert.deepEqual(kills, [undefined])
  child.emit('exit', null, 'SIGTERM')
})

test('accept forwards non-Windows signals and Windows SIGTERM only to a live child', () => {
  const linux = childSignals('linux')
  linux.signals.emit('SIGINT')
  linux.signals.emit('SIGTERM')
  assert.deepEqual(linux.kills, ['SIGINT', 'SIGTERM'])
  linux.child.emit('exit', 0)

  const windows = childSignals('win32')
  windows.signals.emit('SIGTERM')
  windows.child.exitCode = 0
  windows.signals.emit('SIGTERM')
  assert.deepEqual(windows.kills, ['SIGTERM'])
  windows.child.emit('exit', 0)

  const linuxTtySignals = new EventEmitter()
  const linuxTtyKills: Array<number | NodeJS.Signals | undefined> = []
  const linuxTtyChild = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill(signal?: number | NodeJS.Signals) {
      linuxTtyKills.push(signal)
      return true
    },
  })
  attachChildSignals(linuxTtyChild, { platform: 'linux', forceKillMs: 10, signals: linuxTtySignals, sharedConsole: true })
  linuxTtySignals.emit('SIGINT')
  assert.deepEqual(linuxTtyKills, [])
  linuxTtySignals.emit('SIGINT')
  assert.deepEqual(linuxTtyKills, ['SIGKILL'])
  linuxTtyChild.emit('exit', 0)
})

test('prepare copies only voice reference fields and never overwrites the output', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vtuber-prepare-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'source.json')
  const out = join(root, 'candidate.json')
  const happy = { prompt: 'happy.gguf', instruction: 'smile', gainDb: 2, note: 'private-marker' }
  await writeFile(file, JSON.stringify({ room: '123', cosyPromptMode: 'mandarin', cosyVoices: [
    { id: 'alternate', prompt: 'voice.gguf', instruction: 'read', note: 'private-marker', emotions: { happy } },
  ] }))
  const prepare = () => childProcess.spawnSync(process.execPath, ['--import', 'tsx', 'tools/run-acceptance.ts',
    'prepare', '--config', file, '--device', '0', '--port', '19092', '--out', out],
    { windowsHide: true, timeout: 10000, encoding: 'utf8' })
  const result = prepare()
  assert.equal(result.status, 0, result.stderr)
  const raw = await readFile(out, 'utf8')
  assert.doesNotMatch(raw, /private-marker/)
  const config = await loadConfig(out)
  assert.equal(config.device, 0)
  assert.equal(config.room, '')
  assert.equal(config.cosyPromptMode, 'mandarin')
  assert.deepEqual(config.cosyVoices?.[0].emotions?.happy,
    { prompt: resolve('happy.gguf'), instruction: 'smile', gainDb: 2 })
  assert.match(prepare().stderr, /EEXIST/)
  assert.equal(await readFile(out, 'utf8'), raw)
})

test('hardware acceptance requires a named audio endpoint and reads the isolated scene collection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vtuber-hardware-route-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const route = join(root, 'route.json')
  const env = { LIVE2D_ACCEPTANCE_CONFIG: 'custom.json', LIVE2D_ACCEPTANCE_ROUTE: route }
  for (const bad of [{ device: null, deviceName: 'speaker' }, { device: -1, deviceName: 'speaker' }, { device: 1, deviceName: ' ' }]) {
    await writeFile(route, JSON.stringify(bad))
    await assert.rejects(loadHardwareRoute(root, env), /device index and deviceName/)
  }
  await writeFile(route, '\uFEFF{"device":0,"deviceName":"隔离输出"}')
  await writeFile(join(root, 'config.local.json'), '{}')
  await writeFile(join(root, 'custom.json'), '{}')
  const selected = await loadHardwareRoute(root, env)
  assert.ok(selected.protectedFiles.includes('config.local.json'))
  assert.ok(selected.protectedFiles.includes('runtime/settings.json'))
  assert.ok(selected.protectedFiles.includes('runtime/stage-state.json'))
  assert.ok(selected.protectedFiles.includes('build/cosy-native/bin/cosy-worker.exe'))
  await assert.rejects(loadHardwareRoute(root, { ...env, LIVE2D_ACCEPTANCE_CONFIG: 'route.json' }), /separate/)
  assert.equal(selected.configPath, 'custom.json')
  assert.equal(selected.device, 0)
  assert.equal(selected.deviceName, '隔离输出')
  assert.ok(selected.protectedFiles.includes(route) && selected.protectedFiles.includes('custom.json'))
  const scene = join(root, 'scene.json')
  await writeFile(scene, '{"name":""}')
  await assert.rejects(loadObsScene(scene), /collection name/)
  await writeFile(scene, '\uFEFF{"name":"独立场景"}')
  await assert.rejects(loadObsScene(scene, ''), /ACCEPTANCE_COLLECTION/)
  await assert.rejects(loadObsScene(scene, '另一集合'), /ACCEPTANCE_COLLECTION/)
  assert.equal((await loadObsScene(scene, '独立场景')).name, '独立场景')
})

test('D02 hardware session reports failed scene restore, still restores the profile and records hashes', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'vtuber-obs-restore-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  // Windows CI can expose TEMP as an 8.3 alias that the session's redirect check rejects.
  const root = await realpath(temp)
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^LIVE2D_ACCEPTANCE_/iu.test(key)) delete env[key]
  const sandbox = 'artifacts/acceptance/run-123456abcdef'
  const session = sandbox + '/evidence/fixture'
  const obs = sandbox + '/scratch/obs'
  const base = obs + '/config/obs-studio/basic'
  const scene = base + '/scenes/isolated.json'
  const ini = obs + '/config/obs-studio/user.ini'
  const worker = 'build/cosy-native/bin/cosy-worker.exe'
  const manifest = { version: 1, files: { [worker]: createHash('sha256').update('').digest('hex') } }
  Object.assign(env, {
    LIVE2D_ACCEPTANCE_OBS: obs, LIVE2D_ACCEPTANCE_EVIDENCE: sandbox + '/evidence',
    LIVE2D_ACCEPTANCE_COLLECTION: '独立场景', LIVE2D_ACCEPTANCE_MANIFEST: join(root, 'manifest.json'),
    NODE_OPTIONS: '--import=./device.mjs',
  })
  const profile = base + '/profiles/未命名/basic.ini'
  const files: Record<string, string> = {
    [ini]: '[General]\nFirstRun=true\nConfirmOnExit=false\n[Basic]\nProfile=未命名\nProfileDir=未命名\n' +
      'SceneCollection=独立场景\nSceneCollectionFile=isolated.json\n',
    [scene]: JSON.stringify({ name: '独立场景', sources: [{ id: 'image_source', name: '刷新占位', settings: {} },
      { id: 'browser_source', settings: { url: 'http://127.0.0.1:8789/?mode=obs&demo=1&subtitle=1' } }] }),
    [profile]: 'FilePath=original',
    'manifest.json': JSON.stringify(manifest),
    'dependencies/obs-isolated/config/obs-studio/basic/scenes/isolated.json': '{}',
    'artifacts/recordings/obs-hold.png': '',
    'config.local.json': '\uFEFF' + JSON.stringify({ voiceId: 'test', python: 'test-python',
      ttsModel: 'model.gguf', ttsSha256: 'b'.repeat(64), cosyPrompt: 'reference.gguf' }),
    'configs/obs-route.local.json': '{"device":7,"deviceName":"隔离输出"}',
    'runtime/settings.json': '{"voice":"test"}',
    'runtime/stage-state.json': '{}',
    'build/cosy-native/bin/cosy-worker.exe': '',
  }
  for (const [path, value] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), value)
  }
  await mkdir(join(root, 'tools'))
  await copyFile('tools/hardware-session.mjs', join(root, 'tools/hardware-session.mjs'))
  for (const file of ['hardware-config', 'hardware-exercise', 'hardware-cdp'])
    await copyFile('tools/' + file + '.mjs', join(root, 'tools/' + file + '.mjs'))
  await writeFile(join(root, 'device.mjs'), `
    import cp from 'node:child_process'
    import net from 'node:net'
    import { EventEmitter } from 'node:events'
    import { syncBuiltinESMExports } from 'node:module'
    const run = cp.execFileSync
    cp.execFileSync = (bin, args, options) => {
      if (bin === process.execPath) return run(bin, args, options)
      if (!['custom-python', 'test-python'].includes(bin) || args[0] !== '-c' || args[2] !== '7')
        throw new Error('Unexpected device query')
      return JSON.stringify([{ index: 7, name: '隔离输出', hostapi: 2, max_output_channels: 2 }, 'Windows WASAPI'])
    }
    net.createServer = () => Object.assign(new EventEmitter(), {
      listen() { queueMicrotask(() => this.emit('listening')); return this }, close(done) { done() },
    })
    syncBuiltinESMExports()
  `)
  await mkdir(join(root, 'server'))
  await copyFile('server/config-source.mjs', join(root, 'server/config-source.mjs'))
  await copyFile('server/voice-config.mjs', join(root, 'server/voice-config.mjs'))
  await mkdir(join(root, 'desktop'))
  await copyFile('desktop/auth.mjs', join(root, 'desktop/auth.mjs'))
  await mkdir(join(root, 'contracts'))
  await copyFile('contracts/shutdown.mjs', join(root, 'contracts/shutdown.mjs'))
  await copyFile('contracts/emotions-core.mjs', join(root, 'contracts/emotions-core.mjs'))
  await writeFile(join(root, 'fail-scene.mjs'), `
    import fs from 'node:fs/promises'
    import { syncBuiltinESMExports } from 'node:module'
    const copy = fs.copyFile
    fs.copyFile = async (src, dst) => {
      if (src.endsWith('obs-scene-before.json')) {
        await fs.unlink('runtime/settings.json')
        throw new Error('injected scene failure')
      }
      return copy(src, dst)
    }
    syncBuiltinESMExports()
  `)
  for (const outside of [sandbox + '/scratch/lost', 'artifacts/acceptance/run-000000000000/evidence/other']) {
    const rejected = childProcess.spawnSync(process.execPath, ['tools/hardware-session.mjs', outside],
      { cwd: root, env, windowsHide: true, timeout: 5000, encoding: 'utf8' })
    assert.equal(rejected.status, 1)
    assert.match(rejected.stderr, /evidence directory/)
    await assert.rejects(stat(join(root, outside)), { code: 'ENOENT' })
  }
  await mkdir(join(root, session, 'kernel.log'), { recursive: true })
  const child = spawn(process.execPath, ['--import', './fail-scene.mjs', 'tools/hardware-session.mjs', session],
    { cwd: root, windowsHide: true, env })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
  const [code] = await once(child, 'close')
  assert.equal(code, 1)
  assert.match(stderr, /kernel\.log/)
  assert.match(stderr, /OBS restore failed/)
  assert.match(stderr, /Protected file changed/)
  const before = JSON.parse(await readFile(join(root, session, 'protected-before.json'), 'utf8'))
  const after = JSON.parse(await readFile(join(root, session, 'protected-after.json'), 'utf8'))
  assert.match(before['runtime/settings.json'], /^[a-f0-9]{64}$/)
  assert.equal(after['runtime/settings.json'], null)
  assert.match(before['config.local.json'], /^[a-f0-9]{64}$/)
  assert.equal(after['config.local.json'], before['config.local.json'])
  assert.notEqual(before[scene], after[scene])
  assert.equal(before[profile], after[profile])
  assert.equal(await readFile(join(root, profile), 'utf8'), files[profile])

  // A log open failure is asynchronous and must still reach both restore operations.
  await writeFile(join(root, scene), files[scene])
  await writeFile(join(root, 'runtime/settings.json'), JSON.stringify({
    voice: 'second', idleTalkEnabled: true, revision: 9, persona: 'private-marker', mood_baseline: { valence: 1, arousal: 1 },
  }))
  const source = { voiceId: 'test', cosyPromptMode: 'mandarin', python: 'custom-python', mentions: ['private-marker'], ttsModel: 'fixture.gguf',
    ttsSha256: 'b'.repeat(64), cosyPrompt: 'reference.gguf', llmUrl: 'https://example.invalid/?key=private-marker',
    room: '123', device: 9, cosyVoices: [{ id: 'second', prompt: 'alt.gguf', instruction: 'read', note: 'private-marker' }] }
  await writeFile(join(root, 'config.local.json'), JSON.stringify(source))
  const logFailure = session + '-bad-log'
  await mkdir(join(root, logFailure, 'kernel.log'), { recursive: true })
  const broken = spawn(process.execPath, ['tools/hardware-session.mjs', logFailure],
    { cwd: root, env, windowsHide: true, timeout: 5000 })
  let error = ''
  broken.stderr.setEncoding('utf8').on('data', text => { error += text })
  const [failed] = await once(broken, 'close')
  assert.equal(failed, 1, error)
  assert.equal(await readFile(join(root, scene), 'utf8'), files[scene])
  assert.equal(await readFile(join(root, profile), 'utf8'), files[profile])
  assert.match(error, /kernel\.log/)
  const candidateFile = join(root, logFailure, 'candidate.json')
  assert.doesNotMatch(await readFile(candidateFile, 'utf8'), /private-marker/)
  const candidate = await loadConfig(candidateFile)
  assert.equal(candidate.device, 7)
  assert.equal(candidate.port, 8789)
  assert.equal(candidate.room, '')
  assert.equal(candidate.python, source.python)
  assert.equal(candidate.ttsModel, source.ttsModel)
  assert.equal(candidate.ttsSha256, source.ttsSha256)
  assert.equal(candidate.cosyPrompt, source.cosyPrompt)
  assert.equal(candidate.cosyPromptMode, source.cosyPromptMode)
  assert.deepEqual(candidate.cosyVoices, [{ id: 'second', prompt: 'alt.gguf', instruction: 'read' }])
  const state = join(root, logFailure, 'state')
  assert.doesNotMatch(await readFile(join(state, 'settings.json'), 'utf8'), /private-marker/)
  const clean = defaults(candidate)
  const persisted = await readPersistedSettings(state, clean, decodeControl)
  assert.deepEqual(persisted, { settings: { ...clean, voice: 'second' }, migrated: false })
  assert.deepEqual(JSON.parse(await readFile(join(root, logFailure, 'protected-after.json'), 'utf8')),
    JSON.parse(await readFile(join(root, logFailure, 'protected-before.json'), 'utf8')))

  // Reject invalid raw profiles before the allowlist can turn them into valid-looking copies.
  const voice = source.cosyVoices[0]
  const invalid = [
    { cosyVoices: null }, { cosyVoices: [{ ...voice, emotions: [] }] },
    { cosyVoices: [{ ...voice, emotions: true }] }, { ttsDspEnabled: true }, { cosyPromptMode: 'unknown' },
    { cosyThreads: '1e309' }, { ttsTargetRmsDbfs: '1e309' }, { ttsLoudnessNormalize: '1e309' },
    { cosyFirstBufferSeconds: 4 }, { ttsEmotionGainDb: { happy: 1, note: 'private-marker' } },
  ]
  const path = join(root, 'config.local.json')
  const generate = async (suffix: string) => {
    const run = session + suffix
    await mkdir(join(root, run, 'kernel.log'), { recursive: true })
    const result = childProcess.spawnSync(process.execPath, ['tools/hardware-session.mjs', run],
      { cwd: root, env, windowsHide: true, timeout: 5000, encoding: 'utf8' })
    assert.equal(result.status, 1)
    return { error: result.stderr, file: join(root, run, 'candidate.json') }
  }
  for (const [index, patch] of invalid.entries()) {
    const reason = new RegExp('config\\.' + Object.keys(patch)[0])
    // Keep the overflowing JSON number intact. JSON.stringify(Infinity) would write null.
    await writeFile(path, JSON.stringify({ ...source, ...patch }).replace('"1e309"', '1e309'))
    await assert.rejects(loadConfig(path), reason)
    const rejected = await generate('-invalid-' + index)
    assert.match(rejected.error, reason)
    await assert.rejects(stat(rejected.file), { code: 'ENOENT' })
  }
  const settings = join(root, 'runtime/settings.json')
  const original = await readFile(settings)
  await writeFile(settings, JSON.stringify({ voice: 'bench' }))
  await writeFile(path, JSON.stringify({ ...source, voiceId: undefined, ttsDspEnabled: false }))
  const implicit = await generate('-implicit')
  assert.match(implicit.error, /kernel\.log/)
  assert.equal((await loadConfig(implicit.file)).voiceId, 'bench')
  const legacy = { revision: 2, mood_baseline: { valence: 0, arousal: 0.2 }, idleTalkEnabled: false }
  await writeFile(settings, JSON.stringify(legacy))
  for (const voiceId of [undefined, 'test']) {
    await writeFile(path, JSON.stringify({ ...source, voiceId }))
    const run = await generate('-legacy-' + (voiceId ?? 'bench'))
    assert.match(run.error, /kernel\.log/)
    const base = defaults(await loadConfig(run.file))
    const saved = await readPersistedSettings(join(root, 'runtime'), base, decodeControl)
    const active = await readPersistedSettings(join(dirname(run.file), 'state'), base, decodeControl)
    assert.equal(saved.settings.voice, voiceId ?? 'bench')
    assert.equal(active.settings.voice, saved.settings.voice)
    assert.equal(hardwareVoice(JSON.parse(await readFile(run.file, 'utf8')), legacy), saved.settings.voice)
    assert.equal(await readFile(settings, 'utf8'), JSON.stringify(legacy))
  }
  for (const voice of ['unknown', '', null, 7]) {
    await writeFile(settings, JSON.stringify({ ...legacy, voice }))
    const rejected = await generate('-bad-voice-' + voice)
    assert.match(rejected.error, /Current voice missing/)
    await assert.rejects(stat(rejected.file), { code: 'ENOENT' })
  }
  await writeFile(settings, original)
  await writeFile(join(root, 'config.local.json'), JSON.stringify(source))

  for (const [file, wrong, reason] of [
    [scene, files[scene].replace('独立场景', '旧场景'), /ACCEPTANCE_COLLECTION/],
    [ini, files[ini].replace('isolated.json', 'wrong.json'), /collection file/],
    [scene, files[scene].replace('8789', '8787'), /browser URL/],
    [worker, 'other worker', /worker or manifest/],
    ['configs/obs-route.local.json', '{"device":7,"deviceName":"其他输出"}', /WASAPI output/],
  ] as const) {
    await writeFile(join(root, file), wrong)
    const failed = await generate('-preflight-' + reason.source.split(' ')[0])
    assert.match(failed.error, reason)
    await assert.rejects(stat(failed.file), { code: 'ENOENT' })
    await writeFile(join(root, file), files[file])
  }

  const occupied = session + '-occupied'
  await mkdir(join(root, occupied, 'kernel.log'), { recursive: true })
  const prior = join(root, occupied, 'candidate.json')
  await writeFile(prior, 'preserve')
  const collision = childProcess.spawnSync(process.execPath, ['tools/hardware-session.mjs', occupied],
    { cwd: root, env, windowsHide: true, timeout: 5000, encoding: 'utf8' })
  assert.equal(collision.status, 1)
  assert.match(collision.stderr, /fresh acceptance directory/)
  assert.equal(await readFile(prior, 'utf8'), 'preserve')
  await assert.rejects(stat(join(root, occupied, 'state')), { code: 'ENOENT' })

  // Run the real dotenv loader with the kernel's spawn options, without opening a port or audio device.
  const keys = ['DEEPSEEK_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'LLM_API_KEY',
    'BILI_COOKIE', 'BLC_TOKEN', 'VTUBER_EVENT_TOKENS', 'VTUBER_EVENT_TOKENS_V2', 'VTUBER_EVENT_SOURCES_V2']
  const readerKeys = ['TWITCH_ACCESS_TOKEN', 'cuetori_event_token']
  await writeFile(join(root, '.env'), [...keys, ...readerKeys].map(key => key + '=fixture-file').join('\n'))
  await writeFile(join(root, 'probe-kernel.mjs'), `
    import { loadDotEnv } from ${JSON.stringify(pathToFileURL(resolve('server/config.ts')).href)}
    await loadDotEnv()
    if (!${JSON.stringify(keys)}.every(key => process.env[key] === '')) process.exitCode = 1
    if (${JSON.stringify(readerKeys)}.some(key => key in process.env)) process.exitCode = 1
  `)
  await writeFile(join(root, 'probe.mjs'), `
    import cp from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    cp.spawn = (bin, args, options) => {
      if (!args.includes('server/main.ts') || args[args.indexOf('--manifest') + 1] !== process.env.LIVE2D_ACCEPTANCE_MANIFEST)
        throw new Error('unexpected launch')
      cp.execFileSync(bin, ['--import', ${JSON.stringify(pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href)}, 'probe-kernel.mjs'], options)
      throw new Error('kernel environment verified')
    }
    syncBuiltinESMExports()
  `)
  const probe = spawn(process.execPath, ['--import', './probe.mjs', 'tools/hardware-session.mjs', session + '-env'],
    { cwd: root, windowsHide: true, timeout: 8000, env: { ...env, ...Object.fromEntries([...keys, ...readerKeys].map(k => [k, 'fixture-parent'])) } })
  let diagnostic = ''
  probe.stderr.setEncoding('utf8').on('data', text => { diagnostic += text })
  await once(probe, 'close')
  assert.match(diagnostic, /kernel environment verified/)

  // Deliver a signal after both writes. The fixture must stop before spawning a kernel.
  await writeFile(join(root, 'interrupt.mjs'), `
    import fs from 'node:fs/promises'
    import { syncBuiltinESMExports } from 'node:module'
    const write = fs.writeFile
    fs.writeFile = async (path, ...args) => {
      await write(path, ...args)
      if (path.endsWith('basic.ini')) process.emit('SIGINT', 'SIGINT')
    }
    syncBuiltinESMExports()
  `)
  const interrupted = session + '-interrupted'
  const stop = spawn(process.execPath, ['--import', './interrupt.mjs', 'tools/hardware-session.mjs', interrupted],
    { cwd: root, env, windowsHide: true, timeout: 5000 })
  let reason = ''
  stop.stderr.setEncoding('utf8').on('data', text => { reason += text })
  await once(stop, 'close')
  assert.match(reason, /Session interrupted during startup/)
  assert.deepEqual(JSON.parse(await readFile(join(root, interrupted, 'protected-after.json'), 'utf8')),
    JSON.parse(await readFile(join(root, interrupted, 'protected-before.json'), 'utf8')))
  await assert.rejects(stat(join(root, interrupted, 'pids.json')), { code: 'ENOENT' })
})
