import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { Payload, ServerPayloads } from '../contracts/index'
import { ContextManager } from '../server/ContextManager'
import { CosyEngine } from '../server/CosyEngine'
import { SpeechJob } from '../server/types'
import { DeviceSink } from '../server/DeviceSink'
import { Metrics } from '../server/Metrics'
import { TTSPipeline } from '../server/TTSPipeline'
import { TurnRuntime } from '../server/TurnRuntime'
import { baseSettings, makeDummyConfig, waitForWorker } from './fixtures'
import { fixtureDir } from './fixtures/workspace'

async function cosyFixture(t: TestContext, script: string, timeouts: { readyMs: number; progressMs: number; writeMs?: number; cancelMs?: number }) {
  const dir = await fixtureDir(t)
  const workerScript = join(dir, 'fake-cosy.mjs')
  await writeFile(workerScript, script)
  const config = makeDummyConfig({
    ttsModel: workerScript,
    ttsSha256: createHash('sha256').update(script).digest('hex'),
    cosyPrompt: join(dir, 'first-spawn'),
    ttsPlaybackMode: 'stream',
  })
  const metrics = new Metrics()
  const observed = new EventEmitter()
  const engine = new CosyEngine(config, metrics, raw => observed.emit(`worker:${raw.type}`, raw), timeouts)
  t.after(() => engine.close())
  const workerEvent = (type: string) => waitForWorker(once(observed, `worker:${type}`, { signal: t.signal }), 4000)
  return { config, metrics, engine, workerEvent, observed, dir }
}

test('Mandarin guidance only changes synth instructions for the base voice', async t => {
  const { engine, config, workerEvent, dir } = await cosyFixture(t, `
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const send = x => console.log(JSON.stringify(x))
send({type:'ready',sampleRate:24000,channels:1})
for await (const line of createInterface({input:process.stdin})) {
  const {type,id,index} = JSON.parse(line)
  if (type !== 'synth') continue
  appendFileSync(process.argv[2], line + '\\n')
  send({type:'pcm',id,index,sampleCount:32,data:Buffer.alloc(128).toString('base64')})
  send({type:'end',id,index,samples:32,activeGenerationMs:1})
}`, { readyMs: 3000, progressMs: 3000 })
  config.cosyVoices = [{ id: 'alt', prompt: 'alt.gguf', instruction: '自然',
    emotions: { happy: { prompt: 'happy.gguf', instruction: '开心' } } }]
  const ready = workerEvent('ready')
  await engine.start()
  await ready
  async function speak(id: string, voice: string, emotion: 'happy' | 'neutral' = 'neutral') {
    const job = SpeechJob.prepare(engine, { id, index: 0, text: '你好。', emotion }, voice)
    for await (const _ of engine.synthesize(job, t.signal)) { /* drain */ }
  }
  await speak('legacy', config.voiceId)
  config.cosyPromptMode = 'mandarin'
  await speak('base', config.voiceId, 'happy')
  await speak('alt', 'alt')
  await speak('happy', 'alt', 'happy')
  await speak('unknown', 'other')
  config.cosyPromptMode = 'original'
  await speak('original', config.voiceId)
  const log = await readFile(join(dir, 'first-spawn'), 'utf8')
  assert.deepEqual(log.trim().split('\n').map(line => {
    const { id, promptPath, instruction } = JSON.parse(line)
    return [id, promptPath, instruction]
  }), [
    ['legacy', undefined, undefined],
    ['base', undefined, '请用清晰标准的普通话自然聊天，咬字清楚，语气轻松连贯。'],
    ['alt', 'alt.gguf', '自然'], ['happy', 'happy.gguf', '开心'],
    ['unknown', undefined, undefined], ['original', undefined, undefined],
  ])
})

