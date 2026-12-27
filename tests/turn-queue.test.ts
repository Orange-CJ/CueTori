import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { initial, replyLimits } from '../contracts/index'
import { Window, priority } from '../server/Window'
import { normalizeWorld } from '../server/DanmakuClient'
import { Metrics } from '../server/Metrics'
import { TurnCoordinator } from '../server/TurnCoordinator'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'
import { writeDelta, finishStream } from './fixtures/sse'
import { firstSentence, longSentence, deferred, setupTurn } from './fixtures/turn'
import { setupCoordinator } from './fixtures/coordinator'

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

test('B3 cooldown preserves pending priority and delays run without empty UI events', async () => {
  const c = new TurnCoordinator({ initialSettings: baseSettings, initialStageState: {},
    config: makeDummyConfig(), shutdownSignal: new AbortController().signal, metrics: new Metrics(),
    context: { isEventRevoked: () => false },
  } as any)
  const internal = c as any
  const runs: string[] = []
  internal.run = async (d: any) => { runs.push(d.id) }
  internal.mutedUntil = performance.now() + 80
  const decision = (id: string, priority: number) => ({ id, priority, selected: makeEvent(), others: [], arrived: performance.now() })
  try {
    c.schedule(decision('gift', 3))
    c.schedule(decision('chat', 0))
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
  const stopping = c.holdForModelChange().then(() => { settled = true })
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
  await stopping
  assert.equal(c.operatorStatus.waiting[0].id, item.id)
  const done = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  c.resumeAfterModelChange()
  assert.equal((await done)[0].id, item.id)
  await c.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
  await c.holdForModelChange()
  c.resumeAfterModelChange()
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
  const stopped = assert.rejects(c.holdForModelChange(), /run failed/).then(() => { settled = true })
  await new Promise(done => setImmediate(done))
  assert.equal(settled, false)
  gate.resolve()
  await stopped
  c.resumeAfterModelChange()
  assert.equal(c.operatorStatus.paused, false)
})

test('model change does not certify a cutoff completed by device replacement', async t => {
  const device = { ready: true, pid: 1, filler: () => true, async submit() {}, async end() {}, async cutoff() { this.pid++ } }
  const { coordinator: c } = await setupTurn(t, () => assert.fail(), { device })
  assert.ok(c.canTriggerFiller('intro'))
  await assert.rejects(c.holdForModelChange(), /device changed/)
  c.resumeAfterModelChange()
  assert.equal(c.operatorStatus.paused, false)
})

const chat = (id: string, uid: string, text: string) => makeEvent({ id, uid, nickname: uid, text })

test('equal-time gift overflow uses original member order after packing', async t => {
  const { coordinator, window } = await setupTurn(t, () => assert.fail('paused'))
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  t.mock.method(performance, 'now', () => 100_000)
  for (let i = 0; i < 4; i++) window.accept(makeEvent({ id: 'sc' + i, tags: ['sc'] }))
  window.flush()
  const gift = (id: string, uid: string) => window.accept({ ...chat(id, uid, '送出 花 ×1'), tags: ['gift'] })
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
  const win = new Window(metrics, d => picked.push(d.selected), () => false)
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

  turn.coordinator.schedule({ id: 't1', arrived: performance.now(), selected: chat, others: [], priority: 0 })
  await new Promise(resolve => setTimeout(resolve, 20))

  turn.coordinator.schedule({ id: 't2', arrived: performance.now(), selected: gift1, others: [], priority: 3 })
  turn.coordinator.schedule({ id: 't3', arrived: performance.now(), selected: guard, others: [], priority: 4 })
  turn.coordinator.schedule({ id: 't4', arrived: performance.now(), selected: sc, others: [], priority: 5 })
  turn.coordinator.schedule({ id: 't5', arrived: performance.now(), selected: gift2, others: [], priority: 3 })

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
