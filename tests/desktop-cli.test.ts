import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, parse, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { buildManagedKernelArgs, buildRelaunchArgs, desktopAppArgs, parseDesktopArgs, vtsCheckMessage } from '../desktop/cli.mjs'
import { bindLocale, initLocale } from '../desktop/locale.mjs'
import { checkSetup, probe } from '../desktop/setupCheck.mjs'
import { runVoiceProcess } from '../desktop/voiceProcess.mjs'
import { isVoiceChoice, voicePreviewText, voiceTranscript } from '../contracts/rehearsal.mjs'
import { loadConfig } from '../server/config'
import { readNativeStage } from '../server/nativeStage'
import { fixtureDir } from './fixtures/workspace'
import { runPrepareAssets } from '../tools/prepare-assets.mjs'
import { localPathParts, parseLaunchArgs, parseSpeakArgs, readConfigSource } from '../server/config-source.mjs'

test('interactive test has its own profile and cannot inherit live arguments', () => {
  const isolated = parseDesktopArgs(['--playground', '--runtime-dir', 'example'])
  assert.equal(isolated.playground, true)
  assert.equal(isolated.runtimeDir, resolve('example', 'playground'))
  assert.equal(isolated.userDataDir, resolve('example', 'playground', 'desktop-profile'))
  assert.equal(isolated.localeDir, parseDesktopArgs(['--rehearsal', '--runtime-dir=example']).localeDir)
  assert.equal(parseDesktopArgs(['--playground']).localeDir, parseDesktopArgs(['--runtime-dir', 'runtime']).localeDir)
  assert.throws(() => buildManagedKernelArgs(isolated, 8787), /playground/)
  for (const opt of ['--config=x', '--demo', '--no-kernel', '--port=8787', '--token-file=x', '--rehearsal',
    '--voice-setup', '--renderer=vts', '--manifest=x', '--plugins-config=x', '--danmaku-source=web', '--playground'])
    assert.throws(() => parseDesktopArgs([opt, '--playground']), opt)
  assert.throws(() => parseDesktopArgs(['--playground=1']))
})

test('interactive commands reject stray fields and preserve queued and unflushed inputs on Stop current', async t => {
  const { openSession } = await import('../server/playground/session')
  const stop = new AbortController()
  const lab = await openSession({}, await fixtureDir(t), stop.signal)
  t.after(async () => { stop.abort(); await lab.stop() })
  for (const action of [{ op: 'pause', viewer: 'Sam' }, { op: 'playback_start' }, { op: 'MEMORY_OP' }])
    await assert.rejects(lab.send(action), /invalid_action/)
  assert.equal(lab.snapshot().inputs.length, 0)
  await lab.send({ op: 'pause' })
  await lab.send({ op: 'sc', viewer: 'Kai', text: 'private example' })
  await new Promise(resolve => setTimeout(resolve, 550))
  assert.equal(lab.snapshot().status.waiting.length, 1)
  await lab.send({ op: 'chat', viewer: 'Sam', text: 'second input' })
  await lab.send({ op: 'current' })
  assert.equal(lab.snapshot().status.waiting.length, 1)
  await new Promise(resolve => setTimeout(resolve, 550))
  assert.equal(lab.snapshot().status.waiting.length, 2)
  const { inputs, feedback } = lab.snapshot()
  assert.doesNotMatch(feedback, /private example|second input/)
  await lab.send({ op: 'revoke', id: inputs[0].id })
  assert.equal(lab.snapshot().status.waiting[0].nickname, 'Kai')
  assert.equal(lab.snapshot().status.waiting.length, 1)
})

test('desktop language survives relaunch and the bridge only accepts the original main frame', async t => {
  const dir = await fixtureDir(t)
  const page = 'file:///rehearsal.html'
  const view = { ipc: new EventEmitter(), mainFrame: { url: page } }
  let changes = 0
  bindLocale(view, page, () => changes++)
  const send = (lang?: string, senderFrame = view.mainFrame) => {
    const event = { sender: view, senderFrame, returnValue: undefined }
    view.ipc.emit('desktop:locale', event, lang)
    return event.returnValue
  }
  initLocale(dir)
  assert.equal(send(), 'zh-CN')
  assert.equal(send('en', { url: page }), false)
  assert.equal(send('unknown'), false)
  assert.equal(changes, 0)
  assert.deepEqual(await readdir(dir), [])
  const target = join(dir, 'ui-language.local.txt')
  await mkdir(target) // Simulate a rename conflict, then retry in the same process.
  assert.equal(send('en'), false)
  await rmdir(target)
  assert.deepEqual(await readdir(dir), [])
  assert.equal(send('zh-CN'), true)
  assert.equal(send('en'), true)
  assert.equal(changes, 3)
  initLocale(dir)
  assert.equal(send(), 'en')
  assert.match(vtsCheckMessage('timeout'), /timed out/)
  assert.deepEqual(await readdir(dir), ['ui-language.local.txt'])
  assert.equal(send('zh-CN'), true)
  initLocale(dir)
  assert.equal(send(), 'zh-CN')
})

