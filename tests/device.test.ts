import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { PlaybackSession } from '../server/PlaybackSession'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { audioFormat, type AudioChunk, type Payload, type Sentence, type ServerPayloads } from '../contracts/index'
import { ContextManager } from '../server/ContextManager'
import { TurnRuntime } from '../server/TurnRuntime'
import { Metrics } from '../server/Metrics'
import { DeviceSink } from '../server/DeviceSink'
import { WorkerProcess } from '../server/WorkerProcess'
import { baseSettings, makeDummyConfig, makeEvent, waitForWorker } from './fixtures'
import { setTimeout as delay } from 'node:timers/promises'

test('DeviceSink rejects fractional credit and non-finite device clocks', async () => {
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), () => {})
  const worker = Object.create(WorkerProcess.prototype)
  sink['worker'] = worker
  for (const samples of [0.5, NaN, Infinity]) {
    await assert.rejects(sink['receive'](worker, { type: 'capacity', samples }), /invalid device credit/)
  }
  assert.equal(sink['credit'], 0)
  for (const type of ['envelope', 'played']) {
    for (const field of ['ts', 'latencyMs']) {
      await assert.rejects(sink['receive'](worker, { type, id: 'x', frames: [0], ts: 1, latencyMs: 0, [field]: Infinity }), /invalid/)
    }
  }
})

test('only returned device credit advances a fixed window', async () => {
  const grants: number[] = []
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), () => {}, e => {
    if (e.type === 'capacity') grants.push(sink['credit'])
  })
  const worker = Object.create(WorkerProcess.prototype)
  worker.send = async () => {}
  sink['worker'] = worker
  const grant = (samples: number) => sink['receive'](worker, { type: 'capacity', samples })
  await sink['receive'](worker, { type: 'ready' })
  await grant(2)
  await sink.submit({ samples: new Float32Array(2), sampleRate: 48000 },
    { id: 'x', index: 0, text: 'x', emotion: 'neutral' }, new AbortController().signal)
  await grant(1)
  await grant(1)
  const progress = sink['lastCreditAt']
  await grant(0)
  await sink['receive'](worker, { type: 'ready' })
  await assert.rejects(grant(1), /invalid device credit/)
  assert.deepEqual(grants, [2, 1, 2, 2])
  assert.equal(sink['lastCreditAt'], progress)
  assert.equal(sink['credit'], 2)
})

test('tracing includes same-emotion playout and only acknowledges a real cutoff frame', async () => {
  const metrics = new Metrics()
  const event = makeEvent()
  const id = randomUUID()
  metrics.traces.receive(event, false)
  metrics.traces.start(event, id)
  let transitions = 0
  const sink = new DeviceSink(makeDummyConfig(), metrics, frame => {
    if (frame.type === 'playback_start') transitions++
  })
  const playback = new PlaybackSession(id, sink, null, undefined, metrics.traces)
  sink.bindPlayback((_id, ts, index) => playback.played(ts, index))
  const worker = Object.create(WorkerProcess.prototype)
  worker.send = async () => {}
  sink['worker'] = worker
  await sink['receive'](worker, { type: 'ready' })
  await sink['receive'](worker, { type: 'capacity', samples: 2 })
  for (const index of [0, 1]) {
    await sink.submit({ samples: Float32Array.of(0.5), sampleRate: 48000 },
      { id, index, text: '测试', emotion: 'neutral' }, AbortSignal.timeout(1000))
    await sink['receive'](worker, { type: 'played', id, index, ts: Date.now(), latencyMs: 0 })
  }
  assert.equal(transitions, 1)
  const steps = metrics.traces.read(id)!.steps
  assert.deepEqual(steps.filter(s => s.code === 'playout').map(s => s.segmentIndex), [0, 1])
  const done = playback.cutoff()
  assert.equal(steps.at(-1)?.code, 'cutoff')
  await sink['receive'](worker, { type: 'cutoff_done', id })
  await done
  assert.equal(steps.at(-1)?.code, 'cutoff_done')
})

async function submitSegment(sink: DeviceSink, worker: WorkerProcess, id: string, index = 0) {
  await sink['receive'](worker, { type: 'capacity', samples: 1 })
  assert.ok(await sink.submit({ samples: Float32Array.of(0.5), sampleRate: 48000 },
    { id, index, text: '测试', emotion: 'neutral' }, new AbortController().signal))
}

test('a pending cutoff owns the gate through ended and settles before observers', async () => {
  const worker = Object.create(WorkerProcess.prototype)
  worker.send = async () => {}
  const events: (string | boolean)[] = []
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), e => events.push(e.type), e => {
    if (e.type === 'cutoff_done') sink['resetState']()
  })
  sink['worker'] = worker
  await sink['receive'](worker, { type: 'ready' })
  sink.onPlaybackChange = () => events.push(sink.playing)
  sink.bindPlayback((_id, _ts, index) => events.push('played ' + index))
  const id = 'race'
  // Submitted speech can have more than 256 short segments before the first played frame.
  for (let i = 0; i < 257; i++) await submitSegment(sink, worker, id, i)
  for (const index of [257, 0, 0])
    await sink['receive'](worker, { type: 'played', id, index, ts: Date.now(), latencyMs: 0 })
  const end = sink.end(id)
  const stop = sink.cutoff(id)
  await sink['receive'](worker, { type: 'ended', id, ts: Date.now() })
  assert.equal(await end, false)
  assert.equal(sink.playing, true)
  await sink['receive'](worker, { type: 'cutoff_done', id })
  assert.equal(await stop, true)
  assert.deepEqual(events, ['played 0', true, 'playback_start', false])
})

