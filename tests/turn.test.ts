import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners, once } from 'node:events'
import { ContextManager } from '../server/ContextManager'
import { TurnCoordinator } from '../server/TurnCoordinator'
import { silentDiagnostics } from '../server/turn/diagnostics'
import { type ServerResponse } from 'node:http'
import { audioFormat } from '../contracts/index'
import { Metrics } from '../server/Metrics'
import { DeviceSink } from '../server/DeviceSink'
import { WorkerProcess } from '../server/WorkerProcess'
import { TurnTextStream } from '../server/TurnTextStream'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'
import { writeDelta, finishStream } from './fixtures/sse'
import { failFirstSpeechSetup, firstSentence, secondSentence, longSentence, samples, deferred, setupTurn } from './fixtures/turn'

test('isolated core rebinds filters, revocations and playback on a fresh instance', async () => {
  for (let pass = 0; pass < 2; pass++) {
    const shutdown = new AbortController()
    const context = new ContextManager(null, (_, saved) => saved(), undefined, shutdown.signal)
    context.importState({ schemaVersion: 1, revokedEventIds: ['revoked'] })
    const calls: string[] = []
    let played!: (id: string, at: number, index?: number) => void
    const coordinator = new TurnCoordinator({
      metrics: silentDiagnostics(new Set()), context, shutdownSignal: shutdown.signal, observe() {},
      config: { ttsPlaybackMode: 'stream', ttsBufferMarginMs: 0, blockedWords: [], blockedReply: '', idleTopics: [] },
      voices: ['bench'],
      async beforeEvent(e) { calls.push('filter:' + e.id); return e.id === 'blocked' ? null : e },
      completion: { ready: true, open: () => ({
        async *stream(_, tail) {
          calls.push('model')
          yield { type: 'text', delta: firstSentence }
          tail('stop')
          yield { type: 'done', finishReason: 'stop' }
        },
      }) },
      tts: { ready: true, productionRtf: 1, async *synthesize() { yield { samples, sampleRate: audioFormat.sampleRate } } },
      device: {
        ready: true, bindPlayback(cb) { played = cb },
        filler() { calls.push('filler'); return true },
        async submit(_, sentence, __, accepted) {
          accepted?.()
          played(sentence.id, Date.now(), sentence.index)
          calls.push('played')
        },
        async end(_, done) { done() },
        async cutoff() { calls.push('cutoff') },
      },
    }, { settings: baseSettings, discussionStartedAt: 0 })
    const window = coordinator.attach({ publish(e) { if (e.type === 'speak_done') calls.push('done') } })
    try {
      for (const id of ['revoked', 'blocked', 'valid']) {
        window.accept(makeEvent({ id, uid: id, tags: ['sc'] }))
        await Promise.resolve()
        window.flush()
      }
      await coordinator.waitForActiveTurn()
      assert.deepEqual(calls, ['filter:blocked', 'filter:valid', 'filler', 'model', 'played', 'done'])
      assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), ['valid'])
      assert.deepEqual(coordinator.operatorStatus.recentPaid.map(r => r.outcome).sort(), ['filtered', 'replied'])
    } finally {
      shutdown.abort()
      coordinator.close()
    }
    assert.equal(getEventListeners(shutdown.signal, 'abort').length, 0)
    assert.equal(window.hasCandidates, false)
  }
})

for (const fault of ['disabled', 'throw', 'reject', 'pending']) test('paid settlement survives diagnostics: ' + fault, async t => {
  const logs = t.mock.method(console, 'error', () => {})
  const { start, coordinator, metrics, context, events } = await setupTurn(t, (req, res) => {
    req.resume()
    writeDelta(res, firstSentence)
    finishStream(res)
  }, { diagnostics: fault !== 'disabled' })
  const fail = () => {
    if (fault === 'pending') return new Promise<never>(() => {})
    if (fault === 'reject') return Promise.reject(Error('diagnostic'))
    throw Error('diagnostic')
  }
  t.mock.method(metrics.traces, 'start', fail)
  t.mock.method(metrics, 'recordTurn', fail)
  t.mock.method(metrics.recap, 'turn', fail)
  t.mock.method(metrics, 'p95', fail)
  for (const id of ['A', 'B']) {
    assert.ok((await start(makeEvent({ id, uid: id, tags: ['sc'] }))).ok)
    await coordinator.waitForActiveTurn()
  }
  assert.deepEqual(coordinator.operatorStatus.recentPaid.map(row => row.outcome), ['replied', 'replied'])
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), ['A', 'B'])
  assert.equal(metrics.counters.get('turn.error') ?? 0, 0)
  const frames = events.filter(e => e.type === 'metrics')
  assert.equal(frames.length, 2)
  for (const frame of frames) assert.ok(Object.values(frame.p95Ms).every(value => value === null))
  assert.equal(logs.mock.callCount() > 0, fault === 'throw' || fault === 'reject')
})

test('a failed filler cannot strand an asynchronously admitted SC', async t => {
  const { coordinator, window, notices } = await setupTurn(t, (req, res) => {
    req.resume()
    writeDelta(res, firstSentence)
    finishStream(res)
  }, {
    async beforeEvent(event) { return event },
    device: {
      ready: true, filler() { throw Error('offline') },
      async submit() {}, async end() {}, async cutoff() {},
    },
  })
  const done = once(notices, 'speak_done', { signal: AbortSignal.timeout(3500) })
  window.accept(makeEvent({ tags: ['sc'] }))
  assert.ok((await done)[0].ok)
  await coordinator.waitForActiveTurn()
  assert.equal(window.inputs['inFlight'].size, 0)
  assert.deepEqual(coordinator.operatorStatus.recentPaid.map(row => row.outcome), ['replied'])
})