test('source launcher hides event bindings from the build and restores them for desktop', { skip: process.platform !== 'win32' }, async t => {
  const dir = await fixtureDir(t)
  await mkdir(join(dir, 'desktop'))
  await mkdir(join(dir, 'server'))
  await copyFile('启动桌面.cmd', join(dir, 'launch.cmd'))
  for (const file of ['desktop/cli.mjs', 'desktop/locale.mjs', 'desktop/launch.mjs', 'server/config-source.mjs'])
    await copyFile(file, join(dir, file))
  // Preload the same probe in the config check and the two stand-ins for npm and Electron.
  const keys = ['VTUBER_EVENT_TOKENS', 'VTUBER_EVENT_TOKENS_V2', 'VTUBER_EVENT_SOURCES_V2']
  const readerKeys = ['TWITCH_ACCESS_TOKEN', 'Cuetori_Event_Token']
  await copyFile(process.execPath, join(dir, 'electron.exe'))
  await writeFile(join(dir, 'npm.cmd'), '@"%NODE_BIN%" desktop/main.mjs build\r\n')
  await writeFile(join(dir, 'desktop/main.mjs'), `
    const keys = ${JSON.stringify(keys)}
    if (${JSON.stringify(readerKeys)}.some(key => key in process.env)) throw Error('reader credentials inherited')
    console.log(process.argv[2] ?? (process.argv[1] ? 'desktop' : 'preflight'), keys.filter(k => k in process.env).length)
  `)
  const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT,
    NODE_EXE: process.execPath, ELECTRON_OVERRIDE_DIST_PATH: dir,
    ...Object.fromEntries([...keys, ...readerKeys].map(key => [key, 'fixture'])) }
  const launch = (...args: string[]) => spawnSync('cmd.exe', ['/d', '/c', 'launch.cmd', ...args], {
    cwd: dir, windowsHide: true, encoding: 'utf8', timeout: 10000, input: '',
    env: { ...env, NODE_OPTIONS: '--import=./desktop/main.mjs' },
  })
  const result = launch()
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /preflight 0.*build 0\r?\ndesktop 3/s)
  const direct = spawnSync(process.execPath, ['desktop/launch.mjs'], {
    cwd: dir, env, windowsHide: true, encoding: 'utf8', timeout: 10000,
  })
  assert.equal(direct.status, 0, direct.stderr)
  assert.match(direct.stdout, /desktop 3/)

  await writeFile(join(dir, 'config.local.json'), '{')
  for (const flag of ['--playground', '--no-kernel']) {
    const isolated = launch(flag)
    assert.equal(isolated.status, 0, isolated.stderr)
    assert.ok(isolated.stdout.includes(flag + ' 3'), isolated.stdout)
  }
  for (const args of [[], ['--playground', '--config=x']]) {
    const rejected = launch(...args)
    assert.equal(rejected.status, 1, rejected.stderr)
    assert.doesNotMatch(rejected.stdout, /build 0|desktop 3/)
  }
})

test('only an omitted --config tolerates a missing config.local.json in desktop and kernel', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-cli-config-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const original = process.cwd()
  try {
    process.chdir(dir)
    const implicit = parseDesktopArgs([])
    assert.equal(implicit.configPath, undefined)
    assert.equal(buildManagedKernelArgs(implicit, 8787).includes('--config'), false)
    assert.equal((await readConfigSource(implicit.configPath)).port, 8787)
    assert.equal((await loadConfig()).port, 8787)
    for (const args of [['--config', 'config.local.json'], ['--config=./config.local.json']]) {
      const desktop = parseDesktopArgs(args)
      const managed = parseLaunchArgs(buildManagedKernelArgs(desktop, 8787).slice(3))
      assert.equal(managed.options.get('--config'), parseLaunchArgs(args).options.get('--config'))
      await assert.rejects(readConfigSource(desktop.configPath), { code: 'ENOENT' })
      await assert.rejects(loadConfig(managed.options.get('--config')), { code: 'ENOENT' })
    }
    const path = join(dir, 'config.local.json')
    await writeFile(path, '{"port":19080}')
    assert.equal((await loadConfig()).port, 19080)
    assert.equal((await loadConfig('config.local.json')).port, 19080)
    await writeFile(path, '{')
    await assert.rejects(loadConfig(), SyntaxError)

    // A complete override must stand alone, even with a broken default file.
    const file = join(dir, 'isolated config.json')
    const audio = { mentions: ['viewer'], python: 'chosen-python', ttsModel: 'model.gguf',
      ttsSha256: 'a'.repeat(64), cosyPrompt: 'base.gguf', cosyPromptMode: 'mandarin', voiceId: 'primary',
      cosyVoices: [{ id: 'second', prompt: 'alt.gguf', instruction: 'read',
        emotions: { happy: { prompt: 'happy.gguf', instruction: 'smile', gainDb: 1 } } }], device: 0 }
    await writeFile(file, JSON.stringify(audio))
    const direct = ['--config', file]
    const managed = buildManagedKernelArgs(parseDesktopArgs(direct), 8787).slice(3)
    for (const args of [direct, managed]) {
      const config = await loadConfig(parseLaunchArgs(args).options.get('--config'))
      assert.deepEqual(Object.fromEntries((Object.keys(audio) as (keyof typeof audio)[]).map(k => [k, config[k]])), audio)
    }
  } finally {
    process.chdir(original)
  }
})

test('local path checks walk prefixes on demand and stop at a missing parent', async t => {
  const dir = await fixtureDir(t)
  const root = parse(dir).root
  const parts = localPathParts(join(root, 'first', 'ignored', '..', 'second') + '/a'.repeat(2048))
  assert.ok(parts)
  assert.equal(parts.next().value, join(root, 'first'))
  assert.equal(parts.next().value, join(root, 'first', 'second'))
  assert.deepEqual([...localPathParts(root)!], [root])
  assert.equal(await probe(join(dir, 'missing') + '/a'.repeat(2048), true), 'missing')
  assert.equal(await probe(dir, true), 'found')
  assert.equal(await probe(dir), 'attention')
  for (const invalid of ['  ', '//host/share', 'file:stream', 'bad\0path'])
    assert.equal(localPathParts(invalid), undefined)
})

test('offline setup reports missing or invalid explicit config without checking defaults or leaking values', async t => {
  const file = join(await fixtureDir(t), 'config.json')
  const missing = await checkSetup(file)
  assert.equal(missing[0].state, 'missing')
  assert.ok(missing.slice(1).every(item => item.state === 'attention'))
  await writeFile(file, '{')
  assert.ok((await checkSetup(file)).every(item => item.state === 'attention'))

  const config = { python: 'python', ttsExecutable: file, cudaBin: 42, cosyPrompt: '//private-host/voice',
    ttsModel: file, ttsSha256: ' ', device: null }
  await writeFile(file, JSON.stringify(config))
  const results = await checkSetup(file)
  assert.deepEqual(Object.fromEntries(results.map(item => [item.id, item.state])), {
    config: 'found', python: 'attention', worker: 'missing', vc: 'attention', cuda: 'attention',
    model: 'attention', voice: 'attention', device: 'attention',
  })
  assert.ok(!JSON.stringify(results).includes('private-host'))
  await writeFile(file, JSON.stringify({ ...config, ttsSha256: 'a'.repeat(64), device: 0 }))
  const ready = await checkSetup(file)
  assert.equal(ready.find(item => item.id === 'model')?.state, 'attention', 'a JSON file is not GGUF')
  assert.equal(ready.find(item => item.id === 'device')?.state, 'found')
})