test('Cosy guards a sudden slowdown without learning a short final group or reducing the last interval', async t => {
  const script = `
import { createInterface } from 'node:readline'
const send = x => console.log(JSON.stringify(x))
send({type:'ready',sampleRate:24000,channels:1})
for await (const line of createInterface({input:process.stdin})) {
  const {type,id,index} = JSON.parse(line)
  if (type !== 'synth') continue
  const times = id.split(',').map(Number)
  for (const elapsed of times) {
    send({type:'callback',id,index,samples:32,elapsed})
    send({type:'pcm',id,index,sampleCount:32,data:Buffer.alloc(128).toString('base64')})
  }
  send({type:'end',id,index,samples:32*times.length,activeGenerationMs:times.at(-1)})
}`
  const { engine, observed, workerEvent } = await cosyFixture(t, script, { readyMs: 3000, progressMs: 3000 })
  const ready = workerEvent('ready')
  await engine.start()
  await ready
  let now = 0, start = 0
  t.mock.method(performance, 'now', () => now)
  observed.on('worker:callback', e => { now = start + e.elapsed })
  const estimates: (typeof engine.firstGroupTiming)[] = []
  observed.on('worker:pcm', () => estimates.push(engine.firstGroupTiming))
  async function opener(id: string) {
    start = now
    estimates.length = 0
    const sentence = { id, index: 0, text: '好。', emotion: 'neutral' as const }
    for await (const _chunk of engine.synthesize(SpeechJob.prepare(engine, sentence), new AbortController().signal)) { /* drain */ }
    return estimates[0]
  }
  assert.deepEqual(await opener('550,1175,1860'), { generationMs: 550, projectedIntervalMs: undefined })
  assert.deepEqual(await opener('660,930'), { generationMs: 660, projectedIntervalMs: 750 }) // 625 ms × 1.2
  assert.equal(engine.firstGroupIntervalMs, 625) // ignore the short 270 ms interval
  await opener('500,1230,2000')
  assert.equal((await opener('450,800'))?.projectedIntervalMs, 657)
  assert.equal(engine.firstGroupIntervalMs, 730)
})

test('B01/B02 original PCM-then-error and silent worker scenarios report failure and recover', async t => {
  const script = `
import { createInterface } from 'node:readline'
console.log(JSON.stringify({type:'ready', sampleRate:24000, channels:1}))
for await (const line of createInterface({input:process.stdin})) {
  const {type,id,index} = JSON.parse(line)
  if (type === 'synth' && (id === 'partial' || id === 'recovered')) {
    const samples = Buffer.alloc(32 * 4)
    console.log(JSON.stringify({type:'pcm',id,index,sampleCount:32,data:samples.toString('base64')}))
    if (id === 'partial') console.log(JSON.stringify({type:'error',id,index,message:'synthetic error after PCM'}))
    else console.log(JSON.stringify({type:'end',id,index,samples:32,activeGenerationMs:10}))
  }
  if (type === 'synth' && id === 'stall') console.log(JSON.stringify({type:'callback',id,index,samples:32}))
}`
  const { config, engine, metrics, workerEvent, dir } = await cosyFixture(t, script, { readyMs: 3000, progressMs: 500 })
  const ready = workerEvent('ready')
  await engine.start()
  await ready
  const originalPid = engine.pid
  const published: Payload<ServerPayloads>[] = []
  const cutoffIds: string[] = []
  let pcm = 0
  const coordinator = new TurnRuntime({
    config, metrics, tts: engine, runtimeDirectory: dir, context: new ContextManager(async () => ''),
    voices: ['bench'], initialSettings: baseSettings, initialStageState: {},
    device: { ready: true, pid: 0, filler: () => false, submit: async chunk => { pcm += chunk.samples.length }, end: async () => {}, cutoff: async id => { cutoffIds.push(id) } },
    shutdownSignal: new AbortController().signal, observe: () => {}, auditDirectory: null,
  })
  coordinator.attach({ publish: event => published.push(event), updateSettings() {}, updateStageState() {} })
  try {
    assert.equal(await coordinator.playLocal('partial', '台词。', 'bench', 'neutral'), false)
    assert.equal(metrics.faults.has('tts_sentence'), true)
    assert.equal(pcm, 40)
    assert.deepEqual(published.flatMap(event => event.type === 'speak_done' && event.id === 'partial' ? [event.ok] : []), [false])
    assert.equal(await coordinator.playLocal('recovered', '下一句。', 'bench', 'neutral'), true)
    assert.equal(pcm, 104)
    assert.equal(metrics.health().faults.includes('tts_sentence'), false)
    assert.equal(metrics.health().status, 'ready')
    assert.equal(metrics.counters.get('tts_sentence'), 1)
    t.diagnostic('B13: successful next playback cleared the active sentence fault; the counter stayed at 1')
    t.diagnostic('B02: 40 partial PCM samples, speak_done.ok=false; the next synthesis succeeded on the same worker')

    const started = workerEvent('callback')
    const replacement = workerEvent('ready')
    const failed = assert.rejects(coordinator.playLocal('stall', '台词。', 'bench', 'neutral'), /progress timeout/u)
    await started
    await coordinator.handleCommand({ type: 'PREVIEW', requestId: 'while-stalled', voice: 'bench' })
    assert.ok(published.some(event => event.type === 'ack' && event.requestId === 'while-stalled' && !event.ok))
    await failed
    assert.deepEqual(cutoffIds, ['stall'])
    assert.deepEqual(published.flatMap(event => event.type === 'speak_done' && event.id === 'stall' ? [[event.ok, event.cancelled]] : []), [[false, false]])
    await replacement
    assert.notEqual(engine.pid, originalPid)
    assert.equal(await coordinator.playLocal('recovered', '下一句。', 'bench', 'neutral'), true)
    t.diagnostic('B01: silent turn cut off once and exited automatically; replacement worker completed the next turn')
  } finally {
    coordinator.close()
  }
})

