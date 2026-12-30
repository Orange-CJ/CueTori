import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { audioFormat, type AudioChunk, type Payload, type Sentence, type ServerPayloads } from '../contracts/index'
import { ContextManager } from '../server/ContextManager'
import { Metrics } from '../server/Metrics'
import { TurnRuntime } from '../server/TurnRuntime'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'
import { writeDelta, finishStream, useTestKey } from './fixtures/sse'
import { failFirstSpeechSetup, firstSentence, samples, deferred, setupTurn } from './fixtures/turn'

for (const [source, at, empty] of [
  ['live', 'metrics', true], ['demo', 'speak_done', true], ['live', 'speak_done', false],
] as const) test(`completion cannot interrupt a released ${source} at ${at}`, async t => {
  const { coordinator, window, notices, deviceCalls, events, metrics } = await setupTurn(t, (req, res) => {
    req.resume()
    if (!empty) writeDelta(res, firstSentence)
    finishStream(res)
  }, empty ? { async *synthesize() {} } : {})
  const interrupt = t.mock.fn(() => coordinator.interrupt('operator'))
  notices.once(at, interrupt)
  if (source === 'live') {
    window.accept(makeEvent())
    window.flush()
  } else {
    await coordinator.handleDemo({ type: 'speak', text: firstSentence, emotion: 'neutral' })
  }
  await coordinator.waitForActiveTurn()
  assert.equal(interrupt.mock.callCount(), 1)
  assert.deepEqual(deviceCalls, empty ? ['speak_done'] : ['submit', 'end', 'speak_done'])
  assert.equal(events.some(e => e.type === 'BARGE_IN'), false)
  if (source === 'live') {
    const done = events.find(e => e.type === 'speak_done')!
    assert.equal(metrics.traces.read(String(done.id))!.steps.some(step => step.code === 'operator'), false)
  }
})

for (const during of ['abort', 'cutoff'] as const) test('duplicate demo stop shares failure during ' + during, async t => {
  const entered = deferred()
  const cuts: string[] = []
  let repeated: Promise<boolean> | undefined
  const { coordinator } = await setupTurn(t, () => assert.fail(), { device: {
    ready: true, pid: 1, filler: () => false, async end() {},
    async submit(_, { id }, signal) {
      if (during === 'abort') signal.addEventListener('abort', () => { repeated = stop(id) }, { once: true })
      entered.resolve()
      await once(signal, 'abort')
      return false
    },
    async cutoff(id) {
      cuts.push(id)
      if (during === 'cutoff') repeated = stop(id)
      return false
    },
  } })
  const stop = async (id: string) => (await coordinator.handleDemo({ type: 'stop_demo', id })).ok
  const { id } = await coordinator.handleDemo({ type: 'speak', text: firstSentence, emotion: 'neutral' })
  assert.ok(id)
  await entered.promise
  assert.equal(await stop(id), false)
  assert.equal(await repeated, false)
  assert.equal(coordinator.hasUnconfirmedStop, true)
  assert.deepEqual(cuts, [id])
})

test('withdrawal during filler start releases the window before its first timer', async t => {
  const started: string[] = [], stopped: string[] = []
  const { coordinator, window } = await setupTurn(t, () => assert.fail(), { device: {
    ready: true, pid: 1, async submit() {}, async end() {},
    filler(id) {
      started.push(id)
      if (started.length === 1) coordinator.revokeEvents(['first'])
      return true
    },
    async cutoff(id) { stopped.push(id) },
  } })
  let now = 10_000
  t.mock.method(performance, 'now', () => now)
  window.accept(makeEvent({ id: 'first', tags: ['sc'] }))
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(window.hasCandidates, false)
  assert.deepEqual(stopped, [started[0]])
  now += 6500
  window.accept(makeEvent({ id: 'next', tags: ['sc'] }))
  assert.equal(started.length, 2)
  assert.notEqual(started[0], started[1])
})

for (const active of [false, true]) for (const stop of [false, true])
test(`filler cannot cross a device restart, active=${active}, stop=${stop}`, async t => {
  const calls: string[] = []
  let available = !active
  const device = {
    ready: true, generation: 1, filler() {
      if (!available) return false
      calls.push('filler')
      return true
    },
    async submit() { calls.push('submit') }, async end() { calls.push('end') }, async cutoff() { calls.push('cut') },
  }
  const { coordinator, window } = await setupTurn(t, (_, res) => {
    writeDelta(res, firstSentence)
    finishStream(res)
  }, { device })
  window.accept(makeEvent({ tags: active ? ['chat'] : ['sc'] }))
  if (active) {
    window.flush()
    available = true
    assert.ok(window.tryFiller(coordinator.operatorStatus.current!.id))
  }
  device.generation++
  if (stop) {
    await assert.rejects(coordinator.holdSpeech(), /not acknowledged/)
    assert.equal(coordinator.hasUnconfirmedStop, true)
    const release = await coordinator.holdSpeech() // A new hold checks its own stops.
    release()
  } else {
    if (!active) window.flush()
    await coordinator.waitForActiveTurn()
  }
  assert.deepEqual(calls, ['filler'])
})