test('an unprintable cutoff rejection still finishes the interrupted attempt once', async t => {
  const turn = await setupTurn(t, () => assert.fail('cancelled before request'), {
    device: {
      ready: true, filler: () => false, async submit() {}, async end() {},
      async cutoff() { throw Object.create(null) },
    },
  })
  turn.notices.once('STATE_THINKING', () => turn.coordinator.interrupt('operator'))
  assert.ok((await turn.start(makeEvent({ tags: ['sc'] }))).cancelled)
  await turn.coordinator.waitForActiveTurn()
  assert.equal(turn.events.filter(e => e.type === 'speak_done').length, 1)
  assert.deepEqual(turn.coordinator.operatorStatus.recentPaid.map(row => row.outcome), ['interrupted'])
})

test('interrupting on STATE_THINKING cannot restore the old gaze after BARGE_IN', async t => {
  const stop = deferred()
  const turn = await setupTurn(t, () => assert.fail('cancelled before request'), { cutoffAcknowledged: stop.promise })
  turn.notices.once('STATE_THINKING', () => turn.coordinator.interrupt('operator'))
  const done = turn.start(makeEvent({ tags: ['sc'] }))
  const index = turn.events.findIndex(e => e.type === 'BARGE_IN')
  stop.resolve()
  assert.ok((await done).cancelled)
  assert.ok(index >= 0)
  assert.equal(turn.events.slice(index + 1).some(e => e.type === 'control'), false)
  assert.deepEqual(turn.deviceCalls, ['cutoff', 'speak_done'])
})

for (const failure of ['throw', 'reject', 'pending']) test('stage publication cannot change paid settlement: ' + failure, async t => {
  const errors = t.mock.method(console, 'error', () => {})
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    writeDelta(res, firstSentence)
    finishStream(res)
  })
  const hub = turn.coordinator['hub']
  const publish = hub.publish.bind(hub)
  hub.publish = (event, audience) => {
    if (!['STATE_THINKING', 'control', 'segment_start'].includes(event.type)) return publish(event, audience)
    if (failure === 'throw') throw Error('stage')
    return failure === 'reject' ? Promise.reject(Error('stage')) : new Promise<void>(() => {})
  }
  assert.ok((await turn.start(makeEvent({ tags: ['sc'] }))).ok)
  await turn.coordinator.waitForActiveTurn()
  assert.deepEqual(turn.deviceCalls, ['submit', 'end', 'speak_done'])
  assert.equal(turn.coordinator.operatorStatus.recentPaid[0].outcome, 'replied')
  assert.equal(turn.context.getMemorySnapshot().pairs[0].said, firstSentence)
  assert.equal(errors.mock.callCount() > 0, failure !== 'pending')
})

for (const preempt of [false, true]) test('failed pipeline setup releases the paid turn, preempt=' + preempt, async t => {
  const ack = deferred()
  const faults: unknown[] = []
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    writeDelta(res, firstSentence)
    finishStream(res)
  }, {
    cutoffAcknowledged: ack.promise,
    tts: failFirstSpeechSetup(),
    observe(source, event) {
      if (source === 'turn' && event.type === 'error') faults.push(event.message)
    },
  })
  turn.notices.once('speak_done', () => { throw Error('synthetic completion failure') })
  const { window, coordinator, metrics } = turn
  window.accept(makeEvent({ tags: ['gift'] }))
  window.flush()
  if (preempt) {
    window.accept(makeEvent({ uid: '2002', tags: ['sc'] }))
    window.flush()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(turn.deviceCalls, ['cutoff'])
  }
  ack.resolve()
  await coordinator.waitForActiveTurn()
  if (preempt) {
    await coordinator.waitForActiveTurn() // SC
    await coordinator.waitForActiveTurn() // retried gift
  }
  const { busy, recentPaid } = coordinator.operatorStatus
  assert.equal(busy, false)
  assert.equal(metrics.counters.get('turn.error'), 1)
  assert.deepEqual(faults, ['Error: setup failure'])
  assert.deepEqual(recentPaid.map(row => [row.kind, row.outcome, metrics.traces.read(row.id)?.outcome]),
    preempt ? [['gift', 'replied', 'replied'], ['sc', 'replied', 'replied']] : [['gift', 'failed', 'failed']])
  assert.deepEqual(turn.events.flatMap(e => e.type === 'speak_done' ? [e.ok] : []), preempt ? [false, true, true] : [false])
  if (!preempt) assert.equal((await turn.start(makeEvent({ uid: '2002' }))).ok, true)
})