test('a fading first segment still gates input until cutoff, without a turn or stage acknowledgement', async () => {
  const worker = Object.create(WorkerProcess.prototype)
  worker.send = async () => {}
  const events: (string | boolean)[] = []
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), e => events.push(e.type))
  sink['worker'] = worker
  sink.bindPlayback(() => events.push('played'))
  sink.onPlaybackChange = () => events.push(sink.playing)
  await sink['receive'](worker, { type: 'ready' })
  await submitSegment(sink, worker, 'fade')
  const frame = { type: 'played', id: 'fade', ts: 1, latencyMs: 0 }
  const stop = sink.cutoff('fade')
  await sink['receive'](worker, frame)
  assert.deepEqual(events, [true])
  await sink['receive'](worker, { type: 'cutoff_done', id: 'fade' })
  assert.ok(await stop)
  await sink['receive'](worker, frame)
  assert.deepEqual(events, [true, false])
})

test('a played observer can cut the turn only after the segment was acknowledged', async () => {
  const worker = Object.create(WorkerProcess.prototype)
  worker.send = async () => {}
  const order: string[] = []
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), e => order.push(e.type), e => {
    if (e.type === 'played') {
      order.push('observe')
      void sink.cutoff('turn')
    }
  })
  sink['worker'] = worker
  sink.bindPlayback((_id, _ts, index) => order.push('played ' + index))
  await sink['receive'](worker, { type: 'ready' })
  await submitSegment(sink, worker, 'turn', 1)
  await sink['receive'](worker, { type: 'played', id: 'turn', index: 1, ts: Date.now(), latencyMs: 0 })
  await sink['receive'](worker, { type: 'cutoff_done', id: 'turn' })
  assert.deepEqual(order, ['played 1', 'observe'])
})

for (const reset of [false, true]) test('stop observers cannot change device acknowledgement, reset=' + reset, async t => {
  const errors = t.mock.method(console, 'error', () => {})
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), () => {}, frame => {
    if (frame.type === 'cutoff_done') throw Error('observer refused cutoff')
  })
  const worker = Object.create(WorkerProcess.prototype)
  worker.send = async () => {}
  sink['worker'] = worker
  await sink['receive'](worker, { type: 'ready' })
  let notifications = 0
  const session = new PlaybackSession('id', sink, null, () => { notifications++ })
  const pending = session.cutoff()
  assert.equal(session.cutoff(), pending)
  if (reset) sink['resetState']()
  else await sink['receive'](worker, { type: 'cutoff_done', id: 'id' })
  await pending
  assert.equal(notifications, reset ? 0 : 1)
  assert.match(errors.mock.calls.flatMap(call => call.arguments).join(' '), reset ? /cutoff/ : /observer refused cutoff/)
})

test('stage failures leave valid device frames and playout progress intact', async t => {
  const errors = t.mock.method(console, 'error', () => {})
  const frames: string[] = []
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), event => {
    frames.push(event.type)
    if (event.type === 'envelope') return Promise.reject(Error('async envelope failure'))
    if (event.type !== 'speech_end') throw Error('stage failure')
  })
  const worker = Object.create(WorkerProcess.prototype)
  worker.send = async () => {}
  sink['worker'] = worker
  await sink['receive'](worker, { type: 'ready', fillers: true })
  assert.ok(sink.filler('test'))
  await sink['receive'](worker, { type: 'envelope', id: 'test', frames: [0.1], ts: 1, latencyMs: 0 })
  sink.bindPlayback(() => { throw Error('played observer failed') })
  await submitSegment(sink, worker, 'test')
  await sink['receive'](worker, { type: 'played', id: 'test', index: 0, ts: 1, latencyMs: 0 })
  const ended = sink.end('test', () => Promise.reject(Error('end observer failed')))
  await sink['receive'](worker, { type: 'ended', id: 'test', ts: 2 })
  assert.ok(await ended)
  await sink['receive'](worker, { type: 'played', id: 'test', index: 0, ts: 3, latencyMs: 0 })
  assert.equal(sink.playing, false)
  assert.deepEqual(frames, ['FILLER_TRIGGER', 'envelope', 'playback_start', 'speech_end'])
  assert.deepEqual(errors.mock.calls.map(call => call.arguments[0]),
    ['device.FILLER_TRIGGER', 'device.envelope', 'device.played', 'device.playback_start', 'device.ended'])
})

test('an acknowledged cutoff wins over a late write failure for both callers', async () => {
  const worker = Object.create(WorkerProcess.prototype)
  let reject!: (e: Error) => void
  worker.send = () => new Promise<void>((_, fail) => { reject = fail })
  worker.close = async () => {}
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), () => {}, event => {
    if (event.type === 'cutoff_done') void sink.close()
  })
  sink['worker'] = worker
  await sink['receive'](worker, { type: 'ready' })
  const stops = [sink.cutoff('x'), sink.cutoff('x')]
  await sink['receive'](worker, { type: 'cutoff_done', id: 'x' })
  reject(Error('closed during write'))
  assert.deepEqual(await Promise.all(stops), [true, true])
})