test('model change requested during model abort shares the lost filler stop', async t => {
  const cutoff = t.mock.fn(async () => true)
  const device = { ready: true, generation: 1, filler: () => true,
    async submit() {}, async end() {}, cutoff }
  const { coordinator, window } = await setupTurn(t, req => req.resume(), { device })
  window.accept(makeEvent({ tags: ['sc'] }))
  window.flush()
  let hold!: Promise<() => void>
  coordinator['active']!.modelAbort.signal.addEventListener('abort', () => { hold = coordinator.holdSpeech() })
  device.generation++
  coordinator.interrupt('operator')
  await assert.rejects(hold, /not acknowledged/)
  assert.equal(cutoff.mock.callCount(), 0)
  const release = await coordinator.holdSpeech()
  release()
})

test('a synchronous interrupt during filler start stops the claimed ID once', async t => {
  const cut: string[] = []
  const turn = await setupTurn(t, () => assert.fail('unexpected reply'), {
    device: {
      ready: true, pid: 1, async submit() {}, async end() {},
      filler() { turn.coordinator.interrupt('operator'); return true },
      async cutoff(id) { cut.push(id) },
    },
  })
  turn.coordinator.canTriggerFiller('intro')
  assert.deepEqual(cut, ['intro'])
  turn.coordinator.interrupt('operator')
  assert.deepEqual(cut, ['intro'])
  assert.equal(turn.events.filter(e => e.type === 'BARGE_IN').length, 1)
})

test('a preview admitted inside device cutoff inherits the failed filler stop', async t => {
  let submissions = 0
  let preview: Promise<boolean> | undefined
  const turn = await setupTurn(t, () => assert.fail('unexpected reply'), {
    device: {
      ready: true, pid: 1, filler: () => true, async end() {},
      async submit() { submissions++ },
      async cutoff() {
        preview = turn.coordinator.playLocal('preview', firstSentence, 'bench', 'neutral')
        return false
      },
    },
  })
  assert.ok(turn.coordinator.canTriggerFiller('intro'))
  turn.coordinator.interrupt('operator')
  assert.equal(await preview, false)
  assert.equal(submissions, 0)
  assert.equal(turn.coordinator.operatorStatus.busy, false)
})

for (const source of ['demo', 'filler', 'device'] as const) {
  test('local ownership precedes a reentrant ' + source + ' notification', async t => {
    let second: Promise<boolean> | undefined
    const submitted: string[] = []
    const turn = await setupTurn(t, () => assert.fail('unexpected reply'), {
      device: {
        ready: true, pid: 1, filler: () => true, async end() {},
        async cutoff() {
          if (source === 'device') second = turn.coordinator.playLocal('other', firstSentence, 'bench', 'neutral')
        },
        async submit(_, { id }) { submitted.push(id) },
      },
      observe(channel, event) {
        if ((source === 'demo' && channel === 'demo') || (source === 'filler' && event.type === 'BARGE_IN'))
          second = turn.coordinator.playLocal('other', firstSentence, 'bench', 'neutral')
      },
    })
    const c = turn.coordinator
    if (source !== 'demo') assert.ok(c.canTriggerFiller('intro'))
    const demo = await c.handleDemo({ type: 'speak', text: firstSentence, emotion: 'neutral' })
    assert.ok(demo.ok)
    assert.equal(await second, false)
    await c.waitForActiveTurn()
    assert.deepEqual(submitted, [demo.id])
    assert.equal(turn.context.getMemorySnapshot().pairs.length, 0)
  })
}