for (const split of [false, true]) for (const limited of [false, true]) {
  test('a trailing marker and a late provider error settle independently, split=' + split + ', 429=' + limited, async t => {
    const finish = t.mock.method(TurnTextStream.prototype, 'finish')
    const submitted = deferred()
    const drained = deferred()
    const stop = 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
    const tail = (limited ? 'data: {"status":429,"error":{"code":429}}\n\n' : '') + 'data: [DONE]\n\n'
    const turn = await setupTurn(t, async (req, res) => {
      req.resume()
      writeDelta(res, longSentence + '[emotion')
      await submitted.promise
      if (!split) return res.end(stop + tail)
      res.write(stop)
      await drained.promise
      res.end(tail)
    }, { blockedWords: ['emotion'] })
    turn.notices.once('submit', submitted.resolve)
    turn.notices.once('end', drained.resolve)
    turn.notices.once('BARGE_IN', drained.resolve)
    const done = await turn.start(makeEvent({ tags: ['sc'] }))
    await turn.coordinator.waitForActiveTurn()
    assert.deepEqual(finish.mock.calls.map(call => call.arguments), [[true]])
    assert.equal(done.ok, !limited)
    assert.deepEqual(turn.context.getMemorySnapshot().pairs.map(p => [p.said, p.ending]),
      [[longSentence, limited ? 'truncated' : 'done']])
    assert.equal(turn.events.flatMap(e => e.type === 'control' ? e.text_chunk ?? '' : []).join(''), longSentence)
    assert.equal(turn.sentences.map(s => s.text).join(''), longSentence)
    assert.deepEqual(turn.deviceCalls, ['submit', 'end', 'speak_done'])
    assert.deepEqual(turn.coordinator.operatorStatus.recentPaid.map(p => p.outcome), [limited ? 'failed' : 'replied'])
    assert.equal(turn.coordinator.llmState === 'cooldown', limited)
    assert.equal(turn.coordinator.pendingCount, 0)
  })
}

for (const fault of ['none', 'observe', 'publish', 'trace', 'reject', 'missing'] as const) {
  test('a delayed SSE tail cannot change the stop result: ' + fault, async t => {
    const ack = deferred()
    const tail = deferred()
    const stopping = deferred()
    const errors = t.mock.method(console, 'error', () => {})
    t.after(() => { ack.resolve(); tail.resolve() })
    let stops = 0
    let requests = 0
    const turn = await setupTurn(t, async (req, res) => {
      req.resume()
      if (++requests > 1) {
        writeDelta(res, firstSentence)
        return finishStream(res)
      }
      res.write('data: {"choices":[{"delta":{"content":"已经说完。"},"finish_reason":"stop"}]}\n\n')
      await tail.promise
      res.end('data: [DONE]\n\n')
    }, {
      device: {
        ready: true, pid: 1, filler: () => false, async end() {},
        async submit() { return requests > 1 },
        async cutoff() {
          stops++
          stopping.resolve()
          await ack.promise
          if (fault === 'reject') throw Error('device refused stop')
          return fault !== 'missing'
        },
      },
      observe(source, event) {
        if (fault !== 'observe' || source !== 'hub') return
        if (event.type === 'speech_end') throw Error('stop observer')
        if (event.type === 'speak_done') return Promise.reject(Error('async completion observer'))
      },
    })
    if (fault === 'trace') {
      const note = turn.metrics.traces.note.bind(turn.metrics.traces)
      turn.metrics.traces.note = (key, code, fields) => {
        if (code === 'audio_error') throw Error('audio diagnostic')
        return note(key, code, fields)
      }
    }
    if (fault === 'publish') {
      const hub = turn.coordinator['hub']
      const publish = hub.publish.bind(hub)
      hub.publish = (event, audience) => {
        publish(event, audience)
        if (requests === 1 && ['speech_end', 'metrics', 'speak_done'].includes(event.type))
          return Promise.reject(Error('publish ' + event.type))
      }
    }
    const done = turn.start(makeEvent({ tags: ['sc'] }))
    await Promise.race([stopping.promise, done])
    assert.equal(stops, 1)
    assert.equal(turn.events.some(e => e.type === 'speak_done' || e.type === 'speech_end'), false)
    ack.resolve()
    // Leave a full event-loop turn before the provider lets LiveReply await the stop.
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(turn.events.filter(e => e.type === 'speech_end').length, fault === 'reject' || fault === 'missing' ? 0 : 1)
    assert.equal(turn.events.some(e => e.type === 'speak_done'), false)
    tail.resolve()
    assert.equal((await done).ok, false)
    await turn.coordinator.waitForActiveTurn()
    assert.deepEqual(turn.metrics.timings().turns.map(row => row.outcome), ['incomplete'])
    assert.deepEqual(turn.coordinator.operatorStatus.recentPaid.map(p => p.outcome), ['failed'])
    assert.deepEqual(turn.context.getMemorySnapshot().pairs.map(p => [p.ending, p.delivery]), [['truncated', 'caption_only']])
    assert.deepEqual(turn.deviceCalls, ['speak_done'])
    assert.equal(stops, 1)
    assert.equal(requests, 1)
    const log = errors.mock.calls.map(call => call.arguments.join(' ')).join('\n')
    if (fault === 'observe') {
      assert.match(log, /stop observer/)
      assert.match(log, /async completion observer/)
    }
    if (fault === 'publish') {
      for (const type of ['speech_end', 'metrics', 'speak_done']) assert.match(log, new RegExp('publish ' + type))
      assert.equal(turn.metrics.counters.get('turn.error') ?? 0, 0)
    }
    if (fault === 'trace') assert.match(log, /audio diagnostic/)
    if (fault === 'reject') assert.match(log, /device refused stop/)
    if (fault === 'missing') assert.match(log, /cutoff/)
    assert.ok((await turn.start(makeEvent({ uid: '2002' }))).ok)
  })
}

