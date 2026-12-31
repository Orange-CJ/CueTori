import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { budgetMs, initial, replyLimits } from '../contracts/index'
import { Window, priority } from '../server/Window'
import { normalizeWorld } from '../server/input/bilibili'
import { Metrics } from '../server/Metrics'
import { TurnRuntime } from '../server/TurnRuntime'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'
import { writeDelta, finishStream } from './fixtures/sse'
import { firstSentence, longSentence, deferred, setupTurn, observedWindow } from './fixtures/turn'
import { setupCoordinator } from './fixtures/coordinator'

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

function unattachedCoordinator() {
  return new TurnRuntime({ initialSettings: baseSettings, initialStageState: {},
    config: makeDummyConfig(), shutdownSignal: new AbortController().signal, metrics: new Metrics(),
    device: { filler: () => false },
  } as any)
}

test('a coordinator can report pending count and close before attachment', () => {
  const c = unattachedCoordinator()
  assert.equal(c.pendingCount, 0)
  c.close()
})

test('a second attachment cannot replace a paused queue or lose its receipts', async t => {
  const { coordinator: c, window } = await setupTurn(t, () => assert.fail())
  await c.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  window.accept(makeEvent({ tags: ['sc'] }))
  window.flush()
  assert.throws(() => c.attach({ publish() {}, updateSettings() {}, updateStageState() {} }), /already attached/)
  assert.equal(c.pendingCount, 1)
  c.close()
  assert.deepEqual(c.operatorStatus.recentPaid.map(p => p.outcome), ['cancelled'])
  assert.equal(window.inputs['inFlight'].size, 0)
})

test('a model hold during manual reply wins even with a filler stop outstanding', async t => {
  const stop = deferred()
  const { coordinator: c, window, metrics, events } = await setupTurn(t, () => assert.fail('model entered hold'), {
    device: { ready: true, pid: 1, filler: () => true, cutoff: () => stop.promise,
      async submit() { assert.fail('audio entered hold') }, async end() {} },
  })
  window.accept(makeEvent({ tags: ['sc'] }))
  await c.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  window.flush()
  const id = c.operatorStatus.waiting[0].id
  let hold: Promise<() => void> | undefined
  const note = metrics.traces.note.bind(metrics.traces)
  t.mock.method(metrics.traces, 'note', (...args: Parameters<typeof note>) => {
    note(...args)
    if (args[1] === 'reply') hold = c.holdSpeech()
  })
  await c.handleCommand({ type: 'QUEUE_CONTROL', op: 'reply', id, requestId: 'r' })
  stop.resolve()
  assert.ok(hold)
  await hold
  assert.equal(c.operatorStatus.busy, false)
  assert.equal(c.operatorStatus.waiting[0].id, id)
  assert.equal(events.some(e => e.type === 'STATE_THINKING' || e.type === 'speak_done'), false)
})

test('cross-window gift aliases exist before the first merge can clear the queue', async t => {
  const { coordinator: c, window, metrics } = await setupTurn(t, () => assert.fail())
  const receipts: (readonly string[])[] = []
  metrics.paidFact = fact => { if (fact.type === 'receipt') receipts.push(fact.keys) }
  await c.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  const gift = (id: string) => window.accept(makeEvent({ id, uid: 'giver', tags: ['gift'], text: '送出 鲜花 ×1' }))
  gift('A')
  window.flush()
  const merge = metrics.traces.merge.bind(metrics.traces)
  t.mock.method(metrics.traces, 'merge', (...args: Parameters<typeof merge>) => {
    merge(...args)
    c.close()
  }, { times: 1 })
  gift('B')
  gift('C')
  window.flush()
  const [row] = c.operatorStatus.recentPaid
  assert.deepEqual(receipts, [['A', 'B', 'C']])
  assert.equal(row.outcome, 'cancelled')
  assert.equal(metrics.traces.read(row.id)?.outcome, row.outcome)
  assert.equal(window.inputs['inFlight'].size, 0)
})

test('B3 cooldown preserves pending priority and delays run without empty UI events', async () => {
  const c = unattachedCoordinator()
  const internal = c as any
  const runs: string[] = []
  internal.run = async (d: any) => { runs.push(d.selected.id) }
  internal.mutedUntil = performance.now() + 80
  const window = c.attach({ publish() {}, updateSettings() {}, updateStageState() {} })
  try {
    for (const id of ['gift', 'chat'] as const) {
      window.accept(makeEvent({ id, uid: id, tags: [id] }))
      window.flush()
    }
    assert.deepEqual(runs, [])
    await delay(120)
    assert.deepEqual(runs, ['gift'])
  } finally { c.close() }
})

test('paused queue retains distinct candidates, counts displaced windows and supports a single manual reply', async t => {
  const turn = await setupTurn(t, (req, res) => { req.resume(); writeDelta(res, firstSentence); finishStream(res) })
  const c = turn.coordinator
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
  for (let i = 0; i < 80; i++) turn.window.accept(makeEvent({ uid: String(i + 1), text: '消息' + i }))
  const waiting = () => c.operatorStatus.waiting
  assert.deepEqual(waiting().map(row => row.text), ['消息72', '消息64', '消息56'])
  assert.equal(turn.metrics.counters.get('drop.pending_replaced'), 7)
  assert.equal(turn.metrics.counters.get('queue.discarded_inputs'), 56)
  const id = waiting()[2].id
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pin', op: 'pin', id })
  assert.equal(waiting()[0].id, id)
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'skip', op: 'skip', id: waiting()[1].id })
  const done = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2000) })
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'one', op: 'reply', id })
  assert.equal((await done)[0].id, id)
  assert.equal(c.operatorStatus.paused, true)
  assert.equal(c.pendingCount, 1)
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'stale', op: 'reply', id })
  assert.ok(turn.events.some(e => e.type === 'ack' && e.requestId === 'stale' && !e.ok))
  const next = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2000) })
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'resume', op: 'resume' })
  assert.ok((await next)[0].ok)
  assert.equal(c.pendingCount, 0)
})

test('model change holds the queue through cutoff, keeps paid work and restores a manual pause', async t => {
  const gate = deferred()
  const device = { ready: true, pid: 42, filler: () => true, async submit() {}, async end() {}, cutoff: () => gate.promise }
  const turn = await setupTurn(t, (req, res) => { req.resume(); writeDelta(res, firstSentence); finishStream(res) }, { device })
  const c = turn.coordinator
  t.after(() => gate.resolve())
  assert.ok(c.canTriggerFiller('intro'))
  let settled = false
  const stopping = c.holdSpeech().then(release => {
    settled = true
    return release
  })
  turn.window.accept(makeEvent({ tags: ['sc'] }))
  turn.window.flush()
  const [item] = c.operatorStatus.waiting
  assert.ok(item)
  assert.equal(c.canTriggerFiller('next'), false)
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'try', op: 'reply', id: item.id })
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'unpause', op: 'resume' })
  await c.handleCommand({ type: 'PREVIEW', requestId: 'preview', voice: 'bench' })
  assert.equal((await c.handleDemo({ type: 'speak', text: firstSentence, emotion: 'happy' })).ok, false)
  assert.equal(turn.events.filter(e => e.type === 'ack' && !e.ok).length, 3)
  assert.equal(settled, false)
  gate.resolve()
  const release = await stopping
  assert.equal(c.operatorStatus.waiting[0].id, item.id)
  const done = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  release()
  assert.equal((await done)[0].id, item.id)
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
  const second = await c.holdSpeech()
  release()
  await assert.rejects(c.holdSpeech(), /unavailable/)
  second()
  assert.equal(c.operatorStatus.paused, true)
})

test('model change waits for filler cutoff even when an outstanding run fails first', async t => {
  const gate = deferred()
  const device = { ready: true, pid: 42, filler: () => true, async submit() {}, async end() {}, cutoff: () => gate.promise }
  const { coordinator: c } = await setupTurn(t, () => assert.fail(), { device })
  t.after(() => gate.resolve())
  assert.ok(c.canTriggerFiller('intro'))
  Object.assign(c, { activeRun: Promise.reject(Error('run failed')) })
  let settled = false
  const stopped = assert.rejects(c.holdSpeech(), /run failed/).then(() => { settled = true })
  await new Promise(done => setImmediate(done))
  assert.equal(settled, false)
  gate.resolve()
  await stopped
  assert.equal(c.operatorStatus.paused, false)
})

test('model hold cannot be granted after close during filler cutoff', async t => {
  const gate = deferred()
  const device = { ready: true, filler: () => true, async submit() {}, async end() {}, cutoff: () => gate.promise }
  const { coordinator: c } = await setupTurn(t, () => assert.fail(), { device })
  assert.ok(c.canTriggerFiller('intro'))
  const hold = c.holdSpeech()
  c.close()
  gate.resolve()
  await assert.rejects(hold, /Speech hold unavailable/)
  assert.equal(c['speechHeld'], false)
})

test('model change rejects a replacement device even with a reused PID', async t => {
  const device = { ready: true, pid: 1, generation: 1, filler: () => true,
    async submit() {}, async end() {}, async cutoff() { this.generation++ } }
  const { coordinator: c } = await setupTurn(t, () => assert.fail(), { device })
  assert.ok(c.canTriggerFiller('intro'))
  await assert.rejects(c.holdSpeech(), /device changed/)
  assert.equal(c.operatorStatus.paused, false)
})

const chat = (id: string, uid: string, text: string) => makeEvent({ id, uid, nickname: uid, text })

for (const order of ['AB', 'BA']) test('SC replaces even a hidden mention before promotion: ' + order, async t => {
  const { coordinator, window, context } = await setupTurn(t, (req, res) => {
    req.resume(); writeDelta(res, firstSentence); finishStream(res)
  })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  for (const uid of 'AB') window.accept({ ...chat('at' + uid, uid, '@' + uid), tags: ['chat', 'mention'] })
  window.flush()
  for (const uid of order) window.accept({ ...chat('sc' + uid, uid, 'SC' + uid), tags: ['sc'] })
  window.flush()
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'r' })
  for (let i = 0; i < 2 && coordinator.operatorStatus.busy; i++) await coordinator.waitForActiveTurn()
  assert.equal(coordinator.operatorStatus.busy, false)
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), [...order].map(uid => 'sc' + uid))
})