test('single-shot speech reports the first worker exit without waiting for live recovery', async t => {
  const dir = await fixtureDir(t)
  const ttsModel = join(dir, '模拟工作进程.mjs')
  const path = join(dir, 'config.json')
  const out = join(dir, 'retry.pcm')
  const script = 'process.exit(Number(process.argv[2]))'
  await writeFile(ttsModel, script)
  for (const [code, failure] of [[10, 'model'], [11, 'voice'], [1, 'worker']] as const) {
    await writeFile(path, JSON.stringify({
      ttsExecutable: process.execPath, ttsModel, ttsSha256: createHash('sha256').update(script).digest('hex'),
      cosyPrompt: String(code),
    }))
    await assert.rejects(promisify(execFile)(process.execPath, [
      '--import', 'tsx', 'tools/speak.ts', '--config', path, '--text', '测试', '--out', out,
    ], { timeout: 15000, windowsHide: true }), (err: { code: number; stdout: string }) => {
      assert.equal(err.code, 2)
      assert.deepEqual(JSON.parse(err.stdout), { case: 'tts-speak', status: 'INCOMPLETE', failure })
      return true
    })
    await assert.rejects(readFile(out), { code: 'ENOENT' })
  }
})

test('file synthesis creates output only for PCM and never overwrites another writer', async t => {
  const dir = await fixtureDir(t)
  const out = join(dir, '输出.pcm')
  const path = join(dir, 'config.json')
  const ttsModel = join(dir, 'worker.mjs')
  const script = `
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const send = frame => console.log(JSON.stringify(frame))
send({type:'ready',sampleRate:24000,channels:1})
for await (const line of createInterface({input:process.stdin})) {
  const {type,id,index} = JSON.parse(line)
  if (type !== 'synth') continue
  if (process.argv[2] === 'empty') {
    send({type:'end',id,index,samples:0,activeGenerationMs:10})
    continue
  }
  if (process.argv[2] !== 'ok') writeFileSync(process.argv[2], 'other', {flag:'wx'})
  for (const level of [0.1, -0.1]) {
    const data = Buffer.from(new Float32Array(32).fill(level).buffer).toString('base64')
    send({type:'pcm',id,index,sampleCount:32,data})
  }
  send({type:'end',id,index,samples:64,activeGenerationMs:10})
}`
  await writeFile(ttsModel, script)
  async function run(cosyPrompt: string, target = out) {
    await writeFile(path, JSON.stringify({
      ttsExecutable: process.execPath, ttsModel, ttsSha256: createHash('sha256').update(script).digest('hex'), cosyPrompt,
    }))
    return promisify(execFile)(process.execPath,
      ['--import', 'tsx', 'tools/speak.ts', '--config', path, '--text', '测试', '--out', target],
      { timeout: 15000, windowsHide: true })
  }
  await assert.rejects(run('empty', join(dir, 'missing', 'out.pcm')), /ENOENT/)
  await assert.rejects(run('empty', join(ttsModel, 'out.pcm')), /ENOTDIR/)
  await assert.rejects(run('empty'), (err: { code: number; stdout: string }) => {
    assert.equal(err.code, 2)
    assert.equal(JSON.parse(err.stdout).evidence, null)
    return true
  })
  await assert.rejects(readFile(out), { code: 'ENOENT' })
  const report = JSON.parse((await run('ok')).stdout)
  assert.equal(report.status, 'COMPLETED')
  assert.equal(report.evidence, out)
  assert.equal(report.observed.samples, 128)
  const pcm = await readFile(out)
  assert.equal(pcm.length, 128 * 4)
  assert.ok(pcm.readFloatLE(32 * 4) > 0)
  assert.ok(pcm.readFloatLE(96 * 4) < 0)
  await assert.rejects(run('empty'), /EEXIST/)
  assert.deepEqual(await readFile(out), pcm)
  await rm(out)
  await assert.rejects(run(out), /EEXIST/)
  assert.equal(await readFile(out, 'utf8'), 'other')
})