test('renderer selection is opt-in and survives managed desktop launch', () => {
  const managed = (...args: string[]) => parseLaunchArgs(buildManagedKernelArgs(parseDesktopArgs(args), 8787).slice(3))
  assert.equal(managed().options.has('--renderer'), false)
  assert.equal(managed('--renderer=vts').options.get('--renderer'), 'vts')
  assert.equal(managed('--renderer', 'live2d').options.get('--renderer'), 'live2d')
  assert.throws(() => managed('--renderer', 'invalid'), /--renderer/)
  assert.throws(() => parseLaunchArgs(['--renderer', 'invalid']), /--renderer/)

  const sourceRelaunch = buildRelaunchArgs(['--config', 'c.json', '--renderer=vts', '--runtime-dir', 'runtime/custom', '--demo'], 'live2d', false)
  assert.deepEqual(sourceRelaunch, ['desktop/main.mjs', '--config', 'c.json', '--runtime-dir', 'runtime/custom', '--demo', '--renderer', 'live2d'])
  const reparsedSource = parseDesktopArgs(desktopAppArgs(['electron', ...sourceRelaunch], false))
  assert.equal(reparsedSource.renderer, 'live2d')
  assert.equal(reparsedSource.configPath, 'c.json')
  assert.equal(reparsedSource.runtimeDir, 'runtime/custom')
  assert.equal(reparsedSource.demo, true)

  const packagedRelaunch = buildRelaunchArgs(['--renderer', 'live2d', '--port=19888'], 'vts', true)
  assert.deepEqual(packagedRelaunch, ['--port=19888', '--renderer', 'vts'])
  const reparsedPackaged = parseDesktopArgs(desktopAppArgs(['CueTori.exe', ...packagedRelaunch], true))
  assert.equal(reparsedPackaged.renderer, 'vts')
  assert.equal(reparsedPackaged.explicitPort, '19888')

  for (const choice of ['config', 'bird'] as const) {
    const native = buildRelaunchArgs(packagedRelaunch, 'live2d', true, choice)
    assert.equal(managed(...native).nativeStart, choice)
    assert.deepEqual(buildRelaunchArgs(native, 'vts', true), packagedRelaunch)
  }
  assert.deepEqual(buildRelaunchArgs(['--native-start=bird', '--renderer=live2d'], 'vts', true), ['--renderer', 'vts'])
  assert.throws(() => managed('--renderer=vts', '--native-start=bird'), /--native-start/)
  assert.throws(() => managed('--renderer=live2d', '--native-start=/models/test'), /--native-start/)
  assert.throws(() => parseDesktopArgs(['--no-kernel', '--renderer=live2d', '--native-start=bird']), /--native-start/)
  assert.throws(() => buildRelaunchArgs([], 'invalid' as 'vts', false), /--renderer/)
  assert.match(vtsCheckMessage('VTS_TOKEN_MISSING', true), /VTS\.cmd/)
  assert.match(vtsCheckMessage('VTS_TOKEN_MISSING'), /npm run vts:pair/)
  assert.match(vtsCheckMessage('model_changed'), /皮套发生变化/)
  assert.match(vtsCheckMessage('timeout'), /响应超时/)
  assert.doesNotMatch(vtsCheckMessage('unexpected child output'), /unexpected/)
})

test('native preflight checks the saved character and only requires Core for Live2D', async t => {
  const dir = await fixtureDir(t)
  const check = async (expected: string, start?: 'config' | 'bird', ...args: string[]) => {
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('server/checkNativeStage.ts'),
      '--runtime-dir', dir, '--config', 'test.json', ...args, ...(start ? ['--renderer', 'live2d', '--native-start', start] : [])],
      { cwd: dir, windowsHide: true, timeout: 8000 })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    const [code] = await once(child, 'close')
    assert.equal(output.trim(), expected)
    assert.equal(code, expected === 'ready' ? 0 : 1)
  }
  await writeFile(join(dir, 'test.json'), '{}')
  await check('empty')
  await check('ready', 'bird')
  await writeFile(join(dir, 'test.json'), JSON.stringify({ danmakuSource: 'blivechat', port: 12450 }))
  await check('ready', 'bird', '--danmaku-source', 'web')
  assert.deepEqual(await readNativeStage(dir, '', 'bird'), { modelUrl: 'builtin:cuetori' })
  await writeFile(join(dir, 'test.json'), JSON.stringify({ modelUrl: 'builtin:cuetori' }))
  await check('ready')
  const state = join(dir, 'stage-state.json')
  await writeFile(state, JSON.stringify({ modelUrl: '/models/example/example.model3.json' }))
  await check('components')
  const stale = { modelUrl: '/models/bird/missing.pngtuber.json', viewport: { panX: 5, panY: 0, zoom: 2 } }
  await writeFile(state, JSON.stringify(stale))
  await check('assets')
  await check('ready', 'config')
  assert.deepEqual(await readNativeStage(dir, 'builtin:cuetori', 'config'), {})
  assert.deepEqual(await readNativeStage(dir, '', 'bird'), { modelUrl: 'builtin:cuetori' })
  assert.deepEqual(await readNativeStage(dir, 'builtin:cuetori'), stale)
  assert.equal(await readFile(state, 'utf8'), JSON.stringify(stale))
  await writeFile(state, '{')
  await check('stage')
  await check('stage', 'bird')
})