for (const phase of ['fresh', 'expired', 'updated', 'mention', 'keyword'] as const)
test('chat beside an SC keeps its own deadline and viewer ownership: ' + phase, async t => {
  const prompts: string[][] = []
  const { coordinator, window, context, metrics } = await setupTurn(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { selected, otherViewers } = JSON.parse(JSON.parse(body).messages.at(-1).content)
    prompts.push([selected, ...otherViewers].map(event => event.text))
    writeDelta(res, firstSentence); finishStream(res)
  })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  window.accept(chat('old', 'C', '旧问题？'))
  window.flush()
  now += 500
  const arrived = now
  const peer = chat('peer', 'C', '新问题？')
  if (phase === 'mention' || phase === 'keyword') peer.tags = ['chat', phase]
  window.accept(peer)
  now += 250
  window.accept({ ...chat('sc', 'A', 'SC'), tags: ['sc'] })
  window.flush()
  assert.deepEqual(coordinator.operatorStatus.waiting.map(row => row.text), ['SC'])
  const protectedPeer = phase === 'mention' || phase === 'keyword'
  const updated = phase === 'updated'
  const admitted = phase === 'fresh' || protectedPeer
  if (updated || protectedPeer) {
    now += 500
    window.accept(chat('new', 'C', '最新问题？'))
    window.flush()
  } else now = arrived + replyLimits.chatMs - (phase === 'fresh' ? 1 : 0)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'r' })
  for (let i = 0; i < 2 && coordinator.operatorStatus.busy; i++) await coordinator.waitForActiveTurn()
  assert.deepEqual(prompts, admitted ? [['SC', '新问题？']] : updated ? [['SC'], ['最新问题？']] : [['SC']])
  const outcomes = metrics.traces.list('recent').filter(row => row.kind === 'chat').map(row => row.outcome)
  assert.ok(outcomes.includes(admitted ? 'peer' : updated ? 'replied' : 'pending_expired'))
  assert.equal(outcomes.includes('pending_lower_priority'), protectedPeer)
  assert.equal(outcomes.filter(outcome => outcome === 'pending_replaced').length, updated ? 2 : 1)
  assert.equal(metrics.counters.get('queue.discarded_inputs'), phase === 'fresh' ? 1 : 2)
  const idle = context.assemble(makeEvent(), [], coordinator.currentSettings, { proactiveTopic: '暖场' })
  assert.deepEqual(JSON.parse(idle.at(-1)!.content).unselectedQuestions,
    admitted ? [{ text: '新问题？', occurrences: 1 }] : undefined)
})

test('one burst of identical questions creates a single reply with the newest eligible speaker', async t => {
  let calls = 0
  const { coordinator, window, context } = await setupTurn(t, (req, res) => {
    calls++
    req.resume()
    writeDelta(res, firstSentence)
    finishStream(res)
  })
  const size = initial.windowSize ** 2
  for (let i = 0; i <= size; i++) window.accept(chat('b' + i, 'u' + i, 'Q'))
  assert.equal(coordinator.operatorStatus.busy, false)
  window.flush()
  await coordinator.waitForActiveTurn()
  assert.equal(calls, 1)
  assert.deepEqual(context.getMemorySnapshot().pairs.map(pair => pair.nickname), ['u' + size])
})

test('an unrelated withdrawal cannot delay closing a window when space opens', async t => {
  const { coordinator, window, metrics } = await setupTurn(t, () => assert.fail())
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const tick = (ms: number) => { now += ms; t.mock.timers.tick(ms) }
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'pause' })
  for (const uid of '123456') window.accept(makeEvent({ id: uid, uid, tags: ['sc'] }))
  window.flush()
  for (const uid of 'ABCDEFGH') window.accept(chat(uid, uid, uid))
  tick(1)
  coordinator.revokeEvents(['unrelated'])
  tick(49)
  assert.ok(window.hasCandidates)
  tick(1)
  coordinator.revokeEvents(['1', '2'])
  tick(1)
  assert.equal(window.hasCandidates, false)
  tick(8)
  window.accept(chat('I', 'I', 'I'))
  tick(400)
  assert.deepEqual(coordinator.operatorStatus.waiting.slice(-2).map(r => r.nickname), ['I', 'A'])
  assert.equal(metrics.counters.get('queue.discarded_inputs') ?? 0, 0)
})

test('only a real gate change wakes a full mixed window with no waiting replies', async t => {
  const { coordinator, window } = await setupTurn(t, (req, res) => {
    req.resume(); writeDelta(res, firstSentence); finishStream(res)
  })
  const prepare = t.mock.method(coordinator['queue'], 'prepare')
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const tick = (ms: number) => { now += ms; t.mock.timers.tick(ms) }
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'pause' })
  for (const uid of '1234567') window.accept(makeEvent({ uid, tags: ['sc'] }))
  window.accept(chat('C', 'C', 'Q'))
  tick(1)
  coordinator.revokeEvents(['unrelated'])
  tick(49)
  assert.equal(prepare.mock.callCount(), 1)
  assert.equal(coordinator.pendingCount, 0)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'resume' })
  assert.ok(window.hasCandidates)
  tick(1)
  assert.equal(prepare.mock.callCount(), 2)
  assert.equal(window.hasCandidates, false)
  assert.equal(coordinator.pendingCount, replyLimits.pending)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'hold' })
  await coordinator.waitForActiveTurn()
})

test('a non-stringifiable filter failure cannot strand the FIFO', async t => {
  const logs = t.mock.method(console, 'error', () => {})
  const selected: string[] = []
  const window = observedWindow(new Metrics(), item => selected.push(item.selected.id), () => false,
    undefined, async event => {
      if (event.id === 'reject') throw Object.create(null)
      if (event.id === 'defer') return () => { throw Object.create(null) }
      return event
    })
  t.after(() => window.close())
  for (const id of ['reject', 'defer', 'next']) {
    window.accept(makeEvent({ id, uid: id, tags: ['sc'] }))
    await new Promise<void>(resolve => setImmediate(resolve))
    window.flush()
  }
  assert.deepEqual(selected, ['reject', 'defer', 'next'])
  assert.equal(logs.mock.callCount(), 2)
  assert.equal(window.hasCandidates, false)
})

test('a nested input cannot close a due window before its SC is admitted', async t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const winners: string[] = []
  const window: Window = observedWindow(new Metrics(), item => winners.push(item.selected.id), () => false,
    undefined, event => event.id === 'paid' ? Promise.resolve(() => {
      window.accept(chat('next', 'B', 'B'))
      return event
    }) : undefined)
  window.accept(chat('seed', 'A', 'A'))
  window.accept(makeEvent({ id: 'paid', tags: ['sc'] }))
  now += budgetMs.arrivalToDecision
  await Promise.resolve()
  assert.deepEqual(winners, ['paid'])
  window.flush()
  assert.deepEqual(winners, ['paid', 'next'])
})

test('a nested input at the filter limit cannot overwrite an SC rejection', async () => {
  const window: Window = observedWindow(new Metrics(), () => assert.fail('filtered input admitted'), () => false,
    undefined, async event => {
      if (event.id !== 'paid') return null
      return () => {
        window.accept(chat('next', 'B', 'B'))
        return null
      }
    })
  window.accept(makeEvent({ id: 'paid', tags: ['sc'] }))
  for (let i = 1; i < 64; i++) window.accept(chat('q' + i, 'A', 'A'))
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(window.hasCandidates, false)
})

test('nested overflow preserves an SC rejection ready behind the pending head', async t => {
  const metrics = new Metrics()
  const winners: string[] = []
  const pending = new Promise<never>(() => {})
  const window = observedWindow(metrics, item => winners.push(item.selected.id), () => false,
    undefined, event => event.id === 'paid' ? Promise.resolve(null) : pending)
  t.after(() => window.close())
  window.onActivity(() => window.accept(chat('nested', 'B', 'B')))
  window.accept(chat('held', 'A', 'A'))
  window.accept(makeEvent({ id: 'paid', tags: ['sc'] }))
  for (let i = 2; i < 64; i++) window.accept(chat('q' + i, 'C', 'C'))
  await Promise.resolve() // The SC rejection is ready while the head still waits.
  window.accept(chat('overflow', 'D', 'D'))
  window.flush()
  assert.deepEqual(winners, ['held'])
  assert.equal(metrics.counters.get('plugin.filter.overflow'), 1)
})

for (const recover of [false, true]) for (const trailing of [false, true])
test(`released filter shares the SC deletion batch, recovery=${recover}, trailing=${trailing}`, async t => {
  const { coordinator, window, metrics, context } = await setupTurn(t, (req, res) => {
    assert.ok(recover)
    req.resume(); writeDelta(res, firstSentence); finishStream(res)
  }, { beforeEvent: event => event.id === 'held' || event.id === 'later' ? new Promise(() => {}) : Promise.resolve(event) })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  const sc = (id: string) => makeEvent({ id, uid: id, nickname: id, tags: ['sc'] })
  if (recover) {
    window.accept(chat('A', 'A', 'A'))
    await new Promise<void>(resolve => setImmediate(resolve))
    window.flush()
    window.accept(sc('old0'))
  } else for (let i = 0; i < replyLimits.pending; i++) window.accept(sc('old' + i))
  await new Promise<void>(resolve => setImmediate(resolve))
  window.flush()
  assert.equal(coordinator.pendingCount, recover ? 2 : replyLimits.pending)
  if (recover) {
    Object.assign(coordinator, { mutedUntil: now + 1_000 })
    await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'r' })
  }
  window.accept(sc('held'))
  window.accept(sc('new'))
  for (let i = 1; i < initial.windowSize; i++) window.accept(chat('q' + i, 'u' + i, 'Q' + i))
  if (trailing) window.accept(chat('later', 'later', 'later'))
  await new Promise<void>(resolve => setImmediate(resolve))
  now += 1_000
  const advance = t.mock.method(coordinator['queue'], 'advance')
  coordinator.revokeEvents(['held', 'old0'])
  assert.equal(advance.mock.callCount(), 0) // The due window must consume the deletion itself.
  assert.equal(window.hasCandidates, trailing)
  const { waiting, recentPaid, current } = coordinator.operatorStatus
  assert.equal(waiting.length, recover ? 1 : replyLimits.pending)
  assert.equal(waiting.at(-1)?.nickname, recover ? 'A' : 'new')
  if (recover) {
    assert.equal(current?.nickname, 'new')
    await coordinator.waitForActiveTurn()
    await coordinator.waitForActiveTurn()
    assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), ['new', 'A'])
  }
  assert.deepEqual(recentPaid.map(row => row.outcome), ['revoked', 'revoked'])
  assert.equal(metrics.counters.get('sc.deleted'), 2)
  assert.equal(metrics.counters.get('queue.discarded_inputs') ?? 0, 0)
})