test('a startup load error is observable and the live worker still restarts', async t => {
  const script = `
import { existsSync, writeFileSync } from 'node:fs'
if (!existsSync(process.argv[2])) {
  writeFileSync(process.argv[2], 'once')
  process.exit(11)
}
console.log(JSON.stringify({type:'ready',sampleRate:24000,channels:1}))
process.stdin.resume()
`
  const { engine, workerEvent } = await cosyFixture(t, script, { readyMs: 3000, progressMs: 3000 })
  const exited = workerEvent('worker_exit')
  const ready = workerEvent('ready')
  await engine.start()
  assert.equal((await exited)[0].code, 11)
  await ready
  assert.equal(engine.restarts, 1)
  assert.equal(engine.ready, true)
})

test('B01 restarts a worker that never sends ready', async t => {
  const script = `
import { existsSync, writeFileSync } from 'node:fs'
if (existsSync(process.argv[2])) console.log(JSON.stringify({type:'ready',sampleRate:24000,channels:1}))
else writeFileSync(process.argv[2], String(process.pid))
process.stdin.resume()
`
  const { dir, engine, metrics, workerEvent } = await cosyFixture(t, script, { readyMs: 500, progressMs: 500 })
  await metrics.recap.open(dir, false)
  await metrics.recap.command({ action: 'start', id: null })
  const ready = workerEvent('ready')
  const exited = workerEvent('worker_exit')
  await engine.start()
  const originalPid = engine.pid
  assert.equal(engine.ready, false)
  assert.equal((await exited)[0].readyTimedOut, true)
  await ready
  assert.notEqual(engine.pid, originalPid)
  assert.equal(engine.ready, true)
  assert.equal(metrics.faults.has('tts_exit'), false)
  await metrics.recap.close()
  assert.equal(metrics.recap.page().sessions[0].counts.ttsExit, 1)
  assert.equal(await readFile(join(dir, 'first-spawn'), 'utf8'), String(originalPid))
})

test('B01 pauses the watchdog on exhausted native credits and resumes it after consumption', async t => {
  const script = `
import { createInterface } from 'node:readline'
const send = e => console.log(JSON.stringify(e))
send({type:'ready',sampleRate:24000,channels:1})
let credits, left, message
for await (const line of createInterface({input:process.stdin})) {
  const {type,id,index} = JSON.parse(line)
  if (type === 'cancel') {
    setTimeout(() => send({type:'end',id,index,cancelled:true}), 550)
    continue
  }
  if (type === 'synth') { credits = 4; left = id.startsWith('tail-stall') ? 1 : 8; message = {id,index} }
  else credits++
  while (left > 0 && credits > 0) {
    left--; credits--
    const sampleCount = id === 'tiny' ? 2 : 32
    send({type:'pcm',...message,sampleCount,data:Buffer.alloc(sampleCount * 4).toString('base64')})
    if (left === 0 && !id.startsWith('tail-stall')) send({type:'end',...message,samples:sampleCount * 8,activeGenerationMs:10})
  }
}`
  const { engine, workerEvent } = await cosyFixture(t, script, { readyMs: 3000, progressMs: 350 })
  const ready = workerEvent('ready')
  await engine.start()
  await ready
  const originalPid = engine.pid
  const sentence = (id: string) => ({ id, index: 0, text: '台词。', emotion: 'neutral' as const })
  const collect = async (id: string) => {
    let total = 0
    for await (const chunk of engine.synthesize(SpeechJob.prepare(engine, sentence(id)), new AbortController().signal)) total += chunk.samples.length
    return total
  }
  const source = engine.synthesize(SpeechJob.prepare(engine, sentence('backpressure')), new AbortController().signal)
  const first = await source.next()
  assert.equal(first.done, false)
  await delay(800)
  assert.equal(engine.pid, originalPid)
  let total = first.value.samples.length
  for await (const chunk of source) total += chunk.samples.length
  assert.equal(total, 512)
  assert.equal(await collect('tiny'), 32)

  const abort = new AbortController()
  const cancelled = engine.synthesize(SpeechJob.prepare(engine, sentence('tail-stall')), abort.signal)
  assert.equal((await cancelled.next()).done, false)
  abort.abort()
  assert.equal((await cancelled.next()).done, true)
  await delay(500)
  assert.equal(engine.pid, originalPid)
  await assert.rejects(collect('tail-stall-next'), /progress timeout/u)
})