for (const hook of ['ended', 'speech_end']) test('playback ends before priority re-entry from ' + hook, async t => {
  const tail = deferred()
  t.after(tail.resolve)
  let cuts = 0
  let requests = 0
  const device = new DeviceSink(makeDummyConfig(), new Metrics(),
    event => { turn.coordinator.emit(event) },
    event => { if (event.type === 'ended') turn.notices.emit('ended') })
  const worker = Object.create(WorkerProcess.prototype)
  worker.send = async ({ type, id }: { type: string; id: string }) => {
    if (type === 'end') await device['receive'](worker, { type: 'ended', id, ts: Date.now() })
    if (type === 'cutoff') {
      cuts++
      await device['receive'](worker, { type: 'cutoff_done', id })
    }
  }
  device['worker'] = worker
  await device['receive'](worker, { type: 'ready' })
  await device['receive'](worker, { type: 'capacity', samples: 960 })
  const turn = await setupTurn(t, async (req, res) => {
    req.resume()
    if (++requests > 1) {
      writeDelta(res, secondSentence)
      return finishStream(res)
    }
    res.write('data: {"choices":[{"delta":{"content":"已播完。"},"finish_reason":"stop"}]}\n\n')
    await tail.promise
    res.end('data: [DONE]\n\n')
  }, { device })
  turn.notices.once(hook, () => {
    turn.window.accept(makeEvent({ id: 'paid', uid: '2002', tags: ['sc'] }))
    turn.window.flush()
    tail.resolve()
  })
  const first = await turn.start()
  assert.equal(cuts, 0)
  assert.equal(first.ok, true)
  await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2000) })
  await turn.coordinator.waitForActiveTurn()
  assert.equal(requests, 2)
  assert.deepEqual(turn.context.getMemorySnapshot().pairs.map(p => p.said), ['已播完。', secondSentence])
  assert.deepEqual(turn.coordinator.operatorStatus.recentPaid.map(p => p.outcome), ['replied'])
})

for (const loss of ['before', 'delayed', 'after']) test('device loss freezes the receipt before settlement: ' + loss, async t => {
  const confirmed = loss === 'after'
  let starts: number | undefined
  const worker = Object.create(WorkerProcess.prototype)
  worker.close = async () => {}
  let now = 10_000
  t.mock.method(performance, 'now', () => now)
  t.mock.method(Date, 'now', () => 1_700_000_000_000 + now)
  const sink = new DeviceSink(makeDummyConfig(), new Metrics(), () => {}, event => {
    if (event.type === 'ended') void sink.close()
  })
  sink['worker'] = worker
  await sink['receive'](worker, { type: 'ready' })
  await sink['receive'](worker, { type: 'capacity', samples: 960 })
  worker.send = async ({ type, id, index }: { type: string; id: string; index: number }) => {
    if (type === 'submit')
      await sink['receive'](worker, { type: 'played', id, index, ts: Date.now() + 200, latencyMs: 200 })
    if (type === 'end') {
      if (confirmed) {
        now += 300
        await sink['receive'](worker, { type: 'ended', id, ts: Date.now() })
      } else if (loss === 'delayed') {
        now += 500
        await sink['receive'](worker, { type: 'error', message: 'disconnected', ts: Date.now() - 500 })
      } else await sink.close()
      now += 500
      starts = turn.coordinator.replyPlayback?.starts.size
    }
  }
  const turn = await setupTurn(t, (_, res) => {
    writeDelta(res, firstSentence + '[emotion:sad]' + secondSentence)
    finishStream(res)
  }, { device: sink })
  t.after(() => sink.close())
  assert.equal((await turn.start(makeEvent({ tags: ['sc'] }))).ok, confirmed)
  assert.equal(starts, confirmed ? 2 : 0)
  assert.equal(turn.sentences.length, 2)
  assert.deepEqual(turn.context.getMemorySnapshot().pairs.map(p => [p.said, p.delivery]),
    confirmed ? [[firstSentence + secondSentence, 'spoken']] : [['', 'unconfirmed']])
  assert.equal(turn.coordinator.operatorStatus.recentPaid[0].outcome, confirmed ? 'replied' : 'failed')
})

test('an end reply after cutoff cannot confirm the tail sentence', async t => {
  const ending = deferred()
  const release = deferred()
  let cuts = 0
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    writeDelta(res, firstSentence)
    finishStream(res)
  }, {
    device: {
      ready: true, pid: 1, filler: () => false, async submit() {},
      async end() { ending.resolve(); await release.promise; return true },
      async cutoff() { cuts++ },
    },
  })
  const done = turn.start()
  await Promise.race([ending.promise, done])
  turn.coordinator.interrupt('operator')
  release.resolve()
  assert.equal((await done).cancelled, true)
  assert.equal(cuts, 1)
  assert.deepEqual(turn.context.getMemorySnapshot().pairs.map(p => [p.said, p.delivery]), [['', 'unconfirmed']])
})