for (const age of [0, 10_000, initial.dedupMs - 1, initial.dedupMs])
test('a rejected sibling cannot give a demoted incumbent the winning vote, age=' + age, async t => {
  const { coordinator, window, context } = await setupTurn(t, (req, res) => {
    req.resume(); writeDelta(res, firstSentence); finishStream(res)
  })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const duration = budgetMs.arrivalToDecision
  const step = (ms: number) => { now += ms; t.mock.timers.tick(ms) }
  const r = chat('r', 'R', 'Q')
  if (age) { window.markReplied(r); now += age - 4 * duration }
  window.accept(r)
  step(duration)
  for (const uid of 'KL') {
    window.accept({ ...chat(uid, uid, '@' + uid), tags: ['mention'] })
    step(duration)
  }
  window.accept(chat('x', 'X', 'W'))
  step(31)
  window.accept(chat('c', 'C', 'Q'))
  step(duration - 31)
  t.mock.timers.reset()
  const expected = age && age < initial.dedupMs ? 'C' : 'X'
  assert.equal(coordinator.operatorStatus.waiting.at(-1)?.nickname, expected)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'r' })
  for (let i = 0; i < 3 && coordinator.operatorStatus.busy; i++) await coordinator.waitForActiveTurn()
  assert.deepEqual(context.getMemorySnapshot().pairs.map(pair => pair.nickname), ['L', 'K', expected])
})

for (const remaining of [2, 3]) test('a closed exchange keeps both original topics or loses both seats, capacity=' + remaining, async t => {
  const prompts: string[][] = []
  const { coordinator, window, context } = await setupTurn(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { selected, otherViewers } = JSON.parse(JSON.parse(body).messages.at(-1).content)
    prompts.push([selected, ...otherViewers].map(e => e.nickname))
    writeDelta(res, firstSentence)
    finishStream(res)
  })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  const paid = remaining === 2 ? 'EFGH' : ''
  for (const uid of paid) window.accept(makeEvent({ uid, nickname: uid, tags: ['sc'] }))
  window.flush()
  window.accept(chat('a0', 'A', 'P'))
  window.flush()
  window.accept(chat('b0', 'B', 'Q'))
  window.flush()
  const previous = coordinator.operatorStatus.waiting.slice(paid.length).map(r => r.id)
  window.accept(chat('a1', 'A', 'Q'))
  window.accept(chat('b1', 'B', 'P'))
  window.accept({ ...chat('k', 'K', '@host'), tags: ['mention'] })
  window.flush()
  assert.ok(coordinator.operatorStatus.waiting.every(r => !previous.includes(r.id)))
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'r' })
  for (let i = 0; i < replyLimits.pending && coordinator.operatorStatus.busy; i++) await coordinator.waitForActiveTurn()
  assert.deepEqual(prompts.slice(paid.length), paid ? [['K', 'A', 'B']] : [['K'], ['B'], ['A']])
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.nickname), prompts.map(group => group[0]))
})

for (const reserve of [false, true]) for (const age of [null, 10_000, initial.dedupMs - 1, initial.dedupMs])
test(`a viewer changing questions leaves only independently supported slots, reserve=${reserve}, age=${age}`, async t => {
  const prompts: string[][] = []
  const { coordinator, window, context, metrics } = await setupTurn(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { selected, otherViewers } = JSON.parse(JSON.parse(body).messages.at(-1).content)
    prompts.push([selected, ...otherViewers].map(event => event.text))
    writeDelta(res, firstSentence); finishStream(res)
  })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const c = chat('c', 'C', 'Q')
  const duration = budgetMs.arrivalToDecision
  const closeWindow = () => {
    now += duration
    t.mock.timers.tick(duration)
    assert.equal(window.hasCandidates, false)
  }
  if (age !== null) {
    window.markReplied(c)
    now += age - 2 * duration
  }
  if (reserve) window.accept(chat('d', 'D', 'Q'))
  window.accept(chat('b', 'B', 'Q'))
  closeWindow()
  window.accept({ ...chat('new', 'B', '@host new'), tags: ['mention'] })
  window.accept(c)
  closeWindow()
  t.mock.timers.reset()
  const expected = reserve ? [['@host new'], ['Q']] : [['@host new', 'Q']]
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'r' })
  for (let i = 0; i < 2 && coordinator.operatorStatus.busy; i++) await coordinator.waitForActiveTurn()
  assert.deepEqual(prompts, expected)
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.nickname), reserve ? ['B', 'D'] : ['B'])
  assert.equal(metrics.counters.get('queue.discarded_inputs') ?? 0, 0)
})

test('cross-window transfer cannot restore an older question beside the same viewer', async t => {
  const prompts: { selected: { text: string }; otherViewers: { nickname: string }[] }[] = []
  const { coordinator, window, context } = await setupTurn(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    prompts.push(JSON.parse(JSON.parse(body).messages.at(-1).content))
    writeDelta(res, firstSentence); finishStream(res)
  })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  const a = chat('A', 'A', 'X')
  window.accept(chat('B1', 'B', 'X'))
  window.flush()
  window.accept(a)
  window.accept(chat('B2', 'B', 'Y?'))
  window.flush()
  window.markReplied(a)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'r' })
  await coordinator.waitForActiveTurn()
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), ['B2'])
  assert.deepEqual(prompts.map(p => [p.selected.text, p.otherViewers.map(v => v.nickname)]), [['Y?', ['A']]])
})

for (const closeAt of [14_999, 15_000]) test('expiry of a promoted viewer leaves the new window alive at ' + closeAt, async t => {
  const { coordinator, window, context } = await setupTurn(t, (req, res) => {
    req.resume(); writeDelta(res, firstSentence); finishStream(res)
  })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const tick = (ms: number) => { now += ms; t.mock.timers.tick(ms) }
  window.accept(chat('B', 'B', 'X'))
  tick(400); tick(9600)
  window.accept(chat('A', 'A', 'X'))
  window.accept(chat('C', 'C', 'Z'))
  tick(400); tick(closeAt - 10_800)
  window.accept(chat('U', 'A', 'U'))
  tick(400)
  const before = coordinator.operatorStatus.waiting[1]
  if (closeAt === 14_999) assert.equal(before.remainingMs, 1)
  tick(15_000 - closeAt)
  const next = coordinator.operatorStatus.waiting[1]
  assert.equal(next?.text, 'Z')
  assert.equal(next.remainingMs, 10_000)
  if (closeAt === 14_999) assert.notEqual(before.id, next.id)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'r' })
  for (let i = 0; i < 2 && coordinator.operatorStatus.busy; i++) await coordinator.waitForActiveTurn()
  assert.equal(coordinator.operatorStatus.busy, false)
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), ['U', 'C'])
})

for (const pinned of [true, false]) for (const order of ['AB', 'BA'])
test('blocked primary leaves room for another question: pin=' + pinned + ' ' + order, async t => {
  const { coordinator, window } = await setupTurn(t, () => assert.fail('paused'))
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  window.accept({ ...chat('old', 'A', 'old'), tags: pinned ? ['chat'] : ['chat', 'mention'] })
  window.flush()
  const id = coordinator.operatorStatus.waiting[0].id
  if (pinned) await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pin', id, requestId: 'pin' })
  for (const uid of order) window.accept(chat(uid, uid, uid))
  window.flush()
  assert.deepEqual(coordinator.operatorStatus.waiting.map(row => [row.text, row.pinned]), [['old', pinned], ['B', false]])
})

test('a change in rank alone preserves the queue ID and trace', async t => {
  const { coordinator, metrics, context, window } = await setupTurn(t, (req, res) => {
    req.resume(); writeDelta(res, firstSentence); finishStream(res)
  })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  const event = chat('next', 'A', 'Y')
  window.markReplied(event)
  now += initial.dedupMs - 1
  window.accept(event)
  window.flush()
  const id = coordinator.operatorStatus.waiting[0].id
  now += 10
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'r' })
  await coordinator.waitForActiveTurn()
  assert.equal(context.getMemorySnapshot().pairs[0]?.id, id)
  assert.equal(metrics.traces.read(id)?.steps.filter(step => step.code === 'queued').length, 1)
})

test('a manual answer consumes a same-text reserve from an older window', async t => {
  const { coordinator, window, context } = await setupTurn(t, (req, res) => {
    req.resume(); writeDelta(res, firstSentence); finishStream(res)
  })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  window.accept(chat('A', 'A', 'X'))
  window.accept(chat('B', 'B', 'Y'))
  window.flush()
  window.accept(chat('C', 'C', 'Y'))
  window.flush()
  const id = coordinator.operatorStatus.waiting.find(row => row.nickname === 'C')!.id
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'reply', id, requestId: 'one' })
  await coordinator.waitForActiveTurn()
  window.accept({ ...chat('SC', 'A', 'paid'), tags: ['sc'] })
  window.flush()
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'r' })
  for (let i = 0; i < 2 && coordinator.operatorStatus.busy; i++) await coordinator.waitForActiveTurn()
  assert.equal(coordinator.operatorStatus.busy, false)
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), ['C', 'SC'])
})