test('Cosy cancellation during a blocked stdin write settles and replaces the stalled worker', async t => {
  const { engine, workerEvent } = await cosyFixture(t, `
import { existsSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const send = e => console.log(JSON.stringify(e))
send({type:'ready',sampleRate:24000,channels:1})
if (!existsSync(process.argv[2])) {
  writeFileSync(process.argv[2], 'paused')
  setTimeout(() => process.stdin.resume(), 1500)
} else {
  for await (const line of createInterface({input:process.stdin})) {
    const {type,id,index} = JSON.parse(line)
    if (type !== 'synth') continue
    send({type:'pcm',id,index,sampleCount:32,data:Buffer.alloc(128).toString('base64')})
    send({type:'end',id,index,samples:32,activeGenerationMs:10})
  }
}`, { readyMs: 3000, progressMs: 1500, writeMs: 200 })
  const ready = workerEvent('ready')
  await engine.start()
  await ready
  const pid = engine.pid
  const abort = new AbortController()
  const sentence = { id: 'next', index: 0, text: '测试。', emotion: 'neutral' as const }
  // Saturate the paused reader with individually valid frames. A single 1 MiB
  // synth command would be rejected before reaching the pipe.
  const stdin = engine['worker']!.child.stdin
  const credit = JSON.stringify({ type: 'credit', id: 'previous', index: 0 }) + '\n'
  assert.equal(stdin.write(credit.repeat(32768)), false)
  const pending = engine.synthesize(SpeechJob.prepare(engine, { ...sentence, id: 'blocked' }), abort.signal).next()
  const replacement = workerEvent('ready')
  abort.abort()
  assert.equal((await pending).done, true)
  assert.equal(engine.ready, false)
  await replacement
  assert.notEqual(engine.pid, pid)
  let samples = 0
  for await (const chunk of engine.synthesize(SpeechJob.prepare(engine, sentence), new AbortController().signal)) samples += chunk.samples.length
  assert.equal(samples, 64)
})

const sentenceFor = (id: string) => ({ id, index: 0, text: '测试。', emotion: 'neutral' as const })
const flowWorker = `
import { createInterface } from 'node:readline'
const send = e => console.log(JSON.stringify(e))
send({type:'ready',sampleRate:24000,channels:1})
let cancelling = false
for await (const line of createInterface({input:process.stdin})) {
  const {type,id,index} = JSON.parse(line)
  const pcm = {type:'pcm',id,index,sampleCount:32,data:Buffer.alloc(128).toString('base64')}
  const end = {type:'end',id,index,samples:32,activeGenerationMs:10}
  if (type === 'synth') {
    if (cancelling) throw Error('synth before cancellation settled')
    if (id === 'callbacks') {
      const noise = setInterval(() => send({type:'callback',id,index,samples:32}), 30)
      process.stdin.once('end', () => clearInterval(noise))
      continue
    }
    send(pcm)
    if (id === 'queued') { send(pcm); send(pcm); send(pcm); send({type:'full'}) }
    if (id === 'ended') send(end)
    if (id === 'bad-end') send({...end,samples:999})
  } else if (type === 'flush') {
    send(end)
    send({type:'flushed'})
  } else if (type === 'cancel') {
    cancelling = true
    send({type:'cancelling'})
    if (id !== 'stuck') setTimeout(() => {
      send(pcm)
      send({...end,cancelled:true})
      cancelling = false
    }, 150)
  } else if (type === 'credit' && id === 'next') send(end)
}`

async function startFlowWorker(t: TestContext) {
  const fixture = await cosyFixture(t, flowWorker, { readyMs: 3000, progressMs: 400, cancelMs: 800 })
  const ready = fixture.workerEvent('ready')
  await fixture.engine.start()
  await ready
  return fixture
}