for (const split of [false, true]) for (const future of [false, true]) {
  test('drain failure settles the SC once, split=' + split + ', future=' + future, async t => {
    const second = deferred()
    const cutoff = deferred()
    const ack = deferred()
    t.after(ack.resolve)
    const finish = t.mock.method(TurnTextStream.prototype, 'finish', () => {
      throw new Error('synthetic drain failure')
    }, { times: 1 })
    let requests = 0
    let stops = 0
    let played!: (id: string, ts: number, index?: number) => void
    const turn = await setupTurn(t, async (req, res) => {
      req.resume()
      if (++requests > 1) {
        writeDelta(res, firstSentence)
        return finishStream(res)
      }
      writeDelta(res, '[emotion:happy]' + firstSentence + '[emotion:sad]' + secondSentence + '[emotion:happy]尾段')
      await second.promise
      if (!split) return finishStream(res)
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
      await cutoff.promise
      res.end('data: [DONE]\n\n')
    }, {
      device: {
        bindPlayback(callback) { played = callback },
        ready: true, pid: 0, filler: () => false, async end() {},
        async cutoff() { stops++; cutoff.resolve(); await ack.promise },
        async submit(_, { id, index }) {
          const ts = Date.now() + (index === 1 && future ? 10000 : -10)
          played(id, ts, index)
          if (index === 1) second.resolve()
        },
      },
    })
    const done = turn.start(makeEvent({ tags: ['sc'] }))
    await Promise.race([cutoff.promise, done])
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.ok(!turn.events.some(e => e.type === 'speak_done'))
    ack.resolve()
    assert.equal((await done).ok, false)
    await turn.coordinator.waitForActiveTurn()
    assert.equal(finish.mock.callCount(), 1)
    assert.equal(stops, 1)
    assert.deepEqual(turn.context.getMemorySnapshot().pairs.map(p => [p.ending, p.delivery, p.said]),
      [['truncated', future ? 'unconfirmed' : 'partial', future ? '' : firstSentence]])
    assert.deepEqual(turn.events.filter(e => e.type === 'metrics' || e.type === 'speak_done').map(e => e.type),
      ['metrics', 'speak_done'])
    assert.deepEqual(turn.metrics.timings().turns.map(row => row.outcome), ['incomplete'])
    assert.deepEqual(turn.coordinator.operatorStatus.recentPaid.map(row => row.outcome), ['failed'])
    assert.equal(turn.coordinator.pendingCount, 0)
    assert.equal(requests, 1)
    assert.ok((await turn.start(makeEvent({ uid: '2002' }))).ok)
  })
}

test('a failed text flush cancels synthesis before late PCM can reach the device', async t => {
  const started = deferred()
  const release = deferred()
  let signal!: AbortSignal
  const turn = await setupTurn(t, async (req, res) => {
    req.resume()
    writeDelta(res, firstSentence + secondSentence + '留在安全过滤器里的尾段')
    await started.promise
    finishStream(res)
  }, {
    blockedWords: ['不会匹配'],
    async *synthesize(_, abort) {
      signal = abort
      started.resolve()
      await release.promise
      yield { samples, sampleRate: audioFormat.sampleRate }
    },
  })
  t.mock.method(TurnTextStream.prototype, 'finish', () => { throw Error('synthetic flush failure') })
  const completion = turn.start()
  await Promise.race([started.promise, completion])
  if (!signal.aborted) await once(signal, 'abort', { signal: AbortSignal.timeout(2000) })
  await new Promise<void>(resolve => setImmediate(resolve))
  const beforeRelease = { busy: turn.coordinator.operatorStatus.busy, calls: turn.deviceCalls.slice() }
  release.resolve()
  assert.equal((await completion).ok, false)
  assert.equal(signal.aborted, true)
  assert.deepEqual(beforeRelease, { busy: true, calls: [] })
  assert.deepEqual(turn.deviceCalls, ['speak_done'])
})

test('a synchronous stop at first PCM prevents the first device write', async t => {
  const turn = await setupTurn(t, (_, res) => {
    writeDelta(res, firstSentence)
    finishStream(res)
  })
  turn.metrics.traces.note = (_, code) => {
    if (code === 'submit') turn.coordinator.interrupt('operator')
  }
  assert.ok((await turn.start()).cancelled)
  assert.deepEqual(turn.deviceCalls, ['cutoff', 'speak_done'])
})

test('operator latency distinguishes reasoning, first PCM, acceptance and the first scheduled playout', async t => {
  let played!: (id: string, ts: number, index?: number) => void
  const turn = await setupTurn(t, (_, response) => {
    response.write('data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n')
    writeDelta(response, '[emotion:happy] ')
    writeDelta(response, firstSentence)
    finishStream(response)
  }, {
    device: {
      bindPlayback(callback) { played = callback },
      ready: true, pid: 0, filler: () => false,
      async submit(_, sentence, _signal, written) {
        written!()
        for (const latencyMs of [50, 500]) {
          played(sentence.id, Date.now() + latencyMs)
        }
        return true
      },
      async end() {}, async cutoff() {},
    },
  })
  const done = await turn.start()
  assert.deepEqual(turn.events.flatMap(e => e.type === 'control' ? [e.gaze_target] : []),
    ['danmaku_box', 'danmaku_box', 'danmaku_box', 'camera'])
  const { turns, percentiles } = turn.metrics.timings()
  assert.equal(turns.length, 1)
  assert.equal(turns[0].id, done.id)
  const { stages } = turns[0]
  for (const [key, value] of Object.entries(stages)) assert.ok(value !== null && value >= 0, key)
  assert.ok(stages.device! >= 49 && stages.device! < 250)
  assert.ok(stages.total! > done.firstAudioMs!)
  assert.equal(percentiles.total.p95, stages.total)
})

test('an accepted write without a device report leaves playout unknown and keeps the last 100 turns', async t => {
  const turn = await setupTurn(t, (_, response) => {
    writeDelta(response, firstSentence)
    finishStream(response)
  })
  const done = await turn.start()
  assert.equal(typeof done.firstAudioMs, 'number')
  const [sample] = turn.metrics.timings().turns
  assert.equal(sample.stages.total, null)
  for (let i = 1; i <= 100; i++) {
    turn.metrics.recordTurn({ ...sample, id: String(i), stages: { ...sample.stages, window: i } })
  }
  const { turns, percentiles } = turn.metrics.timings()
  assert.equal(turns.length, 100)
  assert.equal(turns.at(-1)?.id, '100')
  assert.deepEqual(percentiles.window, { n: 100, p50: 50, p95: 95 })
  assert.deepEqual(percentiles.total, { n: 0, p50: null, p95: null })
})