test('a free gift cannot overwrite a hidden keyword from that viewer', async t => {
  const { coordinator, window } = await setupTurn(t, () => assert.fail('paused'))
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  window.accept({ ...chat('A', 'A', '@host'), tags: ['chat', 'mention'] })
  window.accept({ ...chat('B', 'B', 'keyword'), tags: ['chat', 'keyword'] })
  window.flush()
  window.accept({ ...chat('free', 'B', '送出 花 ×1'), tags: ['free_gift'] })
  window.flush()
  window.accept({ ...chat('SC', 'A', 'paid'), tags: ['sc'] })
  window.flush()
  assert.deepEqual(coordinator.operatorStatus.waiting.map(row => row.text), ['paid', 'keyword'])
})

test('equal-time gift overflow uses original member order after packing', async t => {
  const { coordinator, window } = await setupTurn(t, () => assert.fail('paused'))
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  t.mock.method(performance, 'now', () => 100_000)
  for (let i = 0; i < 4; i++) window.accept(makeEvent({ id: 'sc' + i, tags: ['sc'] }))
  window.flush()
  const gift = (id: string, uid: string) => window.accept(makeEvent({ id, uid, nickname: uid, text: '送出 花 ×1', tags: ['gift'] }))
  for (let i = 1; i <= 63; i++) gift('a' + i, 'A')
  window.flush()
  gift('a64', 'A')
  gift('b1', 'B')
  gift('a65', 'A')
  window.flush()
  const { waiting, recentPaid } = coordinator.operatorStatus
  assert.deepEqual(waiting.slice(4).map(row => [row.nickname, row.text]), [['A', '送出 花 ×64'], ['B', '送出 花 ×1']])
  assert.deepEqual(recentPaid.map(row => [row.nickname, row.text, row.outcome]), [['A', '送出 花 ×1', 'overflow']])
})

for (const chatAt of [470, 490]) test('a 63-member combo accepts one more across a window boundary at ' + chatAt, async t => {
  const { coordinator, window, metrics } = await setupTurn(t, () => assert.fail('paused'))
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const tick = (ms: number) => { now += ms; t.mock.timers.tick(ms) }
  for (let i = 0; i < 5; i++) window.accept(makeEvent({ id: 'sc' + i, tags: ['sc'] }))
  tick(500)
  const gift = (i: number) => makeEvent({ id: 'g' + i, tags: ['gift'], text: '送出 花 ×' + (i === 64 ? 7 : 1) })
  for (let i = 1; i <= 63; i++) window.accept(gift(i))
  tick(chatAt)
  window.accept(chat('x', 'x', 'x'))
  tick(500 - chatAt)
  window.accept(gift(64))
  tick(380)
  window.accept(gift(65))
  tick(420)
  const { waiting, recentPaid } = coordinator.operatorStatus
  assert.deepEqual([waiting[5].text, waiting[5].remainingMs], ['送出 花 ×70', 59_200])
  assert.deepEqual(recentPaid.map(p => [p.text, p.outcome]), [['送出 花 ×1', 'overflow']])
  assert.equal(metrics.traces.read(recentPaid[0].id)?.outcome, 'overflow')
  window.revoke(Array.from({ length: initial.dedupLimit }, (_, i) => 'other-' + i))
  window.accept(gift(64))
  assert.equal(metrics.counters.get('drop.duplicate_id'), 1)
})

test('a known revocation cannot become a reply through same-text promotion', async t => {
  const { coordinator, window, context, metrics } = await setupTurn(t, (req, res) => {
    req.resume(); writeDelta(res, firstSentence); finishStream(res)
  })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'pause' })
  const main = makeEvent({ id: 'A', uid: 'A' })
  window.accept({ ...main, id: 'B', uid: 'B' })
  window.accept(main)
  window.flush()
  window.markReplied(main)
  context.revoke(new Set(['B']))
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'resume' })
  await coordinator.waitForActiveTurn()
  assert.deepEqual(metrics.traces.list('recent').map(e => e.outcome).sort(), ['recent_viewer', 'revoked'])
  assert.equal(context.getMemorySnapshot().pairs.length, 0)
})

for (const [tag, text] of [['chat', 'new'], ['chat', 'B'], ['sc', 'new']] as const)
test('a new ' + tag + ' from A keeps B eligible across windows: ' + text, async t => {
  const { coordinator, window, context } = await setupTurn(t, (req, res) => {
    req.resume(); writeDelta(res, firstSentence); finishStream(res)
  })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'pause' })
  const a = makeEvent({ id: 'A', uid: 'A', text: 'A' })
  window.accept(a)
  window.accept(makeEvent({ id: 'B', uid: 'B', text: 'B' }))
  window.flush()
  window.accept({ ...a, id: 'new', text, tags: [tag] })
  window.flush()
  window.markReplied(a)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'resume' })
  await coordinator.waitForActiveTurn()
  await coordinator.waitForActiveTurn()
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), tag === 'sc' ? ['new', 'B'] : ['B'])
})

test('batch revocation removes all conflicting items before promoting a peer', async t => {
  const { coordinator, window } = await setupTurn(t, () => assert.fail('paused'))
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'pause' })
  window.accept(makeEvent({ id: 'old', uid: 'B', text: 'old' }))
  window.flush()
  window.accept(makeEvent({ id: 'A', uid: 'A', text: 'A' }))
  window.accept(makeEvent({ id: 'new', uid: 'B', text: 'new' }))
  window.flush()
  const item = coordinator.operatorStatus.waiting.find(row => row.text === 'A')!
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pin', id: item.id, requestId: 'pin' })
  coordinator.revokeEvents(['A', 'old'])
  const waiting = coordinator.operatorStatus.waiting
  assert.deepEqual(waiting.map(row => [row.text, row.pinned]), [['new', false]])
  assert.notEqual(waiting[0].id, item.id)
})

test('late window closure uses the same expiry boundary as the queue', async t => {
  const turn = await setupTurn(t, (req, res) => { req.resume(); writeDelta(res, firstSentence); finishStream(res) })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  for (const age of [replyLimits.chatMs, replyLimits.chatMs - 1]) {
    turn.window.accept(makeEvent({ id: String(age), uid: String(age) }))
    now += age
    turn.window.flush()
    await turn.coordinator.waitForActiveTurn()
  }
  assert.deepEqual(turn.context.getMemorySnapshot().pairs.map(p => p.eventId), [String(replyLimits.chatMs - 1)])
  assert.equal(turn.metrics.counters.get('drop.pending_expired'), 1)
})

for (const kind of ['gift', 'guard', 'sc'] as const) test('in-flight paid redelivery cannot start a second ' + kind, async t => {
  const event = makeEvent({ id: 'paid', tags: [kind] })
  let requests = 0
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    if (++requests === 1) {
      turn.window.revoke(Array.from({ length: initial.dedupLimit }, (_, i) => 'other-' + i))
      turn.window.accept({ ...event })
      turn.window.flush()
    }
    writeDelta(res, firstSentence)
    finishStream(res)
  })
  assert.ok((await turn.start(event)).ok)
  await turn.coordinator.waitForActiveTurn()
  assert.equal(requests, 1)
  assert.deepEqual(turn.coordinator.operatorStatus.recentPaid.map(p => p.outcome), ['replied'])
  assert.equal(turn.metrics.counters.get('drop.duplicate_id'), 1)
})

test('in-flight gift members survive cache churn without extending their expiry', async t => {
  const turn = await setupTurn(t, () => assert.fail('paused'))
  const { coordinator, window } = turn
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'pause' })
  const gift = (id: string) => makeEvent({ id, uid: 'giver', tags: ['gift'], text: '送出 测试 ×1' })
  const churn = (n: number) => {
    for (let i = 0; i < initial.dedupLimit; i++)
      window.accept(makeEvent({ source: 'external:test', id: 'ext:' + n + ':' + i, uid: 'other', text: '路过' }))
    window.flush()
  }
  const head = () => coordinator.operatorStatus.waiting[0]
  window.accept(gift('G'))
  now += 300
  window.accept(gift('H'))
  window.flush()
  const id = head().id
  assert.equal(head().remainingMs, replyLimits.paidMs)
  window.accept(gift('I'))
  window.flush()
  now += 1234
  churn(1)
  for (const member of ['G', 'H', 'I']) window.accept(gift(member))
  window.flush()
  assert.deepEqual([head().id, head().text, head().remainingMs], [id, '送出 测试 ×3', replyLimits.paidMs - 1234])
  assert.equal(turn.metrics.counters.get('drop.duplicate_id'), 3)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'skip', id, requestId: 'skip' })
  churn(2)
  window.accept(gift('G'))
  window.flush()
  assert.equal(head().text, '送出 测试 ×1')
})

test('paused queue expires chat before paid replies and exposes capped overflow and expiry records', async t => {
  const turn = await setupTurn(t, () => assert.fail('paused or expired reply reached LLM'))
  const c = turn.coordinator
  let now = 100000
  t.mock.method(performance, 'now', () => now)
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
  const add = (i: number) => {
    turn.window.accept(makeEvent({ uid: String(i), tags: [i ? 'sc' : 'chat'], text: '消息' + i }))
    turn.window.flush()
  }
  for (let i = 0; i <= 5; i++) add(i)
  assert.equal(c.pendingCount, 6)
  assert.equal(c.operatorStatus.waiting.at(-1)!.kind, 'chat')
  now += 15000
  add(6)
  assert.equal(turn.metrics.counters.get('drop.pending_expired'), 1)
  for (let i = 7; i <= 37; i++) add(i)
  assert.deepEqual(c.operatorStatus.waiting.map(item => item.text), [1, 2, 3, 4, 5, 6].map(i => '消息' + i))
  assert.equal(c.operatorStatus.recentPaid.length, 30)
  assert.equal(c.operatorStatus.recentPaid[0].text, '消息37')
  assert.ok(c.operatorStatus.recentPaid.every(row => row.outcome === 'overflow'))
  now += 60000
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'resume', op: 'resume' })
  assert.equal(c.pendingCount, 0)
  assert.equal(c.operatorStatus.recentPaid.filter(row => row.outcome === 'expired').length, 6)
  assert.equal(turn.metrics.counters.get('queue.discarded_inputs'), 38)
  assert.equal(c.operatorStatus.busy, false)
})

