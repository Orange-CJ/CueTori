// Run only a maintainer-approved, hash-pinned ZIP. Never launch from an existing installation.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { openPage } from './hardware-cdp.mjs'
import { portableVersion } from './portable-release.mjs'

const [zip, expected, ...extra] = process.argv.slice(2)
if (!zip || extra.length || !/^[0-9a-f]{64}$/iu.test(expected))
  throw Error('Usage: npm run release:smoke -- ZIP TRUSTED_SHA256')
if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Requires Windows x64')

const json = async path => JSON.parse(await readFile(path, 'utf8'))
const version = portableVersion(await json('package.json'), await json('package-lock.json'))
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim()
const system = join(process.env.SystemRoot, 'System32')
const parent = await realpath(tmpdir())
const scratch = await mkdtemp(join(parent, 'cuetori-'))
const home = join(scratch, '新用户')
const top = join(scratch, '中文 解压', 'CueTori')
const app = join(top, 'resources/app')
const exe = join(top, 'CueTori.exe')
const python = join(app, '.venv/Scripts/python.exe')
const runtime = join(top, 'data/runtime')
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|SystemDrive|WINDIR|COMSPEC|PATHEXT|ProgramData|ALLUSERSPROFILE|OS|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/iu.test(key))),
  USERPROFILE: home, APPDATA: join(home, 'Roaming'), LOCALAPPDATA: join(home, 'Local'),
  TEMP: join(home, 'Temp'), TMP: join(home, 'Temp'),
  PATH: system + ';' + process.env.SystemRoot, PYTHONDONTWRITEBYTECODE: '1',
}
const options = { cwd: app, env, windowsHide: true, timeout: 30000, encoding: 'utf8' }

async function extract() {
  const copy = join(scratch, '完整便携包.zip')
  await copyFile(resolve(zip), copy)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(copy)) hash.update(chunk)
  assert.equal(hash.digest('hex'), expected.toLowerCase(), 'Untrusted ZIP digest')
  for (const path of [env.APPDATA, env.LOCALAPPDATA, env.TEMP]) await mkdir(path, { recursive: true })
  execFileSync(join(system, 'WindowsPowerShell/v1.0/powershell.exe'), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $env:ARCHIVE -DestinationPath $env:OUTPUT",
  ], { windowsHide: true, timeout: 120000, cwd: scratch, env: { ...env, ARCHIVE: copy, OUTPUT: dirname(top) } })
  const pkg = await json(join(app, 'package.json'))
  assert.equal(pkg.version, version)
  assert.equal(pkg.revision, revision, 'Test the same checkout that built the ZIP')
  assert.equal(pkg.main, 'desktop/main.mjs')
  assert.deepEqual(await readdir(join(top, 'data')), ['config.example.json'])
}

function checkComponents() {
  const audio = JSON.parse(execFileSync(python, ['-I', '-B', '-c', [
    'import json, sys, numpy, blivedm, sounddevice as sd',
    'wasapi = any(api["name"] == "Windows WASAPI" for api in sd.query_hostapis())',
    'print(json.dumps(dict(python=sys.version.split()[0], wasapi=wasapi)))',
  ].join('\n')], options))
  // Change SystemRoot only inside this disposable Node process, after the real check.
  const probe = `
    import assert from 'node:assert/strict'
    import { join } from 'node:path'
    import { StreamRecap } from './server/StreamRecap.ts'
    import { checkSetup, checkVcRuntime } from './desktop/setupCheck.mjs'
    import { createVoiceSetup } from './desktop/voiceSetup.mjs'
    const dir = process.env.TEMP
    const recap = new StreamRecap()
    await recap.open(dir, false)
    assert.ok(await recap.command({ action: 'start', id: null }))
    await recap.close()
    const restored = new StreamRecap()
    await restored.open(dir, false)
    assert.equal(restored.page().sessions[0].status, 'exit')
    await restored.close()
    const inspect = async () => {
      const checks = await checkSetup()
      const state = id => checks.find(row => row.id === id).state
      for (const id of ['worker', 'python']) assert.equal(state(id), 'found')
      for (const id of ['config', 'model', 'voice', 'cuda']) assert.equal(state(id), 'missing')
      const tool = await checkVcRuntime('build/cosy-native/bin/cuetori-extract.exe', 'extract')
      return { worker: state('vc'), extract: tool.state }
    }
    const host = await inspect()
    const windows = process.env.SystemRoot
    process.env.SystemRoot = join(dir, 'empty-windows')
    const missing = await inspect()
    assert.deepEqual(missing, { worker: 'missing', extract: 'missing' })
    const unexpected = () => assert.fail('No downloads or pickers allowed')
    const maker = createVoiceSetup(unexpected, new AbortController().signal, { makerOnly: true, fetchModel: unexpected })
    for (const action of ['maker', 'downloadTools', 'wav']) {
      const response = await maker.request(action)
      assert.ok(response.vcHelp && response.unavailable && !response.prepared)
      assert.match(response.error, /msvcp140[.]dll.*X64/)
    }
    process.env.SystemRoot = windows
    assert.deepEqual(await inspect(), host)
    console.log(JSON.stringify({ host, simulatedMissing: missing, rechecked: true }))`
  const vc = JSON.parse(execFileSync(exe, ['--import', 'tsx', '--input-type=module', '--eval', probe],
    { ...options, env: { ...env, ELECTRON_RUN_AS_NODE: '1' } }))
  return { audio, vc, recap: 'reloaded' }
}