for (const demo of [false, true]) for (const setupFails of [false, true]) {
  test(`local completion publication preserves playback and setup errors, demo=${demo}, setupFails=${setupFails}`, async t => {
    const errors = t.mock.method(console, 'error', () => {})
    const reported: unknown[] = []
    const { notices, coordinator, metrics, events } = await setupTurn(t, () => assert.fail('unexpected model request'), {
      tts: setupFails ? failFirstSpeechSetup() : undefined,
      observe(source, event) {
        if (source === 'demo' && event.type === 'error') reported.push(event.message)
      },
    })
    notices.once('speak_done', () => { throw Error('completion failure') })
    if (demo) {
      await coordinator.handleDemo({ type: 'speak', text: firstSentence, emotion: 'neutral' })
      await coordinator.waitForActiveTurn()
      assert.deepEqual(reported, setupFails ? ['Error: setup failure'] : [])
      assert.equal(metrics.faults.has('tts_sentence'), setupFails)
    } else {
      await coordinator.handleCommand({ type: 'PREVIEW', voice: 'bench', requestId: 'preview' })
      const ack = events.find(event => event.type === 'ack')!
      assert.equal(ack.ok, !setupFails)
      if (setupFails) assert.match(ack.message, /setup failure/)
    }
    assert.deepEqual(events.flatMap(event => event.type === 'speak_done' ? [event.ok] : []), [!setupFails])
    assert.match(errors.mock.calls.flatMap(call => call.arguments).join(' '), /completion failure/)
    assert.ok(!coordinator.operatorStatus.busy)
  })
}