test('operator stop wins when cancelling model work admits a fresh SC', async t => {
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    writeDelta(res, firstSentence)
    finishStream(res)
  }, { plugins: {
    modelTools: () => [],
    async references(event, signal) {
      if (event.id === 'gift') signal.addEventListener('abort', () => {
        turn.window.accept(makeEvent({ id: 'sc', uid: 'B', tags: ['sc'] }))
        turn.window.flush()
      }, { once: true })
      return []
    },
  } })
  const done = turn.start(makeEvent({ id: 'gift', uid: 'A', tags: ['gift'] }))
  await turn.coordinator.handleCommand({ type: 'BARGE_IN', scope: 'all', requestId: 'clear' })
  const first = await done
  await turn.coordinator.waitForActiveTurn()
  assert.deepEqual(turn.events.flatMap(e => e.type === 'BARGE_IN' ? [e.reason] : []), ['operator'])
  assert.equal(turn.metrics.traces.read(String(first.id))?.attempts, 1)
  assert.deepEqual(turn.coordinator.operatorStatus.recentPaid.map(p => [p.kind, p.outcome]),
    [['sc', 'replied'], ['gift', 'interrupted']])
})

for (const at of ['metrics', 'speak_done'] as const) {
  test('a late history withdrawal cannot reopen a settled SC at ' + at, async t => {
    let requests = 0
    const turn = await setupTurn(t, (req, res) => {
      req.resume()
      requests++
      writeDelta(res, firstSentence)
      finishStream(res)
    }, { async *synthesize() {} })
    turn.context.commit({ id: 'old', eventId: 'history', ask: '旧问题', said: '旧回答', ending: 'done' })
    turn.notices.once(at, () => turn.coordinator.revokeEvents(['history']))
    const done = await turn.start(makeEvent({ id: 'paid', tags: ['sc'] }))
    await turn.coordinator.waitForActiveTurn()
    assert.equal(done.captionOnly, true)
    assert.equal(requests, 1)
    assert.deepEqual(turn.context.getMemorySnapshot().pairs.map(p => [p.eventId, p.delivery]), [['paid', 'caption_only']])
    assert.deepEqual(turn.coordinator.operatorStatus.recentPaid.map(row => row.outcome), ['failed'])
  })
}

for (const [step, action] of [
  ['retry', 'clear'], ['retry', 'shutdown'], ['retry', 'revoke'], ['failed', 'revoke'], ['revoked', 'revoke'],
] as const) {
  test('SC handoff handles ' + action + ' during ' + step + ' notification', async t => {
    const turn = await setupTurn(t, (req, res) => {
      req.resume()
      if (step === 'failed') res.writeHead(401).end()
      else res.writeHead(429, { 'Retry-After': '60' }).end()
    })
    const { coordinator, metrics } = turn
    if (step === 'revoked') turn.notices.once('speak_done', () => coordinator.revokeEvents(['paid']))
    const note = metrics.traces.note.bind(metrics.traces)
    let calls = 0
    t.mock.method(metrics.traces, 'note', (...args: Parameters<typeof note>) => {
      note(...args)
      if (args[1] !== step || ++calls > 1) return
      if (action === 'clear') void coordinator.handleCommand({ type: 'BARGE_IN', scope: 'all', requestId: 'clear' })
      else if (action === 'shutdown') coordinator.close()
      else coordinator.revokeEvents(['paid'])
    })
    await turn.start(makeEvent({ id: 'paid', tags: ['sc'] }))
    await coordinator.waitForActiveTurn()
    assert.equal(calls, 1)
    assert.equal(coordinator.pendingCount, 0)
    const { recentPaid } = coordinator.operatorStatus
    assert.deepEqual(recentPaid.map(row => row.outcome), [action === 'revoke' ? 'revoked' : 'failed'])
    if (action === 'revoke') {
      assert.deepEqual([recentPaid[0].nickname, recentPaid[0].text], ['', ''])
      assert.equal(metrics.counters.get('sc.deleted'), 1)
    }
    assert.equal(turn.context.getMemorySnapshot().pairs.length, 0)
  })
}

for (const action of ['revoke', 'pause', 'add'] as const) {
  test('an expired peer cannot strand a retry during ' + action, async t => {
    let now = 100_000
    t.mock.method(performance, 'now', () => now)
    const first = deferred()
    let requests = 0
    const turn = await setupTurn(t, (req, res) => {
      req.resume()
      if (++requests === 1) return first.resolve()
      writeDelta(res, firstSentence)
      finishStream(res)
    })
    const { coordinator: c, context, window, metrics, notices } = turn
    const sc = (id: string) => window.accept(makeEvent({ id, uid: id, text: id, tags: ['sc'] }))
    const control = (op: 'pause' | 'resume') => c.handleCommand({ type: 'QUEUE_CONTROL', requestId: op, op })
    const order: string[] = []
    notices.on('STATE_THINKING', () => order.push(c.operatorStatus.current!.text))
    notices.on('speak_done', () => order.push('done'))
    context.commit({ id: 'old', eventId: 'history', ask: '旧问题', said: '旧回答', ending: 'done' })
    await control('pause')
    sc('A')
    window.accept(chat('peer', 'peer', '问题'))
    window.flush()
    now += replyLimits.chatMs - 100
    await control('resume')
    await first.promise
    sc('B')
    window.flush()
    const peer = metrics.traces.list('recent').find(row => row.kind === 'chat')!
    let handled = false
    metrics.traces.snapshot = () => {
      if (!handled && metrics.traces.read(peer.traceId)?.outcome === 'pending_expired') {
        handled = true
        if (action === 'revoke') c.revokeEvents(['A'])
        if (action === 'pause') void control('pause')
        if (action === 'add') { sc('C'); window.flush() }
      }
      return { pending: c.pendingCount, llm: 'idle', ttsReady: true, deviceReady: true, bufferedMs: 0, underruns: 0 }
    }
    now += 101
    c.revokeEvents(['history'])
    await c.waitForActiveTurn()
    assert.ok(handled)
    if (action === 'pause') {
      assert.deepEqual(order, ['A', 'done'])
      assert.deepEqual(c.operatorStatus.waiting.map(p => p.text), ['A', 'B'])
      await control('resume')
    }
    const expected = { revoke: ['B'], pause: ['A', 'B'], add: ['A', 'B', 'C'] }[action]
    for (const _ of expected) await c.waitForActiveTurn()
    assert.deepEqual(order, ['A', 'done', ...expected.flatMap(id => [id, 'done'])])
    assert.equal(requests, 1 + expected.length)
    assert.equal(turn.submissions.length, expected.length)
    assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), expected)
    assert.deepEqual(c.operatorStatus.recentPaid.map(p => p.outcome),
      action === 'revoke' ? ['replied', 'revoked'] : expected.map(() => 'replied'))
    assert.equal(c.pendingCount, 0)
  })
}

for (const source of ['queue', 'filter'] as const) {
  test('the first expiry snapshot can redact paid receipts from the ' + source, async t => {
    let now = 100_000
    t.mock.method(performance, 'now', () => now)
    const { coordinator: c, window, metrics } = await setupTurn(t, () => assert.fail('expired SC started'), {
      beforeEvent: source === 'filter' ? async event => event : undefined,
    })
    await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
    const ids = source === 'queue' ? ['A', 'B'] : ['A']
    for (const id of ids) window.accept(makeEvent({ id, uid: id, tags: ['sc'] }))
    window.flush()
    let seen = 0
    metrics.traces.snapshot = () => {
      if (!seen++) c.revokeEvents(ids)
      return { pending: c.pendingCount, llm: 'idle', ttsReady: true, deviceReady: true, bufferedMs: 0, underruns: 0 }
    }
    now += replyLimits.paidMs
    await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'resume', op: 'resume' })
    assert.ok(seen)
    const rows = c.operatorStatus.recentPaid
    assert.equal(rows.length, ids.length)
    for (const row of rows) {
      assert.deepEqual([row.nickname, row.text, row.outcome], ['', '', 'revoked'])
      assert.equal(metrics.traces.read(row.id)?.last, 'revoked')
    }
  })
}

for (const action of ['close', 'clear', 'revoke']) test('direct SC belongs to the run at first link: ' + action, async t => {
  const { coordinator: c, window, metrics, events } = await setupTurn(t, () => assert.fail('stopped SC reached the model'))
  const link = metrics.traces.link.bind(metrics.traces)
  t.mock.method(metrics.traces, 'link', (...args: Parameters<typeof link>) => {
    link(...args)
    if (action === 'close') c.close()
    else if (action === 'revoke') c.revokeEvents(['A'])
    else void c.handleCommand({ type: 'BARGE_IN', scope: 'all', requestId: 'clear' })
  }, { times: 1 })
  window.accept(makeEvent({ id: 'A', tags: ['sc'] }))
  window.flush()
  await c.waitForActiveTurn()
  assert.equal(events.filter(e => e.type === 'speak_done').length, 1)
  assert.deepEqual(c.operatorStatus.recentPaid.map(row => row.outcome), [action === 'revoke' ? 'revoked' : 'interrupted'])
  assert.equal(window.inputs['inFlight'].size, 0)
})

test('clearing a merged gift during its count cannot reinsert the last member', async t => {
  const { coordinator, window, metrics } = await setupTurn(t, () => assert.fail('cancelled gift reached the model'))
  t.mock.method(metrics, 'count', (name: string) => {
    if (name === 'window.gift_merged') coordinator.close()
  })
  for (const id of ['G1', 'G2']) window.accept(makeEvent({ id, uid: 'B', text: '送出 鲜花 ×1', tags: ['gift'] }))
  assert.equal(window.hasCandidates, false)
  assert.deepEqual(coordinator.operatorStatus.recentPaid.map(row => row.outcome), ['cancelled'])
})