test('exit drains the final device receipt before failing outstanding stops', async t => {
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), () => {})
  t.after(() => sink.close())
  const worker = Object.create(WorkerProcess.prototype)
  let drain!: () => void
  worker.stdoutDrained = new Promise<void>(resolve => { drain = resolve })
  worker.send = worker.close = async () => {}
  sink['worker'] = worker
  await sink['receive'](worker, { type: 'ready', fillers: true })
  const end = sink.end('spoken')
  const stop = sink.cutoff('stopping')
  worker.child = { exitCode: 0 }
  sink['stall'](worker, 'exit')
  const duringExit = [sink.ready, sink.fillerReady]
  await sink['receive'](worker, { type: 'ready', fillers: true })
  await sink['receive'](worker, { type: 'ended', id: 'spoken', ts: 1 })
  const triggered = sink.filler('next')
  drain()
  assert.deepEqual(duringExit, [false, false])
  assert.equal(triggered, false)
  assert.deepEqual(await Promise.all([end, stop]), [true, false])
  assert.equal(sink.ready, false)
})

test('a failed end notification does not poison device IO or suppress the acknowledgement', async t => {
  const errors = t.mock.method(console, 'error', () => {})
  const emit = t.mock.fn(() => { throw Error('speech_end failed') })
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), emit,
    event => { if (event.type === 'ended') throw Error('ended observer failed') })
  const worker = Object.create(WorkerProcess.prototype)
  worker.send = async () => {}
  sink['worker'] = worker
  await sink['receive'](worker, { type: 'ready' })
  const pending = sink.end('id')
  await sink['receive'](worker, { type: 'ended', id: 'id', ts: 0 })
  assert.ok(await pending)
  await sink['receive'](worker, { type: 'ended', id: 'id', ts: 1 })
  assert.equal(emit.mock.callCount(), 1)
  const log = errors.mock.calls.flatMap(call => call.arguments).join(' ')
  assert.match(log, /speech_end failed/)
  assert.match(log, /ended observer failed/)
  await assert.rejects(sink['receive'](worker, { type: 'ended', id: 'bad', ts: NaN }), /invalid device end frame/)
})

test('a replacement worker cannot acknowledge an old end or filler cutoff', async () => {
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), () => {})
  const worker = Object.create(WorkerProcess.prototype)
  worker.send = async () => {}
  sink['worker'] = worker
  await sink['receive'](worker, { type: 'ready', fillers: true })
  await sink['receive'](worker, { type: 'capacity', samples: 1 })
  assert.ok(sink.filler('filler'))
  await sink.submit({ samples: Float32Array.of(0.1), sampleRate: 48000 },
    { id: 'reply', index: 0, text: '测试', emotion: 'neutral' }, AbortSignal.timeout(1000))
  const ending = sink.end('reply')
  sink['resetState']()
  assert.equal(await ending, false)
  const next = Object.create(WorkerProcess.prototype)
  next.send = async ({ id }: { id: string }) => sink['receive'](next, { type: 'cutoff_done', id })
  sink['worker'] = next
  await sink['receive'](next, { type: 'ready' })
  assert.equal(await sink.cutoff('reply'), false)
  assert.equal(await sink.cutoff('filler'), false)
  assert.equal(await sink.cutoff('new'), true)
})

test('concurrent cutoffs share one acknowledgement and revoke pending submits', async () => {
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), () => {})
  const worker = Object.create(WorkerProcess.prototype)
  const sent: string[] = []
  worker.send = async ({ type }: { type: string }) => { sent.push(type) }
  sink['worker'] = worker
  await sink['receive'](worker, { type: 'ready' })
  await sink['receive'](worker, { type: 'capacity', samples: 1 })
  const sentence = { id: 'one', index: 0, text: '一', emotion: 'neutral' } as const
  const submit = () => sink.submit({ samples: Float32Array.of(0.5), sampleRate: 48000 },
    sentence, AbortSignal.timeout(1000))
  const pending = [submit(), submit()]
  let settled = 0
  const cuts = [sink.cutoff('one'), sink.cutoff('one')].map(p => p.then(() => settled++))
  assert.deepEqual(await Promise.all(pending), [false, false])
  assert.deepEqual(sent, ['submit', 'cutoff'])
  assert.equal(settled, 0)
  await sink['receive'](worker, { type: 'cutoff_done', id: 'one' })
  await Promise.all(cuts)
  assert.equal(settled, 2)
})

test('ready timeout replaces the silent worker, drains only the final tap and accepts PCM', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'device-ready-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const marker = join(dir, 'started')
  const program = [
    "const fs = require('node:fs')",
    "const first = !fs.existsSync(process.argv[1])",
    "fs.writeFileSync(process.argv[1], String(process.pid))",
    "const send = e => console.log(JSON.stringify(e))",
    "const lines = require('node:readline').createInterface({input:process.stdin})",
    "lines.on('close', () => send({type:'tap_end',samples:first ? 1 : 2}))",
    "lines.on('line', s => send(JSON.parse(s)))",
    "if (!first) setTimeout(() => {send({type:'ready'});send({type:'capacity',samples:4})},100)",
  ].join('\n')
  const events = new EventEmitter()
  const taps: unknown[] = []
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), () => {}, e => {
    events.emit(String(e.type), e)
    if (e.type === 'tap_end') taps.push(e.samples)
  }, null, { readyMs: 600, workerArgs: ['-e', program, marker] })
  t.after(() => sink.close())
  const signal = AbortSignal.timeout(6000)
  const ready = once(events, 'capacity', { signal })
  sink.start()
  const oldPid = sink.pid
  await waitForWorker(ready, 6000)
  const nextPid = sink.pid
  assert.notEqual(nextPid, oldPid)
  assert.throws(() => process.kill(oldPid, 0))
  await delay(650)
  assert.equal(sink.pid, nextPid)
  const submit = once(events, 'submit', { signal })
  assert.ok(await sink.submit({ samples: Float32Array.of(0.5), sampleRate: 48000 },
    { id: 'fresh', index: 0, text: '新', emotion: 'neutral' }, signal))
  assert.equal((await submit)[0].sampleCount, 1)
  await sink.close()
  assert.deepEqual(taps, [2])
})