test('TurnCoordinator PREVIEW with zero PCM output emits speak_done ok=false and ack ok=false', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-preview-zero-'))
  try {
    const metrics = new Metrics()
    const published: Payload<ServerPayloads>[] = []
    let endCalls = 0
    let cutoffCalls = 0
    const tts = {
      ready: true,
      voice: 'bench',
      productionRtf: 1,
      firstBufferSec: 0,
      async *synthesize(_sentence: Sentence, _signal: AbortSignal): AsyncGenerator<AudioChunk> {
        // Yield 0 PCM chunks to simulate skipped sentence failure
      },
    }
    const device = {
      ready: true,
      pid: 0,
      filler: () => false,
      submit: async () => {},
      end: async () => {
        endCalls++
      },
      cutoff: async () => {
        cutoffCalls++
      },
    }

    const coordinator = new TurnRuntime({
      config: makeDummyConfig(),
      runtimeDirectory: dir,
      metrics,
      context: new ContextManager(async () => ''),
      tts,
      device,
      voices: ['bench'],
      initialSettings: baseSettings,
      initialStageState: {},
      shutdownSignal: new AbortController().signal,
      observe: () => {},
      auditDirectory: null,
    })
    coordinator.attach(
      {
        publish: event => {
          published.push(event)
        },
        updateSettings() {},
        updateStageState() {},
      }
    )

    await coordinator.handleCommand({ type: 'PREVIEW', requestId: 'preview-empty', voice: 'bench' })

    const speakDone = published.find(e => e.type === 'speak_done')
    const ack = published.find(e => e.type === 'ack')
    assert.ok(speakDone, 'Expected speak_done event')
    assert.equal(speakDone.ok, false)
    assert.ok(ack, 'Expected ack event')
    assert.equal(ack.requestId, 'preview-empty')
    assert.equal(ack.ok, false)
    assert.equal(endCalls, 0)
    assert.equal(cutoffCalls, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

for (const source of ['live', 'preview'] as const) {
  for (const acknowledged of [false, true]) test(`${source} interrupts before publication, end acknowledged=${acknowledged}`, async t => {
    let cutoffs = 0
    const entered = deferred()
    const ended = deferred()
    const stopped = deferred()
    const turn = await setupTurn(t, (_, response) => {
      writeDelta(response, firstSentence)
      finishStream(response)
    }, {
      device: {
        ready: true, pid: 0, filler: () => false,
        async submit() { return true },
        end() { entered.resolve(); return ended.promise },
        cutoff() { cutoffs++; return stopped.promise },
      },
    })
    const run = source === 'live' ? turn.start() :
      turn.coordinator.handleCommand({ type: 'PREVIEW', requestId: 'stop-preview', voice: 'bench' })
    await entered.promise
    if (!acknowledged) turn.coordinator.interrupt('operator')
    ended.resolve()
    if (acknowledged) queueMicrotask(() => turn.coordinator.interrupt('operator'))
    await new Promise<void>(resolve => setImmediate(resolve))
    const beforeRelease = turn.events.map(e => e.type)
    stopped.resolve()
    await run
    assert.ok(beforeRelease.includes('BARGE_IN'))
    assert.equal(cutoffs, acknowledged ? 0 : 1)
    assert.equal(beforeRelease.includes('speak_done'), acknowledged)
    if (source === 'preview') assert.equal(beforeRelease.includes('ack'), acknowledged)
    assert.deepEqual(turn.events.filter(e => e.type === 'speak_done').map(e => [e.ok, e.cancelled]), [[false, true]])
    if (source === 'preview') assert.equal(turn.events.find(e => e.type === 'ack')?.ok, false)
  })

  for (const phase of ['submit', 'end'] as const) {
    test(`${source} settles a failed device ${phase} once and allows the next playback`, async t => {
      const calls: string[] = []
      let failing = true
      const turn = await setupTurn(t, (_, response) => {
        writeDelta(response, firstSentence)
        finishStream(response)
      }, {
        device: {
          ready: true, pid: 0, filler: () => false,
          async submit() { calls.push('submit'); return !(failing && phase === 'submit') },
          async end() { calls.push('end'); return !(failing && phase === 'end') },
          async cutoff() { calls.push('cutoff') },
        },
      })
      const play = async (id: string) => source === 'live'
        ? (await turn.start(makeEvent({ id, uid: id }))).ok
        : turn.coordinator.playLocal(id, firstSentence, 'bench', 'neutral')
      assert.equal(await play('101'), false)
      assert.equal(calls.filter(c => c === 'end').length, phase === 'submit' ? 0 : 1)
      assert.equal(calls.filter(c => c === 'cutoff').length, phase === 'submit' ? 1 : 0)
      failing = false
      calls.length = 0
      assert.equal(await play('102'), true)
      assert.deepEqual(calls, ['submit', 'end'])
      assert.deepEqual(turn.events.filter(e => e.type === 'speak_done').map(e => e.ok), [false, true])
    })
  }
}

for (const demo of [false, true]) for (const phase of ['control', 'speak_done'] as const) {
  test(`${demo ? 'demo' : 'preview'} releases its waiter and queued SC when ${phase} throws`, async t => {
    const turn = await setupTurn(t, (req, res) => {
      req.resume()
      writeDelta(res, firstSentence)
      finishStream(res)
    })
    const { coordinator, window } = turn
    let released = false
    turn.notices.once(phase, () => {
      void coordinator.waitForActiveTurn().then(() => { released = true })
      window.accept(makeEvent({ tags: ['sc'] }))
      window.flush()
      throw new Error('local notification failed')
    })
    const playback = coordinator.playLocal('local', firstSentence, 'bench', 'neutral', demo)
    assert.equal(await playback, true)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.ok(released)
    await coordinator.waitForActiveTurn()
    assert.equal(coordinator.operatorStatus.busy, false)
    assert.deepEqual(coordinator.operatorStatus.recentPaid.map(r => r.outcome), ['replied'])
    assert.equal(turn.deviceCalls.includes('cutoff'), false)
    assert.deepEqual(turn.events.flatMap(e => e.type === 'speak_done' ? [e.ok] : []), [true, true])
  })
}

for (const phase of ['kernel-abort', 'after-close-and-wait']) {
  test(`local playback rejects demo and PREVIEW during ${phase}`, async t => {
    const shutdown = new AbortController()
    const turn = await setupTurn(t, () => assert.fail('unexpected LLM request'), { shutdownSignal: shutdown.signal })
    if (phase === 'kernel-abort') shutdown.abort()
    else {
      turn.coordinator.close()
      await turn.coordinator.waitForActiveTurn()
    }
    const reply = await turn.coordinator.handleDemo({ type: 'speak', text: '关机后的播报', emotion: 'neutral' })
    await turn.coordinator.handleCommand({ type: 'PREVIEW', requestId: 'late', voice: 'bench' })
    assert.equal(reply.ok, false)
    assert.deepEqual(turn.events.map(e => e.type), ['ack'])
    assert.ok(turn.events[0].type === 'ack' && !turn.events[0].ok)
    assert.deepEqual(turn.sentences, [])
    assert.deepEqual(turn.deviceCalls, [])
  })
}

for (const mode of ['receipt', 'both', 'stage', 'replaced']) test('Demo caption follows first device start: ' + mode, async t => {
  let played!: (id: string, ts: number, index?: number) => void
  const device = {
    ready: true, generation: 1, filler: () => false, async cutoff() {}, async end() {},
    bindPlayback(callback: typeof played) { played = callback },
    async submit(_: AudioChunk, { id }: Sentence) {
      const ts = Date.now()
      played('old', ts, 0)
      if (mode === 'replaced') this.generation++
      if (mode !== 'stage') for (const i of [0, 0, 1]) played(id, ts, i)
      if (mode !== 'receipt') coordinator.emit({ type: 'playback_start', id, index: 0, ts, latencyMs: 0 })
    },
  }
  const { coordinator, events } = await setupTurn(t, () => assert.fail(), { device })
  assert.equal(await coordinator.playLocal('demo', firstSentence, 'bench', 'neutral', true), mode !== 'replaced')
  played('demo', Date.now(), 2)
  assert.equal(events.filter(e => e.type === 'control' && e.text_chunk === firstSentence).length,
    mode === 'receipt' || mode === 'both' ? 1 : 0)
})

for (const started of [false, true]) test(`targeted demo stop ${started ? 'after' : 'before'} playback_start preserves SC and ignores stale ids`, async t => {
  const gate = deferred()
  const submitted = deferred()
  let played!: (id: string, ts: number, index?: number) => void
  const cut = t.mock.fn(async () => {})
  const turn = await setupTurn(t, () => assert.fail('paused reply reached LLM'), {
    device: { ready: true, filler: () => false, async end() {}, cutoff: cut,
      bindPlayback(callback) { played = callback },
      async submit() { submitted.resolve(); await gate.promise } },
  })
  t.after(() => gate.resolve())
  const c = turn.coordinator
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
  turn.window.accept(makeEvent({ uid: '1', tags: ['sc'] }))
  turn.window.flush()
  assert.equal((await c.handleDemo({ type: 'stop_demo', id: 'stale' })).ok, false)
  const demo = await c.handleDemo({ type: 'speak', text: firstSentence, emotion: 'neutral' })
  assert.ok(demo.id)
  await submitted.promise
  if (started) {
    for (const index of [0, 1]) played(demo.id, Date.now(), index)
    assert.equal(turn.events.filter(e => e.type === 'control' && e.text_chunk === firstSentence).length, 1)
  }
  turn.window.accept(makeEvent({ uid: '2', tags: ['sc'] }))
  assert.equal((await c.handleDemo({ type: 'stop_demo', id: 'stale' })).ok, false)
  assert.equal(cut.mock.callCount(), 0)
  const stopped = c.handleDemo({ type: 'stop_demo', id: demo.id })
  gate.resolve()
  assert.equal((await stopped).ok, true)
  assert.equal(cut.mock.callCount(), 1)
  played(demo.id, Date.now(), 2)
  assert.equal(turn.events.filter(e => e.type === 'control' && e.text_chunk === firstSentence).length, Number(started))
  assert.ok(turn.window.hasCandidates)
  turn.window.flush()
  assert.equal(c.pendingCount, 2)
  assert.equal(c.operatorStatus.recentPaid.length, 0)
})

for (const demo of [false, true]) for (const failure of ['empty', 'setup']) {
  test(`local ${failure} failure waits for the filler to stop, demo=${demo}`, async t => {
    const stop = deferred()
    t.after(stop.resolve)
    const { coordinator, events } = await setupTurn(t, () => assert.fail('unexpected model request'), {
      tts: failure === 'setup' ? failFirstSpeechSetup() : undefined,
      device: {
        ready: true, pid: 1, filler: () => true, async cutoff() { await stop.promise },
        async submit() { assert.fail('empty audio') }, async end() { assert.fail('empty audio') },
      },
      async *synthesize() {},
    })
    assert.ok(coordinator.canTriggerFiller('intro'))
    const play = demo
      ? coordinator.handleDemo({ type: 'speak', text: firstSentence, emotion: 'neutral' })
      : coordinator.handleCommand({ type: 'PREVIEW', voice: 'bench', requestId: 'preview' })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.ok(coordinator.operatorStatus.busy)
    assert.ok(!events.some(e => e.type === 'speak_done' || e.type === 'ack'))
    stop.resolve()
    await play
    await coordinator.waitForActiveTurn()
    assert.deepEqual(events.flatMap(e => e.type === 'speak_done' ? [e.ok] : []), [false])
    if (!demo) assert.equal(events.find(e => e.type === 'ack')?.ok, false)
  })
}

for (const early of [false, true]) test('live playback retains a failed filler stop across synthesis, early=' + early, async t => {
  const stop = deferred()
  const synthesized = deferred()
  const calls: string[] = []
  const turn = await setupTurn(t, (req, res) => {
    req.resume(); writeDelta(res, firstSentence); finishStream(res)
  }, {
    device: {
      ready: true, pid: 1, filler() { calls.push('filler'); return true },
      async cutoff() { calls.push('cutoff'); await stop.promise; return false },
      async submit() { calls.push('submit') }, async end() { calls.push('end') },
    },
    async *synthesize() {
      synthesized.resolve()
      yield { samples, sampleRate: audioFormat.sampleRate }
    },
  })
  const { coordinator, window } = turn
  const completed = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  window.accept(makeEvent({ tags: ['sc'] }))
  const interrupt = coordinator.handleCommand({ type: 'BARGE_IN', scope: 'current', requestId: 'cut' })
  window.flush()
  if (!early) {
    await Promise.race([synthesized.promise, completed])
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  stop.resolve()
  await interrupt
  assert.equal((await completed)[0].ok, false)
  assert.deepEqual(calls, ['filler', 'cutoff'])
  assert.equal(coordinator.operatorStatus.recentPaid[0].outcome, 'failed')
})

for (const cleared of [false, true]) test('demo stop retains a failed filler cutoff, cleared=' + cleared, async t => {
  const filler = deferred()
  const demo = deferred()
  const synthesis = deferred()
  const turn = await setupTurn(t, () => assert.fail('unexpected model request'), {
    async *synthesize() {
      await synthesis.promise
      yield { samples, sampleRate: audioFormat.sampleRate }
    },
    device: {
      ready: true, pid: 1, filler: () => true, async submit() {}, async end() {},
      async cutoff(id) { await (id === 'intro' ? filler : demo).promise; return id !== 'intro' && cleared },
    },
  })
  const c = turn.coordinator
  assert.ok(c.canTriggerFiller('intro'))
  const { id } = await c.handleDemo({ type: 'speak', text: firstSentence, emotion: 'neutral' })
  assert.ok(id)
  if (cleared) {
    filler.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  const stopping = c.handleDemo({ type: 'stop_demo', id })
  if (!cleared) filler.resolve()
  synthesis.resolve()
  await new Promise<void>(resolve => setImmediate(resolve))
  const before = turn.deviceCalls.slice()
  demo.resolve()
  const stopped = await stopping
  assert.deepEqual(before, [])
  assert.equal(stopped.ok, false)
  assert.deepEqual(turn.deviceCalls, ['speak_done'])
  assert.equal(c.operatorStatus.busy, false)
})

test('a local TTS error and BARGE_IN share the in-flight device cutoff', async t => {
  const ack = deferred()
  const turn = await setupTurn(t, (_request, response) => response.end(), {
    cutoffAcknowledged: ack.promise,
    async *synthesize() {
      yield { samples, sampleRate: audioFormat.sampleRate }
      throw new Error('local synthesis failed')
    },
  })
  t.after(() => ack.resolve())
  const submitted = once(turn.notices, 'submit', { signal: AbortSignal.timeout(2500) })
  const playback = turn.coordinator.playLocal('preview', firstSentence, 'bench', 'neutral')
  await submitted
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(turn.deviceCalls, ['submit', 'cutoff'])
  await turn.coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'op' })
  ack.resolve()
  await assert.rejects(playback, /local synthesis failed/)
  assert.deepEqual(turn.deviceCalls, ['submit', 'cutoff', 'speak_done'])
})

for (const demo of [false, true]) test('local status interrupt cannot restore a cancelled control, demo=' + demo, async t => {
  const stop = deferred()
  const { coordinator, notices, events, deviceCalls } = await setupTurn(t, () => assert.fail(), {
    cutoffAcknowledged: stop.promise,
  })
  notices.once('operator_status', () => coordinator.interrupt('operator'))
  const playback = coordinator.playLocal('local', firstSentence, 'bench', 'neutral', demo)
  stop.resolve()
  assert.equal(await playback, false)
  assert.deepEqual(events.filter(e => 'id' in e && e.id === 'local').map(e => e.type), ['BARGE_IN', 'speak_done'])
  assert.deepEqual(deviceCalls, ['cutoff', 'speak_done'])
})

test('TurnCoordinator interrupts local playback only once before device acknowledgement', async t => {
  const { promise: cutoffAcknowledged, resolve: releaseCutoff } = deferred()
  const { promise: submitAcknowledged, resolve: releaseDevice } = deferred()
  const turn = await setupTurn(t, (_request, response) => response.end(), { cutoffAcknowledged, submitAcknowledged })
  t.after(() => { releaseDevice(); releaseCutoff() })
  const submitted = once(turn.notices, 'submit', { signal: AbortSignal.timeout(2500) })
  const playback = turn.coordinator.playLocal('preview', firstSentence, 'bench', 'neutral')
  await submitted
  await turn.coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'one' })
  await turn.coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'two' })
  assert.deepEqual(turn.deviceCalls, ['submit', 'cutoff'])
  assert.equal(turn.events.filter(event => event.type === 'BARGE_IN').length, 1)
  releaseDevice()
  releaseCutoff()
  assert.equal(await playback, false)
})