for (const reason of ['filtered', 'expired']) test('first receipt includes final trace: ' + reason, async t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const { window, metrics, notices, coordinator } = await setupTurn(t, () => assert.fail('unexpected request'), {
    beforeEvent: async event => reason === 'filtered' ? null : event,
  })
  let first: unknown
  notices.once('operator_status', ({ recentPaid: [row] }) => {
    first = [row.outcome, metrics.traces.read(row.id)?.outcome]
  })
  window.accept(makeEvent({ id: 'A', tags: ['sc'] }))
  now += replyLimits.paidMs
  await Promise.resolve()
  assert.deepEqual(first, [reason, reason])
  assert.equal(coordinator.operatorStatus.recentPaid.length, 1)
})

test('direct launch owns its SC before a merged gift notification clears the batch', async t => {
  const { coordinator, window, metrics, events } = await setupTurn(t, () => assert.fail('cleared SC reached the model'))
  const note = metrics.traces.note.bind(metrics.traces)
  let drained: ReturnType<typeof coordinator.waitForActiveTurn> | undefined
  t.mock.method(metrics.traces, 'note', (...args: Parameters<typeof note>) => {
    note(...args)
    if (args[1] === 'gift_merge') {
      drained = coordinator.waitForActiveTurn()
      void coordinator.handleCommand({ type: 'BARGE_IN', scope: 'all', requestId: 'clear' })
    }
  })
  window.accept(makeEvent({ id: 'A', tags: ['sc'] }))
  for (const id of ['G1', 'G2']) window.accept(makeEvent({ id, uid: 'B', text: '送出 鲜花 ×1', tags: ['gift'] }))
  window.flush()
  assert.ok(drained)
  assert.equal(await drained, true)
  const done = events.filter(e => e.type === 'speak_done')
  assert.equal(done.length, 1)
  assert.equal(metrics.traces.read(String(done[0].id))?.outcome, 'interrupted')
  assert.deepEqual(coordinator.operatorStatus.recentPaid.map(p => p.outcome), ['interrupted', 'cancelled'])
  assert.equal(coordinator.pendingCount, 0)
})

test('aborting an input filter and reporting a clear can withdraw both SCs without duplicate receipts', async t => {
  const { coordinator: c, metrics, window } = await setupTurn(t, () => assert.fail(), {
    beforeEvent(event, signal) {
      if (event.id === 'A') signal.addEventListener('abort', () => c.revokeEvents([event.id]), { once: true })
      return new Promise(() => {})
    },
  })
  const count = metrics.count.bind(metrics)
  t.mock.method(metrics, 'count', (name: string, amount?: number) => {
    count(name, amount)
    if (name === 'drop.window_cancelled') c.revokeEvents(['B'])
  })
  for (const id of ['A', 'B']) window.accept(makeEvent({ id, tags: ['sc'] }))
  await c.handleCommand({ type: 'BARGE_IN', scope: 'all', requestId: 'clear' })
  assert.equal(metrics.counters.get('drop.window_cancelled'), 2)
  assert.deepEqual(c.operatorStatus.recentPaid.map(p => [p.nickname, p.text, p.outcome]),
    [['', '', 'revoked'], ['', '', 'revoked']])
  assert.equal(window.hasCandidates, false)
})

test('an expired SC retry cannot displace a fresh paid reply from a full queue', async t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const fresh = Array.from({ length: 6 }, (_, i) => '新留言' + i)
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    fresh.forEach((text, i) => {
      turn.window.accept(makeEvent({ uid: String(2000 + i), tags: ['sc'], text }))
      turn.window.flush()
    })
    now += 1100
    res.writeHead(429, { 'Retry-After': '2' }).end()
  })
  const c = turn.coordinator
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
  turn.window.accept(makeEvent({ tags: ['sc'], text: '旧留言' }))
  turn.window.flush()
  now += 59_000
  const done = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2000) })
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'resume', op: 'resume' })
  await done
  const { waiting, recentPaid } = c.operatorStatus
  assert.deepEqual(waiting.map(row => row.text), fresh)
  assert.deepEqual(recentPaid.map(row => [row.text, row.outcome]), [['旧留言', 'expired']])
  const trace = turn.metrics.traces.read(recentPaid[0].id)!
  assert.equal(trace.attempts, 1)
  assert.deepEqual(trace.steps.slice(-3).map(s => s.code), ['retry', 'pending_expired', 'expired'])
  assert.equal(turn.metrics.counters.get('drop.pending_expired'), 1)
  assert.equal(turn.metrics.counters.get('queue.discarded_inputs'), 1)
})

test('a chat upgraded to SC keeps the payment arrival order at queue capacity', async t => {
  const turn = await setupTurn(t, () => assert.fail('paused reply reached LLM'))
  const c = turn.coordinator
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
  turn.window.accept(makeEvent({ uid: '7' }))
  for (let i = 1; i <= 7; i++) turn.window.accept(makeEvent({ tags: ['sc'], uid: String(i), text: 'SC' + i }))
  turn.window.flush()
  assert.deepEqual(c.operatorStatus.waiting.map(row => row.text), ['SC1', 'SC2', 'SC3', 'SC4', 'SC5', 'SC6'])
  assert.deepEqual(c.operatorStatus.recentPaid.map(row => [row.text, row.outcome]), [['SC7', 'overflow']])
})

for (const tag of ['sc', 'guard'] as const) {
  test('unplayed ' + tag + ' retry keeps its same-window FIFO slot at capacity', async t => {
    const requested = deferred()
    const turn = await setupTurn(t, req => { req.resume(); requested.resolve() })
    const c = turn.coordinator
    const count = tag === 'sc' ? 7 : 6
    if (tag === 'sc') {
      turn.context.importState({ schemaVersion: 1, summary: '历史摘要', summarizedEventIds: ['old-sc'] })
    }
    const done = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
    turn.window.accept(makeEvent({ uid: String(count) }))
    for (let i = 1; i <= count; i++) turn.window.accept(makeEvent({ tags: [tag], uid: String(i), text: tag + i }))
    turn.window.flush()
    await Promise.race([requested.promise, done])
    assert.equal(c.operatorStatus.current?.text, tag + 1)
    if (tag === 'sc') c.revokeEvents(['old-sc'])
    else {
      turn.window.accept(makeEvent({ uid: '42', tags: ['sc'], text: 'SC' }))
      turn.window.flush()
    }
    await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
    assert.ok((await done)[0].cancelled)
    assert.deepEqual(turn.deviceCalls, ['cutoff', 'speak_done'])
    const expected = Array.from({ length: count - 1 }, (_, i) => tag + (i + 1))
    if (tag === 'guard') expected.unshift('SC')
    assert.deepEqual(c.operatorStatus.waiting.map(row => row.text), expected)
    assert.deepEqual(c.operatorStatus.recentPaid.map(row => [row.text, row.outcome]), [[tag + count, 'overflow']])
  })
}

test('current interrupt preserves pending and in-window SC, explicit clear cancels both, revoke scrubs receipts', async t => {
  const turn = await setupTurn(t, (req, res) => { req.resume(); writeDelta(res, longSentence) })
  const sent = once(turn.notices, 'submit', { signal: AbortSignal.timeout(2000) })
  const c = turn.coordinator
  const sc = (id: string) => makeEvent({ id, uid: id, tags: ['sc'], text: '内容' + id })
  const done = turn.start(sc('1'))
  await sent
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
  turn.window.accept(sc('2'))
  turn.window.flush()
  turn.window.accept(sc('3'))
  assert.equal((await c.handleDemo({ type: 'stop_demo', id: c.operatorStatus.current!.id })).ok, false)
  assert.equal(turn.deviceCalls.includes('cutoff'), false)
  await c.handleCommand({ type: 'BARGE_IN', scope: 'current', requestId: 'cut' })
  assert.ok((await done).cancelled)
  assert.equal(c.pendingCount, 1)
  assert.ok(turn.window.hasCandidates)
  await c.handleCommand({ type: 'BARGE_IN', scope: 'all', requestId: 'clear' })
  assert.equal(c.pendingCount, 0)
  assert.equal(turn.window.hasCandidates, false)
  assert.deepEqual(c.operatorStatus.recentPaid.map(row => row.outcome), ['cancelled', 'cancelled', 'interrupted'])
  c.revokeEvents(['3'])
  assert.ok(c.operatorStatus.recentPaid.some(row => row.outcome === 'revoked' && !row.nickname && !row.text))
  assert.ok(!JSON.stringify(c.operatorStatus).includes('内容3'))
})

for (const op of ['pause', 'current'] as const) test(op + ' leaves an aggregating SC playable after filler cutoff', async t => {
  const cut = new Set<string>()
  const turn = await setupTurn(t, (req, res) => { req.resume(); writeDelta(res, firstSentence); finishStream(res) }, {
    device: {
      ready: true, pid: 0, filler: () => true,
      async cutoff(id) { cut.add(id) },
      async submit(_, { id }) { return !cut.has(id) },
      async end() {},
    },
  })
  turn.window.accept(makeEvent({ tags: ['sc'] }))
  const c = turn.coordinator
  if (op === 'pause') await c.handleCommand({ type: 'QUEUE_CONTROL', op, requestId: 'pause' })
  else await c.handleCommand({ type: 'BARGE_IN', scope: op, requestId: 'cut' })
  assert.equal(cut.size, 1)
  const done = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2000) })
  turn.window.flush()
  if (op === 'pause') await c.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'resume' })
  const [reply] = await done
  assert.equal(cut.has(reply.id), false)
  assert.ok(reply.ok)
  assert.equal(c.operatorStatus.recentPaid[0].outcome, 'replied')
})