test('filler reaches the device only when an LLM key is configured', async t => {
  const filler = t.mock.fn(() => true)
  const { coordinator } = await setupTurn(t, () => assert.fail(), {
    device: { ready: true, pid: 0, filler, async submit() {}, async end() {}, async cutoff() {} },
  })
  delete process.env.DEEPSEEK_API_KEY
  assert.equal(coordinator.canTriggerFiller('without-key'), false)
  assert.equal(filler.mock.callCount(), 0)
  process.env.DEEPSEEK_API_KEY = 'turn-test-key'
  assert.equal(coordinator.canTriggerFiller('with-key'), true)
  assert.equal(filler.mock.callCount(), 1)
})

test('TurnCoordinator zero PCM fails the turn without consuming the viewer reply slot', async t => {
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, firstSentence)
    finishStream(response)
  }, { async *synthesize() {} })
  const markReplied = t.mock.method(turn.window, 'markReplied')
  const done = await turn.start()
  assert.equal(done.ok, false)
  assert.equal(done.cancelled, false)
  assert.equal(done.firstAudioMs, null)
  assert.equal(markReplied.mock.callCount(), 0)
  assert.deepEqual(turn.context.exportState().profiles, {})
  assert.deepEqual(turn.deviceCalls, ['speak_done'])
  assert.equal(done.captionOnly, true)
  const pair = turn.context.getMemorySnapshot().pairs[0]
  assert.equal(pair.delivery, 'caption_only')
  assert.equal(pair.captionChars, firstSentence.length)
  assert.equal(pair.said, '')
  const prompt = turn.context.assemble(makeEvent(), [], baseSettings)
  assert.match(prompt.at(-2)!.content, /仅发送字幕/)
  assert.ok(!JSON.stringify(prompt).includes(firstSentence))
})

test('English gaps and numbers survive split deltas, merged sentences and word breaks through playback', async t => {
  for (const [reply, count] of [
    ['I have 12 coins. I saved 25%.', 1],
    ['I remember the first sentence. Can you stop the second one?', 2],
    ['That trophy belongs to whoever can find the biggest pile of 12 coins. Save 25% for later.', 2],
    ['Find the [emotion:happy]biggest prize.', 2],
    ['One[emotion:sad]word.', 2],
  ] as const) {
    const turn = await setupTurn(t, (_, res) => {
      for (const ch of reply) writeDelta(res, ch)
      finishStream(res)
    }, { ttsPlaybackMode: 'adaptive', blockedWords: ['unrelated'] })
    assert.ok((await turn.start()).ok)
    const visible = reply.replace(/\[emotion:\w+\]/gu, '')
    assert.equal(turn.events.flatMap(e => e.type === 'control' ? e.text_chunk ?? '' : []).join(''), visible)
    assert.equal(turn.sentences.length, count)
    assert.equal(turn.sentences.map(s => s.text).join(''), visible)
    assert.equal(turn.submissions.map(s => s.sentence.text).join(''), visible)
    assert.equal(turn.context.getMemorySnapshot().pairs[0].said, visible)
  }
})

test('device end confirms only successful TTS segments when one has no PCM', async t => {
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    writeDelta(res, '[emotion:happy]' + firstSentence + '[emotion:sad]' + secondSentence)
    finishStream(res)
  }, {
    async *synthesize(sentence) {
      if (sentence.index === 0) yield { samples, sampleRate: audioFormat.sampleRate }
    },
  })
  const done = await turn.start()
  assert.equal(done.ok, false)
  assert.equal(done.captionOnly, undefined)
  const pair = turn.context.getMemorySnapshot().pairs[0]
  assert.equal(pair.delivery, 'partial')
  assert.equal(pair.said, firstSentence)
  assert.ok(!JSON.stringify(turn.context.assemble(makeEvent(), [], baseSettings)).includes(secondSentence))
})

for (const traceFault of [false, true]) for (const future of [false, true])
test(`interrupt only credits a preceding segment after playout, future=${future}, traceFault=${traceFault}`, async t => {
  const second = deferred()
  let played!: (id: string, ts: number, index?: number) => void
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    writeDelta(res, '[emotion:happy]' + firstSentence + '[emotion:sad]' + secondSentence)
    finishStream(res)
  }, {
    device: {
      bindPlayback(callback) { played = callback },
      ready: true, pid: 0, filler: () => false, async end() {}, async cutoff() {},
      async submit(_, { id, index }, signal) {
        const ts = Date.now() + (index === 1 && future ? 10000 : -10)
        played(id, ts, index)
        if (index === 1) {
          // A stage-only projection must not confirm another sentence.
          turn.coordinator.emit({ type: 'playback_start', id, index: 2, ts: Date.now() - 10, latencyMs: 0 })
          second.resolve()
          await once(signal, 'abort')
        }
      },
    },
  })
  const errors = t.mock.method(console, 'error', () => {})
  if (traceFault) {
    const note = turn.metrics.traces.note.bind(turn.metrics.traces)
    turn.metrics.traces.note = (key, code, fields) => {
      if (code === 'playout' && fields?.segmentIndex === 1) throw Error('second playout')
      return note(key, code, fields)
    }
  }
  const done = turn.start()
  await Promise.race([second.promise, done.then(() => assert.fail('expected second segment'))])
  assert.equal(errors.mock.calls.some(call => call.arguments.join(' ').includes('second playout')), traceFault)
  const playback = turn.coordinator.replyPlayback!
  assert.equal(playback.accepted, true)
  assert.deepEqual([...playback.starts.keys()], future ? [0] : [0, 1])
  playback.starts.clear() // A reader only owns a copy.
  await turn.coordinator.handleCommand({ type: 'BARGE_IN', scope: 'current', requestId: 'stop' })
  assert.ok((await done).cancelled)
  const pair = turn.context.getMemorySnapshot().pairs[0]
  assert.equal(pair.delivery, future ? 'unconfirmed' : 'partial')
  assert.equal(pair.said, future ? '' : firstSentence)
  const reply = turn.context.assemble(makeEvent(), [], baseSettings).at(-2)!.content
  assert.match(reply, /被打断/)
  assert.equal(reply.includes(firstSentence), !future)
  assert.ok(!reply.includes(secondSentence))
})