for (const source of ['preview', 'active turn'] as const) {
  test(`Demo interrupt waits for the interrupted ${source} to release the device`, async t => {
    const gate = deferred()
    const turn = await setupTurn(t, (request, response) => {
      request.resume()
      writeDelta(response, firstSentence)
    }, { cutoffAcknowledged: gate.promise })
    t.after(() => gate.resolve())
    const submitted = once(turn.notices, 'submit', { signal: AbortSignal.timeout(2500) })
    const playback = source === 'preview'
      ? turn.coordinator.playLocal('preview', firstSentence, 'bench', 'neutral')
      : turn.start().then(done => done.ok)
    await submitted
    let replied = false
    const interrupt = turn.coordinator.handleDemo({ type: 'interrupt' }).then(reply => {
      replied = true
      return reply
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(replied, false)
    gate.resolve()
    assert.equal((await interrupt).ok, true)
    assert.equal(await playback, false)
    assert.equal((await turn.coordinator.handleDemo({ type: 'speak', text: firstSentence, emotion: 'neutral' })).ok, true)
  })
}

for (const direct of [false, true]) test(direct
  ? 'direct preview stops the filler but preserves a queued SC under a fresh playback ID'
  : 'TurnCoordinator waits for filler cutoff before submitting subsequent PREVIEW audio', async t => {
  useTestKey(t)
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-barge-preview-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const order: string[] = []
  let releaseCutoff!: () => void
  const cutoffGate = new Promise<void>(resolve => {
    releaseCutoff = resolve
  })
  const published: Payload<ServerPayloads>[] = []
  const metrics = new Metrics()
  const coordinator = new TurnRuntime({
    config: makeDummyConfig({ ttsPlaybackMode: 'stream' }),
    runtimeDirectory: dir,
    metrics,
    context: new ContextManager(async () => ''),
    tts: {
      ready: true,
      voice: 'bench',
      productionRtf: 1,
      async *synthesize() {
        yield { samples, sampleRate: audioFormat.sampleRate }
      },
    } as any,
    device: {
      ready: true,
      pid: 0,
      filler: id => {
        order.push(`filler:${id}`)
        return true
      },
      submit: async (_chunk, sentence) => {
        order.push(`submit:${sentence.id}`)
        return true
      },
      end: async id => {
        order.push(`end:${id}`)
        return true
      },
      cutoff: async id => {
        order.push(`cutoff_start:${id}`)
        await cutoffGate
        order.push(`cutoff_done:${id}`)
      },
    },
    voices: ['bench'],
    initialSettings: { ...baseSettings, idleTalkEnabled: false },
    initialStageState: {},
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
  })
  t.after(() => coordinator.close())
  const window = coordinator.attach(
    {
      publish: event => published.push(event),
      updateSettings: () => {},
      updateStageState: () => {},
    }
  )

  window.accept(makeEvent({ id: 'dm-filler-race', uid: '502', text: '测试弹幕', tags: [direct ? 'sc' : 'chat'] }))
  const bargePromise = direct ? undefined : coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'barge-race' })
  const previewPromise = coordinator.handleCommand({ type: 'PREVIEW', requestId: 'preview-after-barge', voice: 'bench' })
  if (direct) {
    window.flush()
    await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'pause' })
  }

  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(order.some(item => item.startsWith('submit:')), false, `submit ran before cutoff finished: ${order}`)

  releaseCutoff()
  await Promise.all([bargePromise, previewPromise])

  const cutoffDoneIdx = order.findIndex(item => item.startsWith('cutoff_done:'))
  const submitIdx = order.findIndex(item => item.startsWith('submit:'))
  assert.ok(cutoffDoneIdx !== -1 && submitIdx !== -1 && cutoffDoneIdx < submitIdx, `Expected cutoff_done before submit, got ${order}`)
  const ack = published.find((e): e is Payload<ServerPayloads, 'ack'> => e.type === 'ack' && e.requestId === 'preview-after-barge')
  assert.equal(ack?.ok, true)
  if (direct) {
    await coordinator.handleCommand({ type: 'BARGE_IN', scope: 'current', requestId: 'cut' })
    const [pending] = coordinator.operatorStatus.waiting
    assert.equal(pending.kind, 'sc')
    assert.notEqual('filler:' + pending.id, order[0])
    coordinator.revokeEvents(['dm-filler-race'])
    assert.equal(coordinator.pendingCount, 0)
    assert.equal(coordinator.operatorStatus.recentPaid[0].outcome, 'revoked')
  }
})