test('S1 TurnCoordinator playLocal fails when device loses readiness mid-synthesis and recovers on restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-s1-turn-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const published: Payload<ServerPayloads>[] = []
  let deviceReady = true
  const device = {
    get ready() { return deviceReady },
    pid: 1,
    filler: () => false,
    submit: async () => {
      if (!deviceReady) return false
      deviceReady = false
      return true
    },
    end: async () => true,
    cutoff: async () => {},
  }
  const coordinator = new TurnRuntime({
    config: makeDummyConfig(),
    runtimeDirectory: dir,
    metrics: new Metrics(),
    context: new ContextManager(async () => ''),
    tts: {
      ready: true,
      voice: 'bench',
      productionRtf: 1,
      firstBufferSec: 0,
      async *synthesize(_s: Sentence, _sig: AbortSignal): AsyncGenerator<AudioChunk> {
        yield { samples: Float32Array.of(0.1, 0.2), sampleRate: audioFormat.sampleRate }
        // Simulate fast device restart before second chunk arrives
        deviceReady = true
        yield { samples: Float32Array.of(0.3, 0.4), sampleRate: audioFormat.sampleRate }
      },
    },
    device,
    voices: ['bench'],
    initialSettings: { ...baseSettings },
    initialStageState: {},
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
  })
  coordinator.attach(
    { publish: e => published.push(e), updateSettings() {}, updateStageState() {} }
  )

  await coordinator.handleCommand({ type: 'PREVIEW', requestId: 'prev-s1', voice: 'bench' })
  const done = published.find((e): e is Payload<ServerPayloads, 'speak_done'> => e.type === 'speak_done')
  const ack = published.find((e): e is Payload<ServerPayloads, 'ack'> => e.type === 'ack' && e.requestId === 'prev-s1')
  assert.equal(done?.ok, false)
  assert.equal(done?.cancelled, false)
  assert.equal(ack?.ok, false)
})

test('S1 DeviceSink rejects cross-epoch submit and end after worker restart while accepting next turn', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-s1-dev-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const scriptPath = join(dir, 'restart-device.mjs')
  await writeFile(
    scriptPath,
    [
      "import { readFileSync, writeFileSync } from 'node:fs'",
      "import { createInterface } from 'node:readline'",
      `const runFile = ${JSON.stringify(join(dir, 'run.txt'))}`,
      'let run = 0; try { run = Number(readFileSync(runFile, "utf8")) || 0 } catch {}',
      'writeFileSync(runFile, String(++run))',
      'console.log(JSON.stringify({ type: "ready", fillers: false }))',
      'console.log(JSON.stringify({ type: "capacity", samples: 1920 }))',
      'for await (const line of createInterface({ input: process.stdin })) {',
      '  const msg = JSON.parse(line)',
      '  if (msg.type === "submit") {',
      '    if (run === 1) process.exit(1)',
      '    console.log(JSON.stringify({ type: "capacity", samples: msg.sampleCount }))',
      '  } else if (msg.type === "end") {',
      '    console.log(JSON.stringify({ type: "ended", id: msg.id, ts: Date.now() }))',
      '  }',
      '}',
    ].join('\n'),
    'utf8'
  )

  let readyCount = 0
  const readyEvents = new EventEmitter()
  const metrics = new Metrics()
  await metrics.recap.open(dir, false)
  await metrics.recap.command({ action: 'start', id: null })
  const sink = new DeviceSink(
    makeDummyConfig({ python: process.execPath }),
    metrics,
    () => {},
    () => {},
    null,
    {
      stallMs: 500,
      cutoffMs: 500,
      workerArgs: [scriptPath],
      onWorkerReady: (_pid, launch) => {
        readyCount = launch
        readyEvents.emit('ready', launch)
      },
    }
  )
  t.after(() => sink.close())
  sink.start()
  await once(readyEvents, 'ready', { signal: AbortSignal.timeout(3000) })

  const signal = AbortSignal.timeout(4000)
  const chunk: AudioChunk = { samples: Float32Array.of(0.1, 0.2), sampleRate: audioFormat.sampleRate }
  assert.equal(await sink.submit(chunk, { id: 'turn-old', index: 0, text: 'a', emotion: 'neutral' }, signal), true)

  // Wait for crashed worker #1 to respawn as worker #2
  while (readyCount < 2 || !sink.ready) {
    await new Promise(r => setTimeout(r, 20))
  }
  assert.equal(await sink.submit(chunk, { id: 'turn-old', index: 1, text: 'b', emotion: 'neutral' }, signal), false)
  assert.equal(await sink.end('turn-old'), false)

  // A fresh turn on worker #2 succeeds normally
  assert.equal(await sink.submit(chunk, { id: 'turn-new', index: 0, text: 'c', emotion: 'neutral' }, signal), true)
  assert.equal(await sink.end('turn-new'), true)
  await metrics.recap.close()
  assert.equal(metrics.recap.page().sessions[0].counts.deviceExit, 1)
})