test('voice creation counts normalized Unicode characters and rejects control tags', () => {
  const line = '𠮷'.repeat(300)
  assert.equal(voiceTranscript('  ' + line + '\n'), line)
  assert.equal(voiceTranscript(line + '啊'), '')
  assert.equal(voiceTranscript('一\n 二'), '一 二')
  assert.equal(voiceTranscript('<|instruct|>'), '')
})

test('voice choice IPC only accepts the device and a predefined mode', () => {
  assert.ok(isVoiceChoice({ device: null, mode: 'mandarin' }))
  assert.ok(isVoiceChoice({ device: 0, mode: 'original' }))
  for (const bad of [null, 1, {}, { mode: 'original', device: -1 }, { mode: 'custom', device: null }, { device: 0.2, mode: 'original' },
    { device: null, mode: 'mandarin', instruction: 'arbitrary' }]) assert.equal(isVoiceChoice(bad), false)
})

function wave(format: number, seconds = 3, extensible = false) {
  const frame = format === 3 ? 4 : 2
  const size = seconds * 8000 * frame
  const data = extensible ? 60 : 36
  const wav = Buffer.alloc(data + 8 + size)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(data - 20, 16)
  wav.writeUInt16LE(extensible ? 0xfffe : format, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(8000, 24)
  wav.writeUInt32LE(8000 * frame, 28)
  wav.writeUInt16LE(frame, 32)
  wav.writeUInt16LE(frame * 8, 34)
  if (extensible) {
    wav.writeUInt16LE(22, 36)
    wav.writeUInt16LE(frame * 8, 38)
    wav.writeUInt32LE(format, 44)
    wav.write('00001000800000aa00389b71', 48, 'hex')
  }
  wav.write('data', data)
  wav.writeUInt32LE(size, data + 4)
  return wav
}

test('portable voice wizard without hardware or downloads', async t => {
  const root = await fixtureDir(t)
  const app = join(root, 'resources/app')
  const data = join(root, 'data')
  const bin = join(app, 'build/cosy-native/bin')
  for (const dir of [data, bin, ...['desktop', 'server', 'contracts'].map(name => join(app, name))])
    await mkdir(dir, { recursive: true })
  // Exercise the real portable path guard, without granting setup access in a source checkout.
  for (const name of ['desktop/voiceSetup', 'desktop/voiceExtract', 'desktop/voiceProcess', 'desktop/setupCheck',
    'server/config-source', 'server/gguf', 'contracts/modelAssets', 'contracts/emotions-core', 'contracts/rehearsal'])
    await copyFile(name + '.mjs', join(app, name + '.mjs'))
  for (const name of ['cuetori-extract.exe', 'onnxruntime.dll']) await writeFile(join(bin, name), '')
  // Keep filesystem checks and draft cleanup real. Stub only speech, device and doctor processes.
  await writeFile(join(app, 'desktop/voiceProcess.mjs'), `
    import { readFile } from 'node:fs/promises'
    export { removeDraft } from '${pathToFileURL(resolve('desktop/voiceProcess.mjs')).href}'
    export const runVoiceProcess = async () => '[]'
    export let preview
    export let failure
    export function failWith(value) { failure = value }
    export async function voiceCommand(args) {
      const config = JSON.parse(await readFile(args[args.indexOf('--config') + 1], 'utf8'))
      if (!args.includes('doctor')) preview = { config, text: args[args.indexOf('--text') + 1] }
      if (config.modelUrl !== 'builtin:cuetori') throw Error('preview must not require Live2D')
      if (!args.includes('doctor') && failure === 'timer') throw new DOMException('expired', 'TimeoutError')
      return args.includes('doctor')
        ? { case: 'doctor', status: 'PASS', observed: { device: { name: 'test' } } }
        : { case: 'tts-speak', status: failure ? 'INCOMPLETE' : 'COMPLETED', failure }
    }
  `)
  const cwd = process.cwd(), exe = process.execPath, env = process.env, electron = process.versions.electron
  try {
    process.chdir(app)
    process.env = { ...env, LIVE2D_CUDA_BIN: '  ', CUDA_PATH_V12_8: '', CUDA_PATH: '', ProgramFiles: '' }
    process.versions.electron = 'test'
    process.execPath = join(root, 'CueTori.exe')
    const { createVoiceSetup } = await import(pathToFileURL(join(app, 'desktop/voiceSetup.mjs')).href)
    process.execPath = exe
    const { cudaDirectories, findCudaDirectory } = await import(pathToFileURL(join(app, 'server/config-source.mjs')).href)
    assert.deepEqual(cudaDirectories('  '), ['dependencies/cuda-12.8/bin'])
    process.env.LIVE2D_CUDA_BIN = ' env-dir '
    assert.deepEqual(cudaDirectories(' selected '), ['env-dir', 'selected', 'dependencies/cuda-12.8/bin'])
    delete process.env.LIVE2D_CUDA_BIN
    const wav = join(data, '录音.wav')
    const wrong = join(data, 'wrong')
    let transfers = 0
    const setup = createVoiceSetup((kind: string) => kind === 'cuda' ? wrong : wav, new AbortController().signal, {
      fetchModel: () => {
        transfers++
        return { ok: true, body: [Buffer.alloc(8654637)] }
      },
      progress() {},
    })

    // Model the loader's two installation locations without touching Windows or loading test files.
    const system = join(root, '模拟系统', 'System32')
    process.env.SystemRoot = dirname(system)
    await mkdir(system, { recursive: true })
    const pe = Buffer.alloc(128)
    pe.write('MZ')
    pe.writeUInt32LE(64, 60)
    pe.write('PE', 64)
    pe.writeUInt16LE(0x8664, 68)
    pe.writeUInt16LE(0x2000, 86)
    pe.writeUInt16LE(0x20b, 88)
    const common = ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']
    const omp = join(system, 'vcomp140.dll')
    const ort = join(system, 'msvcp140_1.dll')
    for (const path of [...common.map(name => join(system, name)), omp, ort]) await writeFile(path, pe)

    await t.test('missing VC++ blocks affected actions before any download, picker or config write and recovers', async () => {
      const maker = createVoiceSetup(() => assert.fail('unexpected picker'), new AbortController().signal, {
        makerOnly: true, fetchModel() { assert.fail('unexpected download') },
      })
      for (const name of common) {
        const file = join(system, name)
        await rm(file)
        const vc = (await setup.request('scan')).checks.vc
        assert.equal(vc.state, 'missing')
        assert.ok(vc.detail.includes(name) && vc.detail.includes('X64') && !vc.detail.includes(root))
        for (const action of ['maker', 'downloadTools', 'importTools', 'wav', 'extract']) {
          const blocked = await maker.request(action)
          assert.ok(blocked.unavailable && blocked.vcHelp && !blocked.prepared)
          assert.equal(blocked.error, vc.detail)
        }
        assert.deepEqual(await readdir(data), [])
        await writeFile(file, pe)
      }
      await rm(ort)
      assert.equal((await setup.request('scan')).checks.vc.state, 'found')
      assert.match((await setup.request('maker')).error, /msvcp140_1\.dll/)
      await writeFile(ort, pe)
      await rm(omp)
      assert.match((await setup.request('scan')).checks.vc.detail, /vcomp140\.dll/)
      assert.deepEqual(await maker.request('maker'), { prepared: false })
      await writeFile(omp, pe)
      assert.equal((await setup.request('scan')).checks.vc.state, 'found')
    })

    await t.test('rejects invalid or shadowing runtime files and accepts an app-local x64 DLL', async () => {
      const local = join(bin, 'vcomp140.dll')
      const check = async () => (await setup.request('scan')).checks.vc
      const x86 = Buffer.from(pe)
      x86.writeUInt16LE(0x14c, 68)
      for (const bytes of [Buffer.alloc(0), x86]) {
        await writeFile(local, bytes)
        const vc = await check()
        assert.equal(vc.state, 'attention')
        assert.equal(vc.vcHelp, false)
        assert.match(vc.detail, /重新解压/)
      }
      await rm(omp)
      await writeFile(local, pe)
      assert.equal((await check()).state, 'found')
      await rm(local)
      await mkdir(omp)
      assert.equal((await check()).state, 'attention')
      await rmdir(omp)
      await writeFile(omp, pe)
    })

    await t.test('accepts PCM, float and extensible WAV, rejects bad lengths and invalid subformats', async () => {
      for (const valid of [wave(1), wave(3, 30), wave(1, 3, true), wave(3, 3, true), Buffer.concat([wave(1), Buffer.alloc(8)])]) {
        await writeFile(wav, valid)
        assert.equal((await setup.request('wav')).wav.name, '录音.wav')
      }
      await setup.request('maker')
      assert.match((await setup.request('extract', '测试')).error, /WAV/)
      const badGuid = wave(1, 3, true)
      badGuid[59] = 0
      const badChunk = wave(1)
      badChunk.writeUInt32LE(badChunk.length, 40)
      for (const bad of [wave(1, 2), wave(1, 31), wave(1).subarray(0, -1), badGuid, badChunk]) {
        await writeFile(wav, bad)
        assert.match((await setup.request('wav')).error, /重新导出/)
      }
    })

    await t.test('rechecking maker dependencies preserves only the same recording in both modes', async () => {
      const standalone = createVoiceSetup(() => wav, new AbortController().signal, { makerOnly: true })
      for (const session of [setup, standalone]) {
        const bytes = wave(1)
        await writeFile(wav, bytes)
        assert.equal((await session.request('wav')).wav.name, '录音.wav')
        await rm(ort)
        try {
          for (const action of ['extract', 'wav', 'recheckMaker'])
            assert.ok((await session.request(action, action === 'extract' ? '测试' : undefined)).unavailable)
        } finally {
          await writeFile(ort, pe)
        }
        assert.deepEqual(await session.request('recheckMaker'), { prepared: false })
        assert.match((await session.request('extract', '测试')).error, /提取模型/)
        bytes[44] = 1 // Even another valid WAV with the same name and length needs fresh consent.
        await writeFile(wav, bytes)
        const changed = await session.request('recheckMaker')
        assert.equal(changed.prepared, false)
        assert.equal(changed.wav, null)
        assert.match(changed.error, /重新选择/)
        assert.match((await session.request('extract', '测试')).error, /WAV/)
        await session.request('wav')
        bytes[44] = 2
        await writeFile(wav, bytes)
        assert.equal((await session.request('extract', '测试')).wav, null)
        await session.request('wav')
        await rm(wav)
        assert.equal((await session.request('recheckMaker')).wav, null)
        await writeFile(wav, bytes)
        await session.request('wav')
        await rm(wav)
        await mkdir(wav)
        assert.equal((await session.request('extract', '测试')).wav, null)
        await rmdir(wav)
      }
    })

    await t.test('checks both targets before fetching and cleans up a wrong digest', async () => {
      const dir = join(data, 'frontend-onnx')
      const blocked = join(dir, 'speech_tokenizer_v3.int8.onnx')
      await mkdir(blocked, { recursive: true })
      assert.match((await setup.request('downloadTools')).error, /同名/)
      assert.equal(transfers, 0)
      await rmdir(blocked)
      assert.match((await setup.request('downloadTools')).error, /校验失败/)
      assert.equal(transfers, 1)
      assert.deepEqual(await readdir(dir), [])
    })

    await t.test('recovers from a bad manual CUDA choice on the next scan', async () => {
      const bundled = join(app, 'dependencies/cuda-12.8/bin')
      await mkdir(wrong)
      await mkdir(bundled, { recursive: true })
      for (const name of ['cudart64_12', 'cublas64_12', 'cublasLt64_12']) await writeFile(join(bundled, name + '.dll'), '')
      assert.equal((await setup.request('cuda')).checks.cuda.state, 'missing')
      assert.equal((await setup.request('scan')).checks.cuda.state, 'found')
    })

    await t.test('portable CUDA lookup rejects a parent junction before following it', async t => {
      const target = join(root, 'system')
      await mkdir(join(target, 'bin'), { recursive: true })
      try {
        await symlink(target, join(root, 'alias'), 'junction')
      } catch (error) {
        if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
        return t.skip('Windows denied fixture junction creation')
      }
      process.env.LIVE2D_CUDA_BIN = '  ' + join(root, 'alias/bin') + ' '
      assert.equal(findCudaDirectory(undefined, true).blocked, true)
      assert.equal(findCudaDirectory(undefined, false).directory, join(root, 'alias/bin'))
      const check = (await setup.request('scan')).checks.cuda
      assert.equal(check.state, 'attention')
      assert.match(check.detail, /LIVE2D_CUDA_BIN/)
      delete process.env.LIVE2D_CUDA_BIN
    })

    await t.test('shutdown detaches an unanswered picker and ignores late fulfillment', { timeout: 3000 }, async () => {
      const closing = new AbortController()
      let opened!: () => void, finish!: (path: string) => void
      const pending = new Promise<string>(resolve => { finish = resolve })
      const start = new Promise<void>(resolve => { opened = resolve })
      const session = createVoiceSetup(() => { opened(); return pending }, closing.signal)
      const result = session.request('model')
      await start
      closing.abort()
      await session.drain()
      assert.equal((await result).error, '操作已停止。')
      finish('ignored')
      assert.equal(session.busy, false)
    })

    await t.test('model import before or after setup preserves both choices and rejects concurrent edits', async () => {
      const source = join(root, 'avatar'), file = join(data, 'config.local.json')
      const lock = join(data, '.prepare-assets-lock')
      const { voiceSetupBase } = await import(pathToFileURL(join(app, 'desktop/setupCheck.mjs')).href)
      const make = () => createVoiceSetup(() => {}, new AbortController().signal)
      const modelUrl = '/models/avatar/a.model3.json'
      await mkdir(source)
      await writeFile(join(source, 'a.model3.json'), JSON.stringify({
        Version: 3, FileReferences: { Moc: 'a.moc3', Textures: ['a.png'] },
      }))
      await writeFile(join(source, 'a.moc3'), 'model')
      await writeFile(join(source, 'a.png'), 'texture')
      const importModel = () => runPrepareAssets(['--model-dir', source], { rootDir: data })
      await importModel()
      const original = await readFile(file, 'utf8')
      assert.equal(voiceSetupBase().modelUrl, modelUrl)
      assert.match((await setup.request('scan')).error, /不会覆盖/)
      for (const bad of ['{', '{}', '{"modelUrl":"/bad"}', JSON.stringify({ modelUrl, port: 17888 })]) {
        await writeFile(file, bad)
        assert.equal(voiceSetupBase(), undefined)
        assert.match((await make().request('scan')).error, /不会覆盖/)
      }
      await writeFile(file, original)
      await mkdir('.venv/Scripts', { recursive: true })
      await writeFile('.venv/Scripts/python.exe', '')
      for (const name of ['cosy-worker.exe', 'cosyvoice.dll', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu.dll', 'ggml-cuda.dll'])
        await writeFile(join(bin, name), '')
      const assets = join(data, 'assets/tts/cosy')
      await mkdir(assets, { recursive: true })
      const header = Buffer.alloc(160)
      header.write('GGUF')
      header.writeUInt32LE(3, 4)
      header.writeBigUInt64LE(4n, 8)
      header.writeBigUInt64LE(1n, 16)
      for (const name of ['CosyVoice3-2512_F16.gguf', 'reference.gguf']) await writeFile(join(assets, name), header)
      const processStub = await import(pathToFileURL(join(app, 'desktop/voiceProcess.mjs')).href)
      const { failWith } = processStub
      const choice = { device: null, mode: 'mandarin' }
      const stale = make()
      await stale.request('scan')
      await rm(omp)
      assert.equal((await stale.request('verify', choice)).checks.vc.state, 'missing')
      await writeFile(omp, pe)
      await stale.request('scan')
      assert.equal((await stale.request('verify', choice)).verified, 'test')
      await rm(omp)
      assert.equal((await stale.request('preview')).checks.vc.state, 'missing')
      await writeFile(omp, pe)
      assert.match((await stale.request('preview')).error, /请先检查/)
      assert.match((await stale.request('save', choice)).error, /请先完成/)
      assert.equal(await readFile(file, 'utf8'), original)
      const retry = make()
      await retry.request('scan')
      for (const [failure, message] of [['model', '语音权重'], ['voice', '参考音色'], ['worker', '语音引擎'],
        ['device', '播放设备'], ['timeout', '超时'], ['timer', '试听超时'], ['other', '播放不完整']]) {
        failWith(failure)
        await retry.request('verify', choice)
        assert.ok((await retry.request('preview')).error.includes(message))
        assert.match((await retry.request('save', choice)).error, /请先完成/)
      }
      failWith(undefined)
      const other = { device: null, mode: 'original' }
      for (const changed of [other, { ...choice, device: 2 }]) {
        await retry.request('verify', choice)
        assert.equal((await retry.request('preview')).played, true)
        assert.match((await retry.request('save', changed)).error, /请先完成/)
        assert.match((await retry.request('save', choice)).error, /请先完成/)
        assert.equal(await readFile(file, 'utf8'), original)
      }
      for (const first of ['model', 'voice']) {
        const selected = first === 'model' ? choice : other
        const wizard = make()
        await wizard.request('scan')
        assert.equal((await wizard.request('verify', selected)).verified, 'test')
        assert.equal((await wizard.request('preview')).played, true)
        if (first === 'model') {
          await mkdir(lock)
          assert.match((await wizard.request('save', selected)).error, /模型导入/)
          await rmdir(lock)
          const changed = JSON.stringify({ modelUrl: '/models/other/b.model3.json' })
          await writeFile(file, changed)
          assert.match((await wizard.request('save', selected)).error, /不会覆盖/)
          assert.equal(await readFile(file, 'utf8'), changed)
          await writeFile(file, original)
        }
        assert.equal((await wizard.request('save', selected)).saved, true)
        if (first === 'voice') await importModel()
        const saved = JSON.parse(await readFile(file, 'utf8'))
        assert.equal(saved.modelUrl, modelUrl)
        assert.equal(processStub.preview.text, voicePreviewText)
        assert.equal(processStub.preview.config.cosyPromptMode, selected.mode)
        assert.equal(saved.cosyPromptMode, selected.mode)
        assert.match(saved.cosyPrompt, /reference\.gguf$/)
        assert.equal(voiceSetupBase(), undefined)
        await rm(file)
      }
    })

    await t.test('a config created mid-session is preserved', async () => {
      const file = join(data, 'config.local.json')
      await writeFile(file, '{"port":17777}')
      assert.match((await setup.request('save', { device: null, mode: 'original' })).error, /不会覆盖/)
      assert.equal(await readFile(file, 'utf8'), '{"port":17777}')
    })
  } finally {
    process.chdir(cwd)
    process.execPath = exe
    if (electron === undefined) delete process.versions.electron
    else process.versions.electron = electron
    process.env = env
  }
})

test('voice job waits for exit and gives a failed process precedence over a broken input pipe', async () => {
  const options = { signal: new AbortController().signal, timeout: 10000, env: process.env }
  await assert.rejects(runVoiceProcess(process.execPath, ['-e', 'process.exit(4)'], options,
    { input: 'a'.repeat(1024 * 1024) }), { code: 4 })
  await assert.rejects(runVoiceProcess(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'],
    { ...options, timeout: 100 }), { name: 'TimeoutError' })
})

test('CLI preserves isolated desktop options and audit when starting a managed kernel', () => {
  const args = ['--config=isolated/a=b.json', '--runtime-dir=state dir', '--port=19888', '--manifest=files.json',
    '--token-file=custom.token', '--demo', '--demo-audit', '--plugins-config=plugins.json',
    '--danmaku-source=blivechat', '--blivechat-config=bridge.json']
  const desktop = parseDesktopArgs(desktopAppArgs(['electron', '--remote-debugging-port=18981', 'desktop/main.mjs', ...args]))
  assert.deepEqual(desktopAppArgs(['electron', '--config=isolated.json', 'desktop/main.mjs', '--demo']),
    ['--config=isolated.json', '--demo'])
  assert.equal(desktop.userDataDir, resolve('state dir', 'desktop-profile'))
  assert.equal(desktop.tokenFile, resolve('custom.token'))
  assert.equal(desktop.explicitPort, '19888')
  const kernel = parseLaunchArgs(buildManagedKernelArgs(desktop, Number(desktop.explicitPort)).slice(3))
  assert.equal(kernel.explicitPort, 19888)
  assert.equal(kernel.danmakuSource, 'blivechat')
  assert.deepEqual(kernel.options, parseLaunchArgs(['--managed', '--config', 'isolated/a=b.json', '--runtime-dir',
    'state dir', '--port', '19888', '--manifest', 'files.json', '--demo', '--demo-audit', '--plugins-config',
    'plugins.json', '--danmaku-source', 'blivechat', '--blivechat-config', 'bridge.json']).options)
  assert.equal(parseDesktopArgs(['--no-kernel', '--danmaku-source=blivechat']).noKernel, true)
  assert.throws(() => parseDesktopArgs(['--no-kernel', '--demo', '--demo-audit']), /--demo-audit/)
})

test('packaged desktop has no script operand and preserves split options for the managed kernel', () => {
  const args = ['--port', '19119', '--config', 'config dir/test.json', '--runtime-dir', 'state dir']
  const packaged = (...argv: string[]) => desktopAppArgs(['CueTori.exe', ...argv], true)
  assert.deepEqual(packaged(), [])
  assert.deepEqual(packaged(...args), args)
  assert.deepEqual(packaged('--disable-gpu', '--enable-logging=stderr', ...args), args)
  assert.deepEqual(packaged('--no-kernel'), ['--no-kernel'])
  assert.throws(() => parseDesktopArgs(packaged('--prot', '19119')), /Unknown option/)
  const cli = parseDesktopArgs(packaged(...args))
  const kernel = parseLaunchArgs(buildManagedKernelArgs(cli, Number(cli.explicitPort)).slice(3))
  assert.equal(kernel.explicitPort, 19119)
  assert.equal(kernel.options.get('--config'), 'config dir/test.json')
  assert.equal(kernel.options.get('--runtime-dir'), 'state dir')
})

test('CLI accepts known Electron switches only before the app entry', () => {
  const entry = 'desktop/main.mjs'
  const switches = ['--enable-logging', '--enable-logging=stderr', '--disable-logging',
    '--disable-features=HardwareMediaKeyHandling', '--enable-features=CanvasOopRasterization',
    '--inspect=127.0.0.1:0', '--inspect', '--inspect-brk=0']
  const desktop = (...args: string[]) => parseDesktopArgs(desktopAppArgs(['electron', ...args]))
  for (const script of [entry, '--app=' + entry]) {
    const args = desktop(...switches, '--require', 'a.cjs', '-r', 'b.cjs', '--config=isolated.json', script, '--demo')
    assert.equal(args.configPath, 'isolated.json')
    assert.ok(args.demo)
    assert.throws(() => desktop('--runtime-dri=bad', script), /Unknown option/)
    assert.throws(() => desktop('--enable-feature=typo', script), /Unknown option/)
    for (const flag of switches) assert.throws(() => desktop(script, flag), /Unknown option/)
  }
  assert.throws(() => desktop('--remote-debugging-port', '0', entry, '--demo'))
})

test('CLI port accepts decimal digits only, within the existing port range', () => {
  for (const token of ['0x2222', '1e3', '100.0', '+123', ' 123', '123 ', '0', '65536']) {
    assert.throws(() => parseLaunchArgs(['--port', token]), /port/u)
    assert.throws(() => parseDesktopArgs(['--port=' + token]), /port/u)
  }
  assert.equal(parseLaunchArgs(['--port=0001']).explicitPort, 1)
  assert.equal(parseLaunchArgs(['--port', '65535']).explicitPort, 65535)
})

test('CLI preserves replay and TTS destinations and rejects ambiguous startup arguments', () => {
  const replay = parseLaunchArgs(['--input=fixture.jsonl', '--speed=2', '--runtime-dir=isolated'])
  assert.equal(replay.options.get('--input'), 'fixture.jsonl')
  assert.equal(replay.speed, 2)
  assert.equal(parseLaunchArgs([]).options.size, 0)
  for (const args of [['--config='], ['--runtime-dir', '  '], ['--config=a', '--config', 'b'], ['--port=0'],
    ['--demo', '--demo'], ['--demo=false'], ['--demo-audit'], ['--runtime-dri=bad'], ['--config', '--demo']]) {
    assert.throws(() => parseLaunchArgs(args))
    assert.throws(() => parseDesktopArgs(args))
  }
  for (const args of [['--input='], ['--input=a', '--input', 'b'], ['--input=a', '--danmaku-source=web'],
    ['--input=a', '--record=b'], ['--speed=2'], ['--dev', '--manifest=files.json']])
    assert.throws(() => parseLaunchArgs(args))
  assert.deepEqual(parseSpeakArgs(['--text=--demo', '--config=isolated.json', '--out=a=b.pcm']),
    { text: '--demo', configPath: 'isolated.json', outPath: 'a=b.pcm' })
  assert.deepEqual(parseSpeakArgs(['--text', '测试', '--config', 'isolated.json', '--out', 'out.pcm']),
    { text: '测试', configPath: 'isolated.json', outPath: 'out.pcm' })
  for (const args of [['--out='], ['--config', '--out=x'], ['--out=a', '--out', 'b'], ['--ot=file.pcm']])
    assert.throws(() => parseSpeakArgs(['--text=x', ...args]))
})

test('P2-4 desktop forwards --port to managed kernel and loadConfig / server enforce --port override', async t => {
  const withPort = parseDesktopArgs(['--config', 'config.example.json', '--port', '19888', '--demo', '--manifest', 'files.json'])
  const argvWithPort = buildManagedKernelArgs(withPort, 19888)
  assert.equal(argvWithPort[argvWithPort.indexOf('--manifest') + 1], 'files.json')
  assert.throws(() => parseDesktopArgs(['--manifest', '--demo']), /--manifest/)
  assert.equal(parseDesktopArgs(['--manifest=build.json']).manifest, 'build.json')
  assert.throws(() => parseDesktopArgs(['--manifest=']), /--manifest/)
  assert.throws(() => parseDesktopArgs(['--manifest=a', '--manifest', 'b']), /--manifest/)
  assert.throws(() => parseDesktopArgs(['--manifest=a', '--no-kernel']), /--manifest/)
  const portFlag = argvWithPort.indexOf('--port')
  assert.ok(portFlag >= 0)
  assert.equal(argvWithPort[portFlag + 1], '19888')

  const withoutPort = parseDesktopArgs(['--config', 'config.example.json'])
  const argvWithoutPort = buildManagedKernelArgs(withoutPort, 8787)
  assert.equal(argvWithoutPort.includes('--port'), false)
  assert.equal(argvWithoutPort.includes('--manifest'), false)

  const dir = await mkdtemp(join(tmpdir(), 'vtuber-port-override-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cfgPath = join(dir, 'config.json')
  await writeFile(cfgPath, JSON.stringify({ port: 8787, blivechatPort: 12450 }))
  assert.equal((await loadConfig(cfgPath, 19888)).port, 19888)
  assert.equal((await loadConfig(cfgPath, 12450)).port, 12450)
  await assert.rejects(loadConfig(cfgPath, 12450, 'blivechat'), /cannot match/u)
  await writeFile(cfgPath, JSON.stringify({ port: 8787, blivechatPort: 12450, blivechatExecutable: 'fixture.exe' }))
  await assert.rejects(loadConfig(cfgPath, 12450), /cannot match/u)

  // Keep main's chdir inside the fixture so its dotenv lookup cannot reach the checkout.
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e',
    'process.chdir = () => {}; await import(process.argv[1])',
    new URL('../server/main.ts', import.meta.url).href, '--config', cfgPath, '--port', '12450'], {
    cwd: dir, windowsHide: true, timeout: 10000, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, VTUBER_EVENT_TOKENS: '', VTUBER_EVENT_TOKENS_V2: '', VTUBER_EVENT_SOURCES_V2: '' },
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
  const [code] = await once(child, 'close')
  assert.equal(code, 1)
  assert.ok(stderr.includes('Error: config.blivechatPort cannot match config.port'))
})

test('D1/D2 parseDesktopArgs isolates userData under --runtime-dir and rejects missing values', () => {
  const parsed = parseDesktopArgs(['--config', 'configs/c.json', '--runtime-dir', 'runtime/cosy-candidate', '--demo'])
  assert.equal(parsed.runtimeDir, 'runtime/cosy-candidate')
  assert.equal(parsed.userDataDir, resolve('runtime/cosy-candidate', 'desktop-profile'))
  assert.equal(parsed.demo, true)

  assert.throws(() => parseDesktopArgs(['--runtime-dir', '--demo']), /requires a value/u)
  assert.throws(() => parseDesktopArgs(['--config']), /requires a value/u)
})

test('CLI rejects missing path values from a foreign cwd before starting workers', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'vtuber-cli-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  for (const name of ['--config', '--runtime-dir', '--input', '--record', '--speed', '--danmaku-source', '--blivechat-config']) {
    const child = spawn(process.execPath, [
      '--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, resolve('server/main.ts'), name, '--demo',
    ], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
    const [code] = await once(child, 'exit')
    assert.equal(code, 1)
    assert.ok(stderr.includes(`${name} requires a value`), stderr)
  }
})