test('TurnCoordinator legacy global demo interrupt cuts off filler and discards pending window', async t => {
  useTestKey(t)
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-demo-interrupt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const published: Payload<ServerPayloads>[] = []
  const fillerIds: string[] = []
  const cutoffIds: string[] = []
  const metrics = new Metrics()
  const coordinator = new TurnRuntime({
    config: makeDummyConfig(),
    runtimeDirectory: dir,
    metrics,
    context: new ContextManager(async () => ''),
    tts: { ready: true, voice: 'bench', productionRtf: 1, async *synthesize() {} } as any,
    device: {
      ready: true,
      pid: 0,
      filler: id => {
        fillerIds.push(id)
        return true
      },
      submit: async () => true,
      end: async () => true,
      cutoff: async id => {
        cutoffIds.push(id)
      },
    },
    voices: ['bench'],
    initialSettings: { ...baseSettings, idleTalkEnabled: false },
    initialStageState: {},
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
  })
  t.after(() => coordinator.close())
  const window = coordinator.attach(
    {
      publish: event => published.push(event),
      updateSettings: () => {},
      updateStageState: () => {},
    }
  )

  window.accept(makeEvent({ id: 'dm-demo-int', uid: '503', text: '测试弹幕' }))
  assert.equal(fillerIds.length, 1)
  assert.equal(window.hasCandidates, true)

  const reply = await coordinator.handleDemo({ type: 'interrupt' })
  assert.equal(reply.ok, true)
  assert.deepEqual(cutoffIds, fillerIds)
  assert.equal(window.hasCandidates, false)

  await new Promise(resolve => setTimeout(resolve, 460))
  assert.equal(published.some(e => e.type === 'STATE_THINKING'), false)
})