test('GPU notifications cannot dispatch a cancelled job or strand a pending successor', { timeout: 5000 }, async t => {
  const { engine, workerEvent } = await startFlowWorker(t)
  const logs = t.mock.method(console, 'error', () => {})
  const send = t.mock.method(engine['worker']!, 'send')
  const first = new AbortController()
  engine.onGpuBusy = busy => {
    if (busy) first.abort()
    else throw Error('busy observer')
  }
  const run = (id: string, signal: AbortSignal) => engine.synthesize(SpeechJob.prepare(engine, sentenceFor(id)), signal)
  assert.equal((await run('before-write', first.signal).next()).done, true)
  assert.equal(send.mock.callCount(), 0)

  const previous = new AbortController()
  const active = run('old', previous.signal)
  await active.next()
  const cancelling = workerEvent('cancelling')
  previous.abort()
  await cancelling
  let samples = 0
  for await (const chunk of run('next', t.signal)) samples += chunk.samples.length
  assert.equal(samples, 64)
  assert.equal((await active.next()).done, true)
  assert.ok(logs.mock.calls.some(c => c.arguments[0] === 'tts.gpuBusy'))
})

test('Cosy rejects overlapping consumers and close discards queued PCM synchronously', async t => {
  const { engine, workerEvent } = await startFlowWorker(t)
  const full = workerEvent('full')
  const failures: string[] = []
  const queued = engine.synthesize(SpeechJob.prepare(engine, sentenceFor('queued')), new AbortController().signal, f => failures.push(f))
  assert.equal((await queued.next()).value.samples.length, 40)
  await full
  await assert.rejects(engine.synthesize(SpeechJob.prepare(engine, sentenceFor('overlap')), new AbortController().signal).next(), /busy/u)
  const closing = engine.close()
  assert.equal(engine.ready, false)
  assert.equal((await queued.next()).done, true)
  await closing
  assert.deepEqual(failures, ['partial'])
})

for (const reason of ['abort', 'abort-during-end', 'abort-after-end', 'exit']) {
  test(`a suspended Cosy iterator cannot detach its successor after ${reason}`, { timeout: 6000 }, async t => {
    const { engine, workerEvent } = await startFlowWorker(t)
    const old = new AbortController()
    const sentence = sentenceFor('old')
    const first = engine.synthesize(SpeechJob.prepare(engine, sentence), old.signal)
    assert.equal((await first.next()).done, false)
    const pid = engine.pid
    if (reason === 'exit') {
      const ready = workerEvent('ready')
      engine['worker']!.child.kill()
      await ready
      assert.notEqual(engine.pid, pid)
    } else if (reason.includes('end')) {
      // Only release end once the iterator is suspended at its first PCM yield.
      const flushed = workerEvent('flushed')
      if (reason === 'abort-during-end') void workerEvent('end').then(() => old.abort())
      await engine['worker']!.send({ type: 'flush', id: sentence.id, index: sentence.index })
      await flushed
      if (reason === 'abort-after-end') old.abort()
      assert.equal(old.signal.aborted, true)
    } else {
      const cancelling = workerEvent('cancelling')
      old.abort()
      await cancelling
    }
    const currentPid = engine.pid
    const next = engine.synthesize(SpeechJob.prepare(engine, sentenceFor('next')), new AbortController().signal)
    assert.equal((await next.next()).value.samples.length, 40)
    if (reason === 'exit') await assert.rejects(first.next(), /exit=/u)
    else assert.equal((await first.next()).done, true)
    assert.equal((await next.next()).value.samples.length, 24)
    assert.equal((await next.next()).done, true)
    assert.equal(engine.pid, currentPid)
    if (reason === 'abort') assert.equal(engine.pid, pid)
  })
}

test('a stuck Cosy cancel expires independently and a waiting sentence can itself be aborted', async t => {
  const { engine, workerEvent } = await startFlowWorker(t)
  const pid = engine.pid
  const first = engine.synthesize(SpeechJob.prepare(engine, sentenceFor('stuck')), new AbortController().signal)
  assert.equal((await first.next()).done, false)
  const cancelling = workerEvent('cancelling')
  const ready = workerEvent('ready')
  await first.return(undefined)
  await cancelling
  const waiting = new AbortController()
  const skipped = engine.synthesize(SpeechJob.prepare(engine, sentenceFor('skip')), waiting.signal).next()
  waiting.abort()
  assert.equal((await skipped).done, true)
  await ready
  assert.notEqual(engine.pid, pid)
  let samples = 0
  for await (const chunk of engine.synthesize(SpeechJob.prepare(engine, sentenceFor('next')), new AbortController().signal)) samples += chunk.samples.length
  assert.equal(samples, 64)
})