test('SuperChat normalization (Web and BliveChat) and same-viewer gift combo merging', () => {
  const cfg = makeDummyConfig({ room: '123456' })
  const webSc = normalizeWorld(
    {
      cmd: 'SUPER_CHAT_MESSAGE',
      data: {
        id: 888,
        uid: 5566,
        price: 30,
        message: '加油主播！',
        start_time: 1700000000,
        user_info: { uname: 'SC金主' },
      },
    },
    1000,
    'bilibili',
    cfg.room,
    cfg
  )
  assert.ok(webSc)
  assert.equal(webSc.uid, '5566')
  assert.equal(webSc.nickname, 'SC金主')
  assert.equal(webSc.text, '醒目留言(¥30):加油主播!')
  assert.equal(webSc.intensity, 1)
  assert.equal(priority(webSc), 5)

  const bliveSc = normalizeWorld(
    { id: 'sc-1', open_id: 'open-sc', nickname: '身份码金主', kind: 'sc', price: 50, text: '晚上好' },
    2000,
    'blivechat-open',
    cfg.room,
    cfg
  )
  assert.ok(bliveSc)
  assert.equal(bliveSc.uid, 'blivechat-open:open-sc')
  assert.equal(bliveSc.text, '醒目留言(¥50):晚上好')
  assert.equal(priority(bliveSc), 5)

  const picked: ReturnType<typeof makeEvent>[] = []
  const metrics = new Metrics()
  const win = observedWindow(metrics, d => picked.push(d.selected), () => false)
  win.accept(makeEvent({ id: 'g1', uid: '100', tags: ['gift'], text: '送出 小心心 ×1' }))
  win.accept(makeEvent({ id: 'g2', uid: '100', tags: ['gift'], text: '送出 小心心 ×2' }))
  win.flush()
  assert.equal(picked.length, 1)
  assert.equal(picked[0].text, '送出 小心心 ×3')
  assert.equal(metrics.counters.get('window.gift_merged'), 1)
  win.close()
})

test('TurnCoordinator bounded priority queue preserves SC/guard/gift order and merges queued gift combos', async t => {
  const seenPrompts: string[] = []
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(resolve => {
    releaseFirst = resolve
  })
  let reqCount = 0
  const turn = await setupCoordinator(t, async (request, response) => {
    let body = ''
    request.setEncoding('utf8')
    for await (const part of request) body += part
    const last = JSON.parse(JSON.parse(body).messages.at(-1).content)
    seenPrompts.push(last.selected.text)
    if (++reqCount === 1) await firstGate
    writeDelta(response, '谢谢支持！')
    finishStream(response)
  })

  const chat = makeEvent({ id: 'c1', uid: '1', tags: ['chat'], text: '普通聊天' })
  const gift1 = makeEvent({ id: 'g1', uid: '2', tags: ['gift'], text: '送出 小花 ×1' })
  const gift2 = makeEvent({ id: 'g2', uid: '2', tags: ['gift'], text: '送出 小花 ×4' })
  const guard = makeEvent({ id: 'm1', uid: '3', tags: ['guard'], text: '开通舰长' })
  const sc = makeEvent({ id: 's1', uid: '4', tags: ['sc'], text: '醒目留言(¥50)：辛苦了' })

  turn.window.accept(chat)
  turn.window.flush()
  await new Promise(resolve => setTimeout(resolve, 20))

  for (const event of [gift1, guard, sc, gift2]) {
    turn.window.accept(event)
    turn.window.flush()
  }

  releaseFirst()
  while (seenPrompts.length < 4) {
    await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  }
  assert.deepEqual(seenPrompts, [
    '普通聊天',
    '醒目留言(¥50)：辛苦了',
    '开通舰长',
    '送出 小花 ×5',
  ])
  assert.equal(turn.metrics.counters.get('queue.gift_merged'), 1)
})

test('P1-2: Window preserves identical-text SCs and multiple paid events in the same aggregation window', async t => {
  const seenPrompts: string[] = []
  const turn = await setupCoordinator(t, async (request, response) => {
    let body = ''
    request.setEncoding('utf8')
    for await (const part of request) body += part
    const last = JSON.parse(JSON.parse(body).messages.at(-1).content)
    seenPrompts.push(last.selected.text)
    writeDelta(response, '非常感谢支持！')
    finishStream(response)
  })

  const sc1 = makeEvent({ id: 'sc-1', uid: '101', tags: ['sc'], text: '醒目留言(¥30):加油!' })
  const sc2 = makeEvent({ id: 'sc-2', uid: '202', tags: ['sc'], text: '醒目留言(¥30):加油!' })
  const guard = makeEvent({ id: 'gd-1', uid: '303', tags: ['guard'], text: '开通舰长' })
  const gift = makeEvent({ id: 'gf-1', uid: '404', tags: ['gift'], text: '送出 小心心 ×2' })
  const chat = makeEvent({ id: 'ch-1', uid: '505', tags: ['chat'], text: '前排围观' })

  turn.window.accept(sc1)
  turn.window.accept(sc2)
  turn.window.accept(guard)
  turn.window.accept(gift)
  turn.window.accept(chat)
  turn.window.flush()

  while (seenPrompts.length < 4) {
    await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  }
  assert.deepEqual(seenPrompts, [
    '醒目留言(¥30):加油!',
    '醒目留言(¥30):加油!',
    '开通舰长',
    '送出 小心心 ×2',
  ])
})

test('failed active reply restores the rank of a non-head viewer before dequeue', async t => {
  const started = deferred(), release = deferred()
  let first = true
  const { coordinator, window, context, start } = await setupTurn(t, async (req, res) => {
    req.resume()
    if (first) {
      first = false
      started.resolve()
      await release.promise
      res.writeHead(400).end()
      return
    }
    writeDelta(res, firstSentence); finishStream(res)
  })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  window.markReplied(chat('before', 'B', 'before'))
  now += 30_000
  const active = start(chat('active', 'A', 'active'))
  await started.promise
  for (const uid of 'AB') {
    window.accept(chat(uid, uid, uid))
    now += 400
    window.flush()
  }
  const [b, a] = coordinator.operatorStatus.waiting
  assert.deepEqual([b.nickname, a.nickname], ['B', 'A'])
  release.resolve()
  await active
  for (let i = 0; i < 2 && coordinator.operatorStatus.busy; i++) await coordinator.waitForActiveTurn()
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.id), [a.id, b.id])
})

for (const gap of [-1, 0]) test('freshness is reevaluated across the queue at dedup boundary ' + gap, async t => {
  const { coordinator, window } = await setupTurn(t, () => assert.fail('paused'))
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  window.markReplied(chat('first', 'A', 'first'))
  now += 60_000
  window.markReplied(chat('second', 'B', 'second'))
  now += initial.dedupMs - 61_000
  window.accept(chat('A', 'A', 'A')); window.flush()
  const id = coordinator.operatorStatus.waiting[0].id
  now += 1000 + gap
  window.accept(chat('B', 'B', 'B')); window.flush()
  const rows = coordinator.operatorStatus.waiting
  assert.deepEqual(rows.map(row => row.nickname), gap < 0 ? ['B', 'A'] : ['A'])
  assert.equal(rows.at(-1)?.id, id)
})

for (const loss of ['expired', 'sc', 'unpin', 'skip'] as const) test('pinned question keeps its same-text reserve on ' + loss, async t => {
  const { coordinator, window, metrics } = await setupTurn(t, () => assert.fail('paused'))
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  window.accept(chat('B', 'B', 'Q')); window.flush()
  const id = coordinator.operatorStatus.waiting[0].id
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pin', id, requestId: 'pin' })
  now += 500
  window.accept(chat('C', 'C', 'new'))
  window.accept(chat('D', 'D', 'Q'))
  window.flush()
  assert.deepEqual(coordinator.operatorStatus.waiting.map(row => row.nickname), ['B', 'C'])
  if (loss === 'expired') {
    now += replyLimits.chatMs - 500
    coordinator.providerChanged()
  } else if (loss === 'sc') {
    window.accept({ ...chat('S', 'B', 'paid'), tags: ['sc'] }); window.flush()
  } else await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: loss, id, requestId: loss })
  const question = coordinator.operatorStatus.waiting.find(row => row.text === 'Q')
  if (loss === 'skip') {
    assert.equal(question, undefined)
    assert.equal(metrics.counters.get('queue.discarded_inputs'), 1)
  } else if (loss === 'unpin') assert.equal(question?.id, id)
  else {
    assert.equal(question?.nickname, 'D')
    assert.notEqual(question?.id, id)
    assert.equal(question?.pinned, false)
  }
})

for (const owner of ['pin', 'mention']) for (const loss of ['sc', 'expiry']) {
  test(`a full queue keeps a reserve for ${owner} after ${loss} despite a rejected sibling`, async t => {
    const { coordinator, window, metrics } = await setupTurn(t, () => assert.fail('paused'))
    let now = 100_000
    t.mock.method(performance, 'now', () => now)
    await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
    window.accept({ ...chat('B', 'B', 'Q'), tags: [owner === 'pin' ? 'chat' : 'mention'] })
    window.flush()
    const id = coordinator.operatorStatus.waiting[0].id
    if (owner === 'pin') await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pin', id, requestId: 'pin' })
    now += 500
    for (const uid of 'KL') {
      window.accept({ ...chat(uid, uid, uid), tags: ['keyword'] })
      window.flush()
    }
    const sibling = chat('C', 'C', 'unrelated')
    const reserve = chat('D', 'D', 'Q')
    for (const event of loss === 'sc' ? [sibling, reserve] : [reserve, sibling]) window.accept(event)
    window.flush()
    assert.equal(metrics.counters.get('queue.discarded_inputs'), 1)
    assert.equal(coordinator.operatorStatus.waiting.find(row => row.text === 'Q')?.id, id)
    if (loss === 'sc') {
      window.accept({ ...chat('S', 'B', 'paid'), tags: ['sc'] })
      window.flush()
    } else {
      now += replyLimits.chatMs - 500
      coordinator.providerChanged()
    }
    const next = coordinator.operatorStatus.waiting.find(row => row.text === 'Q')
    assert.equal(next?.nickname, 'D')
    assert.notEqual(next?.id, id)
    assert.equal(next?.pinned, false)
    assert.equal(next?.remainingMs, loss === 'sc' ? replyLimits.chatMs : 500)
    assert.equal(metrics.counters.get('queue.discarded_inputs'), 1)
  })
}