test('TurnCoordinator streams danmaku through the LLM, TTS and device before speak_done', async t => {
  let body = ''
  const turn = await setupTurn(t, async (request, response) => {
    request.setEncoding('utf8')
    for await (const part of request) body += part
    writeDelta(response, '[emot')
    writeDelta(response, 'ion:happy]' + firstSentence + '[emotion:sad]' + secondSentence)
    finishStream(response)
  })
  const uid = '1001'
  const viewer = makeEvent({ uid, text: '今天直播聊什么？' })
  const done = await turn.start(viewer)
  assert.equal(done.ok, true)
  assert.equal(done.cancelled, false)
  assert.equal(typeof done.firstAudioMs, 'number')
  assert.deepEqual(Object.keys(done).sort(), ['cancelled', 'firstAudioMs', 'id', 'ok', 'type'])
  assert.deepEqual(JSON.parse(JSON.parse(body).messages.at(-1).content).selected, {
    kind: 'chat', nickname: viewer.nickname, text: viewer.text,
  })
  assert.equal(turn.context.getMemorySnapshot().pairs[0].kind, 'chat')
  assert.deepEqual(turn.sentences.map(({ id, index, text, emotion }) => [id, index, text, emotion]), [
    [done.id, 0, firstSentence, 'happy'],
    [done.id, 1, secondSentence, 'sad'],
  ])
  const visible = turn.events.flatMap(event =>
    event.type === 'control' && event.text_chunk !== undefined ? [[event.emotion_tag, event.text_chunk]] : []
  )
  assert.deepEqual(visible, [
    ['happy', firstSentence],
    ['sad', secondSentence],
  ])
  assert.deepEqual(turn.events.flatMap(e => e.type === 'control' ? [e.gaze_target] : []),
    ['danmaku_box', 'camera', 'camera'])
  assert.deepEqual(turn.submissions.map(({ chunk }) => [...chunk.samples]), [[0.25, -0.5], [0.25, -0.5]])
  assert.deepEqual(turn.deviceCalls, ['submit', 'submit', 'end', 'speak_done'])
  assert.equal(turn.context.getMemorySnapshot().pairs[0].delivery, 'spoken')
  assert.equal(turn.context.getMemorySnapshot().pairs[0].said, firstSentence + secondSentence)
  assert.equal(turn.events.filter(event => event.type === 'THINKING_END').length, 1)
  assert.equal(turn.context.exportState().profiles[uid].hitCount, 1)
})

test('TurnCoordinator BARGE_IN aborts upstream and waits for device cutoff before speak_done', async t => {
  const disconnected = new EventEmitter()
  const cutoff = new EventEmitter()
  const cutoffAcknowledged = once(cutoff, 'ack', { signal: AbortSignal.timeout(2500) }).then(() => {})
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    response.once('close', () => disconnected.emit('close'))
    writeDelta(response, firstSentence)
  }, { cutoffAcknowledged })
  const submitted = once(turn.notices, 'submit', { signal: AbortSignal.timeout(2000) })
  const closed = once(disconnected, 'close', { signal: AbortSignal.timeout(2000) })
  const completion = turn.start()
  await submitted
  await turn.coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'operator' })
  await closed
  assert.deepEqual(turn.deviceCalls, ['submit', 'cutoff'])
  cutoff.emit('ack')
  const done = await completion
  assert.equal(turn.submissions[0].signal.aborted, true)
  assert.equal(done.ok, false)
  assert.equal(done.cancelled, true)
  assert.deepEqual(turn.deviceCalls, ['submit', 'cutoff', 'speak_done'])
  assert.ok(turn.events.some(event => event.type === 'BARGE_IN' && event.id === done.id))
  assert.deepEqual(turn.context.exportState().profiles, {})
})