test('synchronous close on GPU busy reports the pending sentence without dispatch', async t => {
  const { engine } = await startFlowWorker(t)
  const send = t.mock.method(engine['worker']!, 'send')
  const failures: string[] = []
  engine.onGpuBusy = busy => {
    if (!busy) return
    engine.onGpuBusy = undefined
    void engine.close()
  }
  const job = SpeechJob.prepare(engine, sentenceFor('close'))
  assert.ok((await engine.synthesize(job, new AbortController().signal, f => failures.push(f)).next()).done)
  assert.equal(send.mock.callCount(), 0)
  assert.deepEqual(failures, ['failed'])
  assert.equal(engine.ready, false)
})

test('matching Cosy end totals cannot credit implausibly short Mandarin output as complete', async t => {
  const { engine, metrics } = await startFlowWorker(t)
  const signal = new AbortController().signal
  const failures: string[] = []
  const input = { ...sentenceFor('ended'), text: '今天的海风吹过蓝色风筝，录音里可以听见这段完整的话。' }
  let samples = 0
  for await (const chunk of engine.synthesize(SpeechJob.prepare(engine, input), signal, f => failures.push(f))) samples += chunk.samples.length
  assert.equal(samples, 64)
  assert.deepEqual(failures, ['partial'])
  assert.equal(metrics.counters.get('tts.short_audio'), 1)
  assert.equal(metrics.faults.has('tts_sentence'), true)
  assert.equal(engine.productionRtf, 1)
  for await (const _ of engine.synthesize(SpeechJob.prepare(engine, sentenceFor('next')), signal, f => failures.push(f))) {}
  assert.deepEqual(failures, ['partial'])
  assert.equal(engine.productionRtf, 7.5)
})

test('invalid Cosy end totals cannot change RTF and callback chatter cannot mask missing PCM', { timeout: 5000 }, async t => {
  const { engine } = await startFlowWorker(t)
  const failures: string[] = []
  const signal = new AbortController().signal
  for await (const _ of engine.synthesize(SpeechJob.prepare(engine, sentenceFor('bad-end')), signal, f => failures.push(f))) {}
  assert.deepEqual(failures, ['partial'])
  assert.equal(engine.productionRtf, 1)
  await assert.rejects(engine.synthesize(SpeechJob.prepare(engine, sentenceFor('callbacks')), signal).next(), /progress timeout/u)
})

test('Cosy exit breaks a real DeviceSink credit wait and the same sink plays the next turn', { timeout: 8000 }, async t => {
  const { config, engine, metrics, dir, workerEvent } = await startFlowWorker(t)
  const events = new EventEmitter()
  const replies: string[] = []
  const device = new DeviceSink(config, metrics, () => {}, frame => {
    replies.push(frame.type === 'first_submit' ? `first_submit:${frame.id}` : String(frame.type))
    events.emit(String(frame.type))
  }, null, { workerArgs: ['-e', `
    const send = frame => console.log(JSON.stringify(frame))
    send({type:'ready'})
    send({type:'capacity',samples:64})
    let queued = 0
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {type,id,sampleCount} = JSON.parse(line)
      if (type === 'submit' && (id !== 'queued' || (queued += sampleCount) === 64)) send({type:'submitted'})
      if (type === 'cutoff') {
        send({type:'cutoff_done',id})
        send({type:'capacity',samples:64})
      }
      if (type === 'end') send({type:'ended',id,ts:Date.now()})
    })`] })
  t.after(() => device.close())
  const ready = once(events, 'ready')
  device.start()
  await ready
  const devicePid = device.pid
  const coordinator = new TurnRuntime({
    config, metrics, tts: engine, device, runtimeDirectory: dir, context: new ContextManager(async () => ''),
    voices: ['bench'], initialSettings: baseSettings, initialStageState: {},
    shutdownSignal: new AbortController().signal, observe: () => {}, auditDirectory: null,
  })
  coordinator.attach({ publish() {}, updateSettings() {}, updateStageState() {} })
  t.after(() => coordinator.close())
  const submitted = once(events, 'submitted')
  const failed = assert.rejects(coordinator.playLocal('queued', '测试。', 'bench', 'neutral'), /exit=/u)
  await submitted
  const replacement = workerEvent('ready')
  engine['worker']!.child.kill()
  await failed
  await replacement
  assert.equal(await coordinator.playLocal('next', '下一句。', 'bench', 'neutral'), true)
  assert.equal(device.pid, devicePid)
  assert.deepEqual(replies, [
    'ready', 'capacity', 'first_submit:queued', 'submitted', 'cutoff_done',
    'capacity', 'first_submit:next', 'submitted', 'submitted', 'ended',
  ])
})