for (const phase of ['synthesis', 'device.end']) test(`waitForActiveTurn waits for local cutoff during ${phase}`, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-wait-local-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const published: Payload<ServerPayloads>[] = []
  let resolveFirstSubmit!: () => void
  const firstSubmit = new Promise<void>(resolve => { resolveFirstSubmit = resolve })
  let releaseEnd!: () => void
  const endGate = new Promise<void>(resolve => { releaseEnd = resolve })
  let releaseCutoff!: () => void
  const cutoffGate = new Promise<void>(resolve => { releaseCutoff = resolve })
  t.after(() => releaseCutoff())

  const metrics = new Metrics()
  const coordinator = new TurnRuntime({
    config: makeDummyConfig({ ttsPlaybackMode: 'stream' }),
    runtimeDirectory: dir,
    metrics,
    context: new ContextManager(async () => ''),
    tts: {
      ready: true,
      voice: 'bench',
      productionRtf: 1,
      async *synthesize(_sentence: Sentence, signal: AbortSignal): AsyncGenerator<AudioChunk> {
        yield { samples: Float32Array.of(0.25, -0.25), sampleRate: audioFormat.sampleRate }
        if (phase === 'device.end') return
        await new Promise<void>(resolve => {
          if (signal.aborted) { resolve(); return }
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    } as any,
    device: {
      ready: true,
      pid: 0,
      filler: () => false,
      submit: async () => {
        if (phase === 'synthesis') resolveFirstSubmit()
        return true
      },
      end: async () => {
        resolveFirstSubmit()
        await endGate
        return true
      },
      cutoff: async () => {
        await cutoffGate
      },
    },
    voices: ['bench'],
    initialSettings: { ...baseSettings },
    initialStageState: {},
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
  })
  t.after(() => coordinator.close())
  const window = coordinator.attach(
    {
      publish: event => published.push(event),
      updateSettings: () => {},
      updateStageState: () => {},
    }
  )

  const reply = await coordinator.handleDemo({ type: 'speak', text: '正在播放本地演示', emotion: 'happy' })
  assert.equal(reply.ok, true)
  await firstSubmit

  coordinator.close()
  releaseEnd()
  let settled = false
  const waiting = coordinator.waitForActiveTurn().then(() => { settled = true })
  await coordinator.waitForActiveTurn(0)
  assert.equal(settled, false)
  assert.equal(published.some(e => e.type === 'speak_done'), false)

  releaseCutoff()
  await waiting
  assert.equal(settled, true)
  assert.deepEqual(
    published.filter(e => e.type === 'speak_done').map(e => [e.ok, e.cancelled]),
    [[false, true]]
  )
})