async function desktop(mode, { audio, vc: { host } }) {
  // The shipped supervisor's kill-on-close job covers Electron and all its descendants.
  const args = mode === 'maker' ? ['--make-voice'] : []
  const child = spawn(python, ['-I', '-S', join(app, 'workers/plugin-job.py'), exe, '--remote-debugging-port=0', ...args],
    { cwd: top, env, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore', 'pipe'] })
  const done = once(child, 'close')
  let page
  const until = async (label, check) => {
    const deadline = Date.now() + 25000
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) throw Error('Early exit during ' + label)
      const result = await check()
      if (result) return result
      await delay(100)
    }
    throw Error('Timed out during ' + label)
  }
  try {
    await once(child, 'spawn')
    const url = pathToFileURL(join(app, 'web/dist/rehearsal.html')).href
    const target = await until(mode + ' window', async () => {
      const file = join(runtime, 'rehearsal-profile/DevToolsActivePort')
      const text = await readFile(file, 'utf8').catch(err => { if (err.code !== 'ENOENT') throw err })
      if (!text) return
      const port = Number(text.split('\n')[0])
      if (!Number.isInteger(port) || port < 1 || port > 65535) return
      const origin = '127.0.0.1:' + port
      const res = await fetch('http://' + origin + '/json/list', { redirect: 'error', signal: AbortSignal.timeout(2000) })
        .catch(err => { if (err.cause?.code !== 'ECONNREFUSED') throw err })
      if (res?.ok) return (await res.json()).find(p => p.type === 'page' && p.url === url &&
        p.webSocketDebuggerUrl?.startsWith('ws://' + origin + '/devtools/page/'))
    })
    page = await openPage(target)
    const evaluate = async expression => {
      const result = await page.command('Runtime.evaluate', { expression, returnByValue: true })
      assert.ok(!result.exceptionDetails, expression)
      return result.result.value
    }
    const see = expression => until(expression, () => evaluate(expression))
    await see("!!document.querySelector('.audio select')")
    assert.equal(await evaluate("document.querySelector('.audio select').value"), 'silent')
    assert.equal(await evaluate('typeof window.rehearsal.setup'), 'function')
    assert.equal(await evaluate('!!window.rehearsal.makerOnly'), mode === 'maker')
    assert.equal(await evaluate('!!window.rehearsal.studio'), mode === 'first')
    if (mode === 'first') {
      await evaluate("document.querySelector('.chat button').click()")
      await see(`document.querySelector('.status').dataset.phase === 'reply' && !!document.querySelector('.caption span')?.innerText`)
      await evaluate("document.querySelector('.transport .stop').click()")
      await see("document.querySelector('.status').dataset.phase === 'stopped'")
      await evaluate("document.querySelector('.actions button').click()")
      await see("!!document.querySelector('dialog li[data-component=vc][data-check]')")
      const rows = await evaluate(`Object.fromEntries([...document.querySelectorAll('dialog li')].map(li =>
        [li.dataset.component, li.dataset.check]))`)
      assert.deepEqual(rows, { python: audio.wasapi ? 'found' : 'attention', worker: 'found', vc: host.worker, cuda: 'missing' })
      assert.ok(await evaluate("document.querySelector('li[data-component=cuda]').innerText.includes('前往 NVIDIA 下载')"))
      assert.ok(await evaluate("document.querySelector('dialog footer .primary').disabled"))
    } else {
      await see("!!document.querySelector('.voice-maker .model-actions button:not(:disabled)')")
      assert.equal(await evaluate("document.querySelector('.wav-picker button').disabled"), host.extract !== 'found')
      assert.equal(await evaluate("document.querySelector('dialog').innerText.includes('下载模型')"), host.extract === 'found')
    }
    assert.equal(await evaluate("document.querySelector('dialog').innerText.includes('前往微软下载页')"),
      (mode === 'first' ? host.worker : host.extract) !== 'found')
    await page.command('Page.close')
    const [code] = await Promise.race([done, delay(12000, [], { ref: false })])
    assert.equal(code, 0, 'Desktop failed to exit cleanly')
  } finally {
    page?.close()
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await done
  }
}

let result
try {
  await extract()
  result = checkComponents()
  for (const mode of ['first', 'maker']) await desktop(mode, result)
  assert.deepEqual((await readdir(join(top, 'data'))).sort(), ['config.example.json', 'runtime'])
  assert.deepEqual(await readdir(runtime), ['rehearsal-profile'])
} finally {
  if (dirname(scratch) !== parent || await realpath(scratch) !== scratch) throw Error('Temporary directory changed')
  await rm(scratch, { recursive: true, maxRetries: 5 })
}
console.log(JSON.stringify({ version, revision, sha256: expected.toLowerCase(), ...result,
  silentReply: true, interrupted: true, firstVisit: true, maker: true, status: 'PASS' }))