test('closing before device ready cancels startup recovery', async () => {
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), () => {}, undefined, null,
    { readyMs: 100, workerArgs: ['-e', 'process.stdin.resume()'] })
  sink.start()
  await sink.close()
  await delay(450)
  assert.equal(sink.pid, 0)
  assert.equal(sink.ready, false)
})

test('DeviceSink encodes a Float32Array subview as byte-for-byte little-endian PCM', async t => {
  const events = new EventEmitter()
  const device = new DeviceSink(makeDummyConfig(), new Metrics(), () => {}, event => {
    events.emit(String(event.type), event)
  }, null, {
    workerArgs: ['-e', [
      "const lines = require('node:readline').createInterface({ input: process.stdin })",
      "console.log(JSON.stringify({type:'ready'}))",
      "console.log(JSON.stringify({type:'capacity',samples:960}))",
      "lines.on('line', line => {",
      "  const message = JSON.parse(line)",
      "  if (message.type === 'submit') console.log(line)",
      "  if (message.type === 'close') process.exit(0)",
      "})",
    ].join('\n')],
  })
  t.after(() => device.close())
  const signal = AbortSignal.timeout(2500)
  const ready = once(events, 'capacity', { signal })
  device.start()
  await ready

  const sentence = { id: 'pcm', index: 0, text: 'test', emotion: 'neutral' as const }
  const noWrite = () => assert.fail('unwritten PCM must not mark a paid turn as accepted')
  assert.equal(await device.submit({ samples: new Float32Array(), sampleRate: audioFormat.sampleRate },
    sentence, signal, noWrite), true)
  assert.equal(await device.submit({ samples: Float32Array.of(0.1), sampleRate: audioFormat.sampleRate },
    sentence, AbortSignal.abort(), noWrite), false)
  const backing = Float32Array.of(123, -0, -0.25, 0, 1 / 3, 2 ** -149, Infinity, -Infinity, NaN, 456)
  const samples = backing.subarray(1, -1)
  const expected = Buffer.alloc(samples.byteLength)
  samples.forEach((value, index) => expected.writeFloatLE(value, index * Float32Array.BYTES_PER_ELEMENT))
  const result = once(events, 'submit', { signal })
  await device.submit(
    { samples, sampleRate: audioFormat.sampleRate },
    { id: 'pcm', index: 0, text: 'test', emotion: 'neutral' },
    signal
  )
  const [message] = await result
  assert.equal(message.sampleCount, samples.length)
  assert.equal(message.sampleRate, audioFormat.sampleRate)
  assert.deepEqual(Buffer.from(message.data, 'base64'), expected)
})

test('DeviceSink reports the first PCM write when abort arrives before send resolves', async t => {
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), () => {})
  const worker = new WorkerProcess(process.execPath, [], async () => {}, () => {})
  sink['worker'] = worker
  await sink['receive'](worker, { type: 'ready' })
  await sink['receive'](worker, { type: 'capacity', samples: 960 })

  const abort = new AbortController()
  let finishWrite!: () => void
  const send = t.mock.method(worker, 'send', () => new Promise<void>(resolve => {
    finishWrite = resolve
  }))
  let firstWrites = 0
  const accepted = sink.submit(
    { samples: Float32Array.of(0.5), sampleRate: audioFormat.sampleRate },
    { id: 'abort-after-write', index: 0, text: 'test', emotion: 'neutral' },
    abort.signal,
    () => { firstWrites++ }
  )
  assert.equal(send.mock.callCount(), 1)
  assert.equal(firstWrites, 0)
  abort.abort()
  finishWrite()
  assert.equal(await accepted, false)
  assert.equal(firstWrites, 1)
})

test('DeviceSink times out a single PCM write to a full stdin pipe and restarts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'device-write-stall-'))
  const program = [
    "const fs = require('node:fs')",
    'const first = !fs.existsSync(process.argv[1])',
    "fs.writeFileSync(process.argv[1], '')",
    'const send = e => console.log(JSON.stringify(e))',
    "send({type:'ready'})",
    "send({type:'capacity',samples:4800})",
    'if (first) setTimeout(() => process.exit(0), 1000)',
    "else require('node:readline').createInterface({input:process.stdin}).on('line', line => console.log(line))",
  ].join('\n')
  const events = new EventEmitter()
  const stallMs = 120
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), () => {}, e => {
    events.emit(String(e.type), e)
  }, null, { stallMs, workerArgs: ['-e', program, join(dir, 'started')] })
  t.after(async () => {
    await sink.close()
    await rm(dir, { recursive: true, force: true })
  })

  const signal = AbortSignal.timeout(5000)
  const capacity = once(events, 'capacity', { signal })
  sink.start()
  await capacity
  const child = sink['worker']!.child
  const recovered = once(events, 'capacity', { signal })
  const chunk = { samples: new Float32Array(4800), sampleRate: audioFormat.sampleRate }
  const sentence = { id: 'blocked-write', index: 0, text: 'test', emotion: 'neutral' as const }
  assert.equal(child.stdin.write(Buffer.alloc(4 * 1024 * 1024)), false)
  const started = performance.now()
  assert.equal(await sink.submit(chunk, sentence, signal, () => assert.fail('PCM write stalled')), false)
  assert.ok(performance.now() - started < stallMs + 250, 'submit waited for worker shutdown')
  assert.equal(child.exitCode, null)
  assert.equal(sink.ready, false)

  await waitForWorker(recovered, 5000)
  assert.notEqual(sink.pid, child.pid)
  const received = once(events, 'submit', { signal })
  assert.equal(await sink.submit(chunk, { ...sentence, id: 'recovered-write' }, signal), true)
  assert.equal((await received)[0].sampleCount, 4800)
})