for (const queued of [false, true]) test('expired questions count once per text, queued=' + queued, async t => {
  const { coordinator, window, metrics } = await setupTurn(t, () => assert.fail('paused'))
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  for (const uid of 'ABC') window.accept(chat(uid, uid, uid === 'A' ? 'Q' : 'R'))
  if (queued) window.flush()
  now += replyLimits.chatMs
  window.flush()
  coordinator.providerChanged()
  assert.equal(coordinator.pendingCount, 0)
  assert.equal(metrics.counters.get('drop.pending_expired'), 2)
  assert.equal(metrics.counters.get('queue.discarded_inputs'), 2)
  assert.deepEqual(metrics.traces.list('recent').map(t => t.outcome), Array(3).fill('pending_expired'))
})

test('all blocked questions retain their original discard count and reason', async t => {
  const { coordinator, window, metrics } = await setupTurn(t, () => assert.fail('paused'))
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  for (const uid of 'ABC') {
    window.accept({ ...chat('old-' + uid, uid, 'old-' + uid), tags: ['mention'] })
    window.flush()
  }
  for (const uid of 'ABC') window.accept(chat(uid, uid, uid))
  window.flush()
  assert.equal(metrics.counters.get('queue.discarded_inputs'), 3)
  assert.equal(metrics.traces.list('recent').filter(t => t.outcome === 'pending_lower_priority').length, 3)
})

for (const age of [59_999, 60_000]) test('SC revocation wins expiry exactly once at ' + age, async t => {
  const audit: unknown[] = []
  const { coordinator, window, metrics } = await setupTurn(t, () => assert.fail('paused'), {
    observe: (source, event) => { if (source === 'danmaku') audit.push(event) },
  })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  window.accept({ ...chat('paid', 'B', 'private'), tags: ['sc'] })
  window.flush()
  now += age
  coordinator.revokeEvents(['paid'])
  coordinator.revokeEvents(['paid'])
  assert.deepEqual(coordinator.operatorStatus.recentPaid.map(p => [p.outcome, p.text, p.nickname]), [['revoked', '', '']])
  assert.equal(metrics.counters.get('sc.deleted'), 1)
  assert.deepEqual(audit, [{ type: 'revoked', ids: ['paid'], removed: 1 }])
  assert.equal(metrics.counters.has('drop.pending_expired'), false)
})

test('automatic ranking considers a newer reserve behind a cooling non-head speaker', async t => {
  const { coordinator, window, context } = await setupTurn(t, (req, res) => {
    req.resume(); writeDelta(res, firstSentence); finishStream(res)
  })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  for (const uid of 'ABC') window.markReplied(chat(uid, uid, uid))
  now += 9000
  window.accept(chat('A', 'A', 'Q')); window.flush()
  now += 500
  window.accept(chat('C', 'C', 'C')); window.flush()
  now += 500
  window.accept(chat('X', 'X', 'Q'))
  window.accept(chat('B', 'B', 'B')); window.flush()
  coordinator.revokeEvents(['X'])
  window.markReplied(chat('spoken', 'A', 'spoken'))
  assert.deepEqual(coordinator.operatorStatus.waiting.map(row => row.nickname), ['C', 'A'])
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'r' })
  for (let i = 0; i < 2 && coordinator.operatorStatus.busy; i++) await coordinator.waitForActiveTurn()
  assert.deepEqual(context.getMemorySnapshot().pairs.map(pair => pair.eventId), ['B', 'C'])
})

test('SC revoked after the expiry timer redacts and audits the existing receipt once', async t => {
  const audit: unknown[] = []
  const { coordinator, window, metrics } = await setupTurn(t, () => assert.fail('paused'), {
    observe: (source, event) => { if (source === 'danmaku') audit.push(event) },
  })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  window.accept({ ...chat('sc', 'B', 'private'), tags: ['sc'] })
  window.flush()
  now += replyLimits.paidMs
  t.mock.timers.tick(replyLimits.paidMs)
  const [expired] = coordinator.operatorStatus.recentPaid
  assert.equal(expired.outcome, 'expired')
  coordinator.revokeEvents(['sc'])
  coordinator.revokeEvents(['sc'])
  assert.deepEqual(coordinator.operatorStatus.recentPaid.map(p => [p.id, p.outcome, p.text, p.nickname]),
    [[expired.id, 'revoked', '', '']])
  assert.equal(metrics.counters.get('sc.deleted'), 1)
  assert.deepEqual(audit, [{ type: 'revoked', ids: ['sc'], removed: 1 }])
})

test('a known SC revocation beats late expiry and authentication failure', async t => {
  const { coordinator, window, context } = await setupTurn(t, (req, res) => { req.resume(); res.writeHead(401).end() })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  for (const id of ['expired', 'auth']) {
    window.accept({ ...chat(id, 'B', 'private'), tags: ['sc'] })
    context.revoke(new Set([id]))
    if (id === 'expired') now += replyLimits.paidMs
    window.flush()
    if (id === 'expired') {
      window.accept(chat('login', 'A', 'login')); window.flush()
      await coordinator.waitForActiveTurn()
      assert.equal(coordinator.llmState, 'auth_failed')
    }
  }
  assert.deepEqual(coordinator.operatorStatus.recentPaid.map(p => [p.outcome, p.nickname, p.text]),
    [['revoked', '', ''], ['revoked', '', '']])
})

test('a stale command cannot consume a due automatic wake-up or launch the new speaker', async t => {
  const { coordinator, window, context, events } = await setupTurn(t, (req, res) => {
    req.resume(); writeDelta(res, firstSentence); finishStream(res)
  })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  window.accept(chat('P', 'P', 'Q')); window.flush()
  const id = coordinator.operatorStatus.waiting[0].id
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pin', id, requestId: 'keep' })
  now += 10_000
  window.accept(chat('D', 'D', 'Q')); window.flush()
  Object.assign(coordinator, { mutedUntil: 115_000 })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'r' })
  now += 5_000
  for (const op of ['reply', 'skip', 'pin', 'unpin'] as const) {
    await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op, id, requestId: op })
    assert.ok(events.some(e => e.type === 'ack' && e.requestId === op && !e.ok))
    assert.equal(coordinator.operatorStatus.current, null)
  }
  t.mock.timers.tick(5_000)
  await coordinator.waitForActiveTurn()
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), ['D'])
})

test('skip excludes the whole live seat before another speaker expires and reserves compete', async t => {
  const { coordinator, window, metrics, context } = await setupTurn(t, (req, res) => {
    req.resume(); writeDelta(res, firstSentence); finishStream(res)
  })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  const reserve = chat('D', 'D', 'Q')
  window.viewers.markReplied(reserve, now - 10_000)
  window.accept(chat('P', 'P', 'Q')); window.flush()
  now += 1_000
  window.accept(reserve); window.flush()
  now += 1_000
  window.accept({ ...chat('K', 'K', 'K'), tags: ['mention'] })
  window.accept(chat('peer', 'peer', 'other'))
  window.flush()
  const [k, p] = coordinator.operatorStatus.waiting
  assert.equal(k.nickname, 'K')
  now = 100_000 + replyLimits.chatMs
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'skip', requestId: 's', id: k.id })
  const [d] = coordinator.operatorStatus.waiting
  assert.deepEqual([d.nickname, d.remainingMs], ['D', 1_000])
  assert.notEqual(d.id, p.id)
  assert.equal(metrics.counters.get('queue.discarded_inputs'), 2)
  assert.equal(metrics.counters.get('drop.operator'), 1)
  assert.deepEqual(metrics.traces.list('recent').map(e => e.outcome).sort(), ['cancelled', 'cancelled', 'pending_expired', null].sort())
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'r' })
  await coordinator.waitForActiveTurn()
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), ['D'])
})

for (const op of ['pin', 'reply', 'unpin'] as const) test('live manual target survives soft reranking on ' + op, async t => {
  const { coordinator, window, context, events } = await setupTurn(t, (req, res) => {
    req.resume(); writeDelta(res, firstSentence); finishStream(res)
  })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'pause' })
  window.accept(chat('A', 'A', 'Q'))
  window.accept(chat('B', 'B', 'R'))
  window.flush()
  const id = coordinator.operatorStatus.waiting[0].id
  if (op === 'unpin') await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pin', requestId: 'p', id })
  window.markReplied(chat('spoken', 'A', 'spoken'))
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op, requestId: 'manual', id })
  assert.ok(events.some(event => event.type === 'ack' && event.requestId === 'manual' && event.ok))
  if (op === 'reply') {
    await coordinator.waitForActiveTurn()
    assert.deepEqual(context.getMemorySnapshot().pairs.map(pair => pair.eventId), ['A'])
  } else {
    const [row] = coordinator.operatorStatus.waiting
    assert.deepEqual([row.id, row.nickname, row.pinned], [id, 'A', op === 'pin'])
    await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'resume' })
    await coordinator.waitForActiveTurn()
    assert.deepEqual(context.getMemorySnapshot().pairs.map(pair => pair.eventId), [op === 'pin' ? 'A' : 'B'])
  }
})

for (const direction of ['waiting', 'incoming']) test('transferred rank competes before capacity eviction: ' + direction, async t => {
  const { coordinator, window } = await setupTurn(t, () => assert.fail('paused'))
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  const send = (uid: string, text: string, tag: 'chat' | 'keyword' | 'mention') =>
    window.accept({ ...chat(uid, uid, text), tags: [tag] })
  const close = () => { window.flush(); now += 500 }
  if (direction === 'waiting') {
    send('B', 'Q', 'chat'); close()
    for (const uid of 'ZY') { send(uid, uid, 'keyword'); close() }
    send('X', 'X', 'mention')
    send('D', 'Q', 'mention'); close()
  } else {
    send('O', 'M', 'mention')
    send('S', 'Q', 'keyword'); close()
    send('X', 'X', 'chat')
    send('R', 'Q', 'chat'); close()
  }
  const waiting = () => coordinator.operatorStatus.waiting.map(row => row.nickname)
  const expected = direction === 'waiting' ? ['D', 'X', 'Y'] : ['O', 'S']
  assert.deepEqual(waiting(), expected)
  coordinator.providerChanged()
  assert.deepEqual(waiting(), expected)
})