for (const next of ['captions', 'interrupt', 'auth', 'blocked']) {
  test(`TTS failure cuts off immediately and shares the cutoff with subsequent ${next}`, async t => {
    let stream!: ServerResponse
    const cutoff = deferred()
    const ack = deferred()
    const submitted = deferred()
    t.after(() => ack.resolve())
    const calls: string[] = []
    const turn = await setupTurn(t, (request, response) => {
      request.resume()
      stream = response
      writeDelta(response, longSentence)
    }, {
      async *synthesize(_sentence, _signal, _onFailure, onFatal) {
        if (next === 'blocked') {
          void submitted.promise.then(() => onFatal!(new Error('worker exited during submit')))
        }
        yield { samples, sampleRate: audioFormat.sampleRate }
        throw new Error('synthetic TTS failure')
      },
      device: {
        ready: true, pid: 0, filler: () => next === 'auth',
        async submit(_chunk, _sentence, signal) {
          calls.push('submit')
          if (next === 'blocked') {
            submitted.resolve()
            await once(signal, 'abort', { signal: AbortSignal.timeout(2000) })
          }
        },
        async end() { calls.push('end') },
        async cutoff() {
          calls.push('cutoff')
          cutoff.resolve()
          await ack.promise
        },
      },
    })
    const completion = turn.start()
    // Keep SSE open until queued audio has been revoked.
    await Promise.race([cutoff.promise, completion])
    assert.deepEqual(calls, ['submit', 'cutoff'])
    assert.equal(turn.events.some(e => e.type === 'speech_end'), false)
    if (next === 'interrupt') await turn.coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'op' })
    else if (next === 'auth') stream.end('data: {"status":401,"error":{"message":"expired"}}\n\n')
    else {
      const ended = once(turn.notices, 'speech_end', { signal: AbortSignal.timeout(1500) })
      ack.resolve()
      await ended
      const caption = once(turn.notices, 'control', { signal: AbortSignal.timeout(1500) })
      writeDelta(stream, secondSentence)
      finishStream(stream)
      assert.equal((await caption)[0].text_chunk, secondSentence)
    }
    assert.equal(turn.events.some(e => e.type === 'speak_done'), false)
    ack.resolve()
    const done = await completion
    assert.equal(done.ok, false)
    assert.equal(done.cancelled, next === 'interrupt')
    assert.deepEqual(calls, ['submit', 'cutoff'])
    assert.equal(turn.events.filter(e => e.type === 'speech_end').length, next === 'interrupt' ? 0 : 1)
    if (next === 'auth') assert.equal(turn.metrics.counters.get('llm.error.401'), 1)
    assert.deepEqual(turn.context.exportState().profiles, {})
  })
}

test('B04 provider truncation still plays the prefix without counting a completed viewer reply', async t => {
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, firstSentence)
    response.end('data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n')
  })
  const viewer = makeEvent({ uid: '2036', text: '我喜欢喝茶' })
  const done = await turn.start(viewer)
  assert.equal(done.ok, false)
  assert.equal(done.cancelled, false)
  assert.deepEqual(turn.deviceCalls, ['submit', 'end', 'speak_done'])
  assert.equal(turn.metrics.faults.has('llm_cut'), true)
  assert.equal(turn.metrics.counters.get('llm.incomplete'), 1)
  assert.equal(turn.context.exportState().profiles['2036'], undefined)
  assert.equal(turn.window.isCoolingDown('2036'), false)
})

test('B02 a partial TTS sentence allows the next sentence to play but keeps the live turn incomplete', async t => {
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, longSentence)
    writeDelta(response, secondSentence)
    finishStream(response)
  }, {
    async *synthesize(sentence, _signal, onFailure) {
      yield { samples, sampleRate: audioFormat.sampleRate }
      if (sentence.index === 0) onFailure!('partial')
    },
  })

  const viewer = makeEvent({ uid: '2037', text: '我喜欢喝茶' })
  const done = await turn.start(viewer)
  assert.equal(done.ok, false)
  assert.equal(done.cancelled, false)
  assert.deepEqual(turn.submissions.map(item => item.sentence.index), [0, 1])
  assert.deepEqual(turn.deviceCalls, ['submit', 'submit', 'end', 'speak_done'])
  assert.equal(turn.context.exportState().profiles['2037'], undefined)
  assert.equal(turn.window.isCoolingDown('2037'), false)
})

test('TurnCoordinator terminates a turn after the device worker stalls while draining audio', async t => {
  const metrics = new Metrics()
  const notices = new EventEmitter()
  const device = new DeviceSink(makeDummyConfig(), metrics, () => {}, event => {
    notices.emit(String(event.type))
  }, null, {
    stallMs: 75,
    workerArgs: ['-e', [
      "const lines = require('node:readline').createInterface({ input: process.stdin })",
      "console.log(JSON.stringify({type:'ready'}))",
      "console.log(JSON.stringify({type:'capacity',samples:960}))",
      "lines.on('line', line => {",
      "  const {type} = JSON.parse(line)",
      "  if (type === 'end') console.log(JSON.stringify({type:'stalled'}))",
      "  if (type === 'close') process.exit(0)",
      "})",
    ].join('\n')],
  })
  t.after(() => device.close())
  const ready = once(notices, 'ready', { signal: AbortSignal.timeout(2500) })
  device.start()
  await ready
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, firstSentence)
    finishStream(response)
  }, { device })
  const stalled = once(notices, 'stalled', { signal: AbortSignal.timeout(2500) })
  const completion = turn.start()
  await stalled
  const done = await completion
  assert.equal(done.cancelled, false)
  assert.equal(done.ok, false)
  assert.ok(metrics.faults.has('device_down'))
  assert.equal(turn.events.filter(event => event.type === 'speak_done').length, 1)
  assert.deepEqual(turn.context.exportState().profiles, {})
})

test('M38 gift descriptions do not populate viewer profiles', async t => {
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    writeDelta(response, firstSentence)
    finishStream(response)
  })
  const done = await turn.start(makeEvent({ tags: ['gift'], uid: '3010', text: '我叫礼物描述' }))
  assert.equal(done.ok, true)
  assert.deepEqual(turn.context.exportState().profiles, {})
})