for (const phase of ['credit', 'end'] as const) {
  test(`DeviceSink ${phase} watchdog ignores ongoing filler envelopes and unrelated played frames`, async t => {
    const events = new EventEmitter()
    const program = [
      'const send = e => console.log(JSON.stringify(e))',
      "send({type:'ready'})",
      'const timer = setInterval(() => {',
      "  send({type:'envelope',id:'filler',frames:[0.5],ts:Date.now(),latencyMs:0})",
      "  send({type:'played',id:'other-turn',ts:Date.now(),latencyMs:0})",
      '}, 10)',
      "process.stdin.on('end', () => clearInterval(timer))",
      'process.stdin.resume()',
    ].join('\n')
    const stallMs = 120
    const sink = new DeviceSink(makeDummyConfig(), new Metrics(), () => {}, e => {
      events.emit(String(e.type), e)
    }, null, { stallMs, workerArgs: ['-e', program] })
    t.after(() => sink.close())

    const signal = AbortSignal.timeout(2000)
    const ready = once(events, 'ready', { signal })
    sink.start()
    await ready
    let envelopes = 0
    events.on('envelope', () => { envelopes++ })
    const started = performance.now()
    const accepted = phase === 'end' ? sink.end('target-turn') : sink.submit(
      { samples: Float32Array.of(0.5), sampleRate: audioFormat.sampleRate },
      { id: 'target-turn', index: 0, text: 'test', emotion: 'neutral' },
      signal
    )
    assert.equal(await Promise.race([accepted, delay(stallMs + 250, 'pending', { ref: false })]), false)
    assert.ok(envelopes > 1)
    assert.ok(performance.now() - started >= stallMs - 1)
    assert.equal(sink.ready, false)
  })
}