test('a worker exit invalidates a full segmented queue before the next pull, even after restart', { timeout: 8000 }, async t => {
  const { engine, workerEvent } = await cosyFixture(t, `
import { createInterface } from 'node:readline'
const send = e => console.log(JSON.stringify(e))
send({type:'ready',sampleRate:24000,channels:1})
let sent = 0
const data = Buffer.alloc(2400 * 4).toString('base64')
for await (const line of createInterface({input:process.stdin})) {
  const {type,id,index} = JSON.parse(line)
  if (type === 'cancel') continue
  for (let n = type === 'synth' ? 4 : 1; n > 0; n--) {
    send({type:'pcm',id,index,sampleCount:2400,data})
    if (++sent === 165) send({type:'full'})
  }
}`, { readyMs: 3000, progressMs: 2000 })
  const ready = workerEvent('ready')
  await engine.start()
  await ready
  const pipeline = new TTSPipeline(engine, new AbortController().signal, () => {}, {
    ttsPlaybackMode: 'adaptive', ttsBufferMarginMs: 0, ttsLoudnessNormalize: false,
  })
  const full = workerEvent('full')
  const stream = pipeline.run((async function* () { yield sentenceFor('filled') })())
  t.after(() => stream.return(undefined).then(() => {}))
  assert.equal((await stream.next()).done, false)
  await full
  const replacement = workerEvent('ready')
  engine['worker']!.child.kill()
  await replacement
  await assert.rejects(stream.next(), /exit=/u)
})

test('synchronous Cosy spawn failure leaves start retryable', async t => {
  const { engine, workerEvent, config } = await cosyFixture(t, flowWorker, { readyMs: 3000, progressMs: 400 })
  const exe = config.ttsExecutable
  config.ttsExecutable = ''
  await assert.rejects(engine.start(), { code: 'ERR_INVALID_ARG_VALUE' })
  config.ttsExecutable = exe
  const ready = workerEvent('ready')
  await engine.start()
  await ready
  assert.equal(engine.ready, true)
})

test('CosyEngine rejects negative activeGenerationMs without poisoning productionRtf', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-p2-cosy-rtf-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const workerScript = join(dir, 'fake-cosy-rtf.mjs')
  const script = `
import { createInterface } from 'node:readline'
console.log(JSON.stringify({type:'ready', sampleRate:24000, channels:1}))
for await (const line of createInterface({input:process.stdin})) {
  const {type,id,index} = JSON.parse(line)
  if (type === 'synth') {
    console.log(JSON.stringify({type:'pcm',id,index,sampleCount:32,data:Buffer.alloc(32 * 4).toString('base64')}))
    console.log(JSON.stringify({type:'end',id,index,samples:32,activeGenerationMs:-5}))
  }
}`
  await writeFile(workerScript, script)
  const config = makeDummyConfig({
    ttsModel: workerScript,
    ttsSha256: createHash('sha256').update(script).digest('hex'),
    cosyPrompt: join(dir, 'prompt'),
    ttsPlaybackMode: 'stream',
  })
  const metrics = new Metrics()
  const events = new EventEmitter()
  const engine = new CosyEngine(config, metrics, raw => events.emit(String(raw.type), raw))
  t.after(() => engine.close())
  const ready = once(events, 'ready', { signal: AbortSignal.timeout(4000) })
  await engine.start()
  await ready
  const failures: string[] = []
  for await (const _chunk of engine.synthesize(
    SpeechJob.prepare(engine, { id: 'bad-ms', index: 0, text: '测试。', emotion: 'neutral' }),
    new AbortController().signal,
    reason => failures.push(reason)
  )) {}
  assert.deepEqual(failures, ['partial'])
  assert.equal(engine.productionRtf, 1)
  assert.equal(metrics.faults.has('tts_sentence'), true)
})