test('DeviceSink watchdog recovers cleanly from stalled cutoff and serializes shutdown before restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-dev-stall-'))
  const logPath = join(dir, 'worker-lifecycle.log')
  const scriptPath = join(dir, 'stalled-device.mjs')
  // Emits ready + small capacity, deliberately never replies to cutoff, and delays ~150ms on stdin-end
  await writeFile(
    scriptPath,
    [
      "import { appendFileSync } from 'node:fs'",
      "import { createInterface } from 'node:readline'",
      `const logPath = ${JSON.stringify(logPath)}`,
      'const pid = process.pid',
      'appendFileSync(logPath, `start:${pid}:${Date.now()}\\n`, "utf8")',
      "console.log(JSON.stringify({ type: 'ready', fillers: false }))",
      "console.log(JSON.stringify({ type: 'capacity', samples: 960 }))",
      'const rl = createInterface({ input: process.stdin })',
      'let exiting = false',
      'const finish = () => {',
      '  if (exiting) return',
      '  exiting = true',
      '  setTimeout(() => {',
      '    appendFileSync(logPath, `exit:${pid}:${Date.now()}\\n`, "utf8")',
      '    process.exit(0)',
      '  }, 150)',
      '}',
      "rl.on('close', finish)",
      "process.on('beforeExit', finish)",
      "rl.on('line', () => { /* intentionally wedged */ })",
    ].join('\n'),
    'utf8'
  )

  const metrics = new Metrics()
  const sink = new DeviceSink(
    makeDummyConfig({ python: process.execPath }),
    metrics,
    () => {},
    () => {},
    null,
    { stallMs: 120, cutoffMs: 120, workerArgs: [scriptPath] }
  )
  try {
    sink.start()
    const deadline = Date.now() + 3000
    while (!sink.ready && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
    assert.equal(sink.ready, true)
    const oldPid = sink.pid
    assert.ok(oldPid > 0)

    const started = performance.now()
    await sink.cutoff('turn-stuck')
    const elapsed = performance.now() - started
    assert.ok(elapsed < 1500, `cutoff hung instead of timing out cleanly: ${elapsed}ms`)
    assert.equal(sink.ready, false)
    assert.ok(metrics.faults.has('device_down'))

    const restartDeadline = Date.now() + 5000
    while ((!sink.ready || sink.pid === 0 || sink.pid === oldPid) && Date.now() < restartDeadline) {
      await new Promise(r => setTimeout(r, 20))
    }
    assert.equal(sink.ready, true)
    const newPid = sink.pid
    assert.ok(newPid > 0 && newPid !== oldPid, `Expected restarted worker pid != ${oldPid}, got ${newPid}`)

    const beforeCloseLines = (await readFile(logPath, 'utf8')).trim().split(/\r?\n/u)
    const oldStartIdx = beforeCloseLines.findIndex(line => line.startsWith(`start:${oldPid}:`))
    const oldExitIdx = beforeCloseLines.findIndex(line => line.startsWith(`exit:${oldPid}:`))
    const newStartIdx = beforeCloseLines.findIndex(line => line.startsWith(`start:${newPid}:`))
    assert.ok(oldStartIdx !== -1 && oldExitIdx !== -1 && newStartIdx !== -1, `Missing lifecycle log: ${beforeCloseLines}`)
    assert.ok(oldStartIdx < oldExitIdx && oldExitIdx < newStartIdx, `Expected exit:${oldPid} before start:${newPid}, got ${beforeCloseLines}`)
    const oldExitTs = Number(beforeCloseLines[oldExitIdx].split(':')[2])
    const newStartTs = Number(beforeCloseLines[newStartIdx].split(':')[2])
    assert.ok(oldExitTs <= newStartTs, `Expected exit timestamp (${oldExitTs}) <= new start timestamp (${newStartTs})`)

    // Also verify close() called immediately after a stall awaits the already-detached worker
    await sink.cutoff('turn-stuck-2')
    await sink.close()
    assert.equal(sink.pid, 0)
    assert.equal(sink.ready, false)

    const afterCloseLines = (await readFile(logPath, 'utf8')).trim().split(/\r?\n/u)
    assert.ok(afterCloseLines.some(line => line.startsWith(`exit:${newPid}:`)), `Expected sink.close() to await exit:${newPid}`)
    const starts = afterCloseLines.filter(line => line.startsWith('start:')).length
    const exits = afterCloseLines.filter(line => line.startsWith('exit:')).length
    assert.equal(starts, 2, `Expected no 3rd worker spawned during close(), got starts=${starts}`)
    assert.equal(starts, exits, `Expected zero live workers after close(), got starts=${starts} exits=${exits}`)
  } finally {
    await sink.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('DeviceSink serializes shutdown before restart on malformed JSONL worker output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-dev-badjson-'))
  const logPath = join(dir, 'worker-lifecycle.log')
  const runFile = join(dir, 'runs.txt')
  const scriptPath = join(dir, 'badjson-device.mjs')

  await writeFile(
    scriptPath,
    [
      "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'",
      "import { createInterface } from 'node:readline'",
      `const logPath = ${JSON.stringify(logPath)}`,
      `const runFile = ${JSON.stringify(runFile)}`,
      'let run = 0',
      'try { run = Number(readFileSync(runFile, "utf8")) || 0 } catch {}',
      'run++',
      'writeFileSync(runFile, String(run), "utf8")',
      'const pid = process.pid',
      'appendFileSync(logPath, `start:${pid}:${Date.now()}\\n`, "utf8")',
      'const rl = createInterface({ input: process.stdin })',
      'let exiting = false',
      'const finish = () => {',
      '  if (exiting) return',
      '  exiting = true',
      '  setTimeout(() => {',
      '    appendFileSync(logPath, `exit:${pid}:${Date.now()}\\n`, "utf8")',
      '    process.exit(0)',
      '  }, 150)',
      '}',
      "rl.on('close', finish)",
      "process.on('beforeExit', finish)",
      "rl.on('line', () => {})",
      'if (run === 1) {',
      '  console.log("not-json")',
      '} else {',
      "  console.log(JSON.stringify({ type: 'ready', fillers: false }))",
      "  console.log(JSON.stringify({ type: 'capacity', samples: 960 }))",
      '}',
    ].join('\n'),
    'utf8'
  )

  const metrics = new Metrics()
  const sink = new DeviceSink(
    makeDummyConfig({ python: process.execPath }),
    metrics,
    () => {},
    () => {},
    null,
    { stallMs: 1000, cutoffMs: 1000, workerArgs: [scriptPath] }
  )
  try {
    sink.start()
    const deadline = Date.now() + 5000
    while (!sink.ready && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
    assert.equal(sink.ready, true)
    const newPid = sink.pid
    assert.ok(newPid > 0)

    const beforeCloseLines = (await readFile(logPath, 'utf8')).trim().split(/\r?\n/u)
    const firstStart = beforeCloseLines.find(line => line.startsWith('start:'))
    assert.ok(firstStart)
    const oldPid = Number(firstStart.split(':')[1])
    assert.notEqual(newPid, oldPid)

    const oldExitIdx = beforeCloseLines.findIndex(line => line.startsWith(`exit:${oldPid}:`))
    const newStartIdx = beforeCloseLines.findIndex(line => line.startsWith(`start:${newPid}:`))
    assert.ok(oldExitIdx !== -1 && newStartIdx !== -1, `Missing lifecycle entries: ${beforeCloseLines}`)
    assert.ok(oldExitIdx < newStartIdx, `Expected exit:${oldPid} before start:${newPid}, got ${beforeCloseLines}`)
    const oldExitTs = Number(beforeCloseLines[oldExitIdx].split(':')[2])
    const newStartTs = Number(beforeCloseLines[newStartIdx].split(':')[2])
    assert.ok(oldExitTs <= newStartTs, `Expected exit timestamp (${oldExitTs}) <= start timestamp (${newStartTs})`)

    await sink.close()
    assert.equal(sink.pid, 0)
    assert.equal(sink.ready, false)

    const afterCloseLines = (await readFile(logPath, 'utf8')).trim().split(/\r?\n/u)
    assert.ok(afterCloseLines.some(line => line.startsWith(`exit:${newPid}:`)))
    assert.equal(
      afterCloseLines.filter(line => line.startsWith('start:')).length,
      afterCloseLines.filter(line => line.startsWith('exit:')).length
    )
  } finally {
    await sink.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('WorkerProcess.close does not resolve prematurely on synthetic child error while pid is alive', async () => {
  const worker = new WorkerProcess(
    process.execPath,
    [
      '-e',
      'process.stdin.resume(); process.stdin.on("end", () => setTimeout(() => process.exit(0), 160))',
    ],
    async () => {},
    () => {}
  )
  worker.start()
  assert.notEqual(worker.child.pid, undefined)

  const closing = worker.close()
  worker.child.emit('error', new Error('synthetic runtime error'))

  const probe = await Promise.race([
    closing.then(() => 'resolved'),
    new Promise<string>(resolve => setTimeout(() => resolve('pending'), 50)),
  ])
  assert.equal(probe, 'pending', 'close() resolved prematurely before process exited')

  await closing
  assert.notEqual(worker.child.exitCode, null)
})

test('DeviceSink splits large PCM chunks to avoid credit deadlock below START_BUFFER', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-dev-credit-'))
  const scriptPath = join(dir, 'start-buffer-device.mjs')
  await writeFile(
    scriptPath,
    [
      "import { createInterface } from 'node:readline'",
      'const CAPACITY = 11520',
      'const START_BUFFER = 7680',
      'const HOP = 960',
      'let active = false',
      'let ended = false',
      'const blocks = []',
      'const queued = () => blocks.reduce((sum, b) => sum + b, 0)',
      "console.log(JSON.stringify({ type: 'ready', fillers: false }))",
      "console.log(JSON.stringify({ type: 'capacity', samples: CAPACITY }))",
      'const timer = setInterval(() => {',
      '  if (!active && queued() < START_BUFFER && !(blocks.length > 0 && ended)) return',
      '  if (blocks.length === 0) return',
      '  if (!active) {',
      '    active = true',
      "    console.log(JSON.stringify({ type: 'played', id: 'turn-deadlock', index: 0, ts: Date.now(), latencyMs: 0 }))",
      '  }',
      '  let need = HOP',
      '  let consumed = 0',
      '  while (need > 0 && blocks.length > 0) {',
      '    const take = Math.min(need, blocks[0])',
      '    blocks[0] -= take',
      '    need -= take',
      '    consumed += take',
      '    if (blocks[0] === 0) blocks.shift()',
      '  }',
      "  if (consumed > 0) console.log(JSON.stringify({ type: 'capacity', samples: consumed }))",
      '  if (blocks.length === 0 && ended) {',
      "    console.log(JSON.stringify({ type: 'ended', id: 'turn-deadlock', ts: Date.now() }))",
      '    active = false',
      '    ended = false',
      '  }',
      '}, 35)',
      'const rl = createInterface({ input: process.stdin })',
      "rl.on('line', line => {",
      '  const msg = JSON.parse(line)',
      "  if (msg.type === 'submit') {",
      '    if (msg.sampleCount <= 0 || msg.sampleCount > 4800 || queued() + msg.sampleCount > CAPACITY) {',
      "      console.log(JSON.stringify({ type: 'error', message: 'invalid or overflow submit ' + msg.sampleCount }))",
      '      process.exit(1)',
      '    }',
      '    blocks.push(msg.sampleCount)',
      "    console.log(JSON.stringify({ type: 'submit_seen', sampleCount: msg.sampleCount }))",
      "  } else if (msg.type === 'end') {",
      '    ended = true',
      '  }',
      '})',
      "rl.on('close', () => { clearInterval(timer); process.exit(0) })",
    ].join('\n'),
    'utf8'
  )

  const events = new EventEmitter()
  const submittedCounts: number[] = []
  const sink = new DeviceSink(
    makeDummyConfig({ python: process.execPath }),
    new Metrics(),
    e => events.emit(String(e.type), e),
    e => {
      if (e.type === 'submit_seen') submittedCounts.push(Number(e.sampleCount))
    },
    null,
    { stallMs: 300, workerArgs: [scriptPath] }
  )
  t.after(async () => {
    await sink.close()
    await rm(dir, { recursive: true, force: true })
  })

  const signal = AbortSignal.timeout(6000)
  const ready = once(events, 'playback_start', { signal })
  const ended = once(events, 'speech_end', { signal })
  sink.start()
  while (!sink.ready) await new Promise(r => setTimeout(r, 10))

  const sentence = { id: 'turn-deadlock', index: 0, text: 'test', emotion: 'neutral' as const }
  assert.equal(await sink.submit({ samples: new Float32Array(4776), sampleRate: audioFormat.sampleRate }, sentence, signal), true)
  assert.equal(await sink.submit({ samples: new Float32Array(2880), sampleRate: audioFormat.sampleRate }, sentence, signal), true)
  let firstWrites = 0
  assert.equal(await sink.submit({ samples: new Float32Array(4800), sampleRate: audioFormat.sampleRate }, sentence, signal, () => { firstWrites++ }), true)
  assert.equal(firstWrites, 1)
  const submitStarted = performance.now()
  assert.equal(await sink.submit({ samples: new Float32Array(24000), sampleRate: audioFormat.sampleRate }, sentence, signal), true)
  assert.ok(performance.now() - submitStarted > 300)
  const endStarted = performance.now()
  assert.equal(await sink.end('turn-deadlock'), true)
  assert.ok(performance.now() - endStarted > 300)

  await ready
  await ended
  assert.ok(submittedCounts.every(count => count > 0 && count <= 4800))
  assert.equal(submittedCounts.reduce((a, b) => a + b, 0), 4776 + 2880 + 4800 + 24000)
})
