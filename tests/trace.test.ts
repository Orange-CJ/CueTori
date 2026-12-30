import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import test, { type TestContext } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isRecapPage, recapLimits } from '../contracts/recap'
import { timingStages, type TurnTiming } from '../contracts/diagnostics'
import { RecapReadout } from '../web/src/panels/RecapPanel'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { traceStepLimit, type EventTrace } from '../contracts/trace'
import { MemoryWriter } from '../server/MemoryWriter'
import { Metrics } from '../server/Metrics'
import { TraceTimeline } from '../web/src/panels/TracePanel'
import { isTracePage, traceJsonl } from '../web/src/state/trace'
import { makeEvent } from './fixtures'
import { fixtureDir } from './fixtures/workspace'
import { firstSentence, setupTurn, waitingWindow } from './fixtures/turn'
import { writeDelta, finishStream } from './fixtures/sse'

async function openRecap(t: TestContext, { recap }: Metrics) {
  const directory = await mkdtemp(join(tmpdir(), 'cuetori-recap-'))
  t.after(async () => {
    await recap.close()
    await rm(directory, { recursive: true, force: true })
  })
  await recap.open(directory, false)
  return directory
}

test('recap spans trace expiry and the diagnostic window, keeps bookmarks and separates idle recovery', async t => {
  const metrics = new Metrics()
  const { recap, traces } = metrics
  const directory = await openRecap(t, metrics)
  let now = 0
  t.mock.method(performance, 'now', () => now)
  traces.receive(makeEvent(), false)
  const { id } = recap.page().sessions[0]
  await recap.command({ action: 'mark', id })
  now = 2000
  await recap.command({ action: 'mark', id })
  now = 16 * 60_000
  assert.deepEqual(traces.list('recent'), [])
  traces.receive(makeEvent(), false)
  const stages = Object.fromEntries(timingStages.map(k => [k, null])) as TurnTiming['stages']
  for (let i = 1; i <= 120; i++) {
    const timing: TurnTiming = { id: String(i), outcome: 'ok', stages: { ...stages, queue: i, total: i * 100 } }
    metrics.recordTurn(timing)
    recap.turn(id, false, timing, 0, 'spoken')
  }
  const turn = metrics.latestTurn!
  recap.turn(recap.idle(), true, { ...turn, outcome: 'interrupted' }, now)
  recap.turn(id, false, { ...turn, outcome: 'incomplete' }, now, 'spoken')
  assert.equal(recap.page().sessions[0].counts.recovered, 0)
  recap.turn(id, false, turn, now, 'spoken')
  assert.equal(metrics.timings().percentiles.queue.n, 100)
  const first = recap.page().sessions[0]
  assert.deepEqual(first.timing.queue, { n: 122, p50: 61, p95: 116 })
  assert.equal(first.timing.device.n, 0)
  assert.deepEqual(first.timeline.find(m => m.kind === 'quiet'), { kind: 'quiet', ms: 0, duration: now })
  assert.equal(first.counts.recovered, 1)
  assert.equal(first.counts.idle, 1)
  for (let i = 0; i < recapLimits.automatic; i++) metrics.count('audio.underrun')
  await recap.close()
  const next = new Metrics()
  await next.recap.open(directory, false)
  const page = next.recap.page()
  assert.ok(isRecapPage(page))
  assert.equal(page.sessions[0].status, 'exit')
  assert.equal(page.sessions[0].timeline.filter(m => m.kind === 'manual').length, 1)
  assert.ok(page.sessions[0].counts.omitted > 0)
  const html = renderToStaticMarkup(createElement(RecapReadout, { session: page.sessions[0] }))
  assert.match(html, /高光时间线/)
  assert.match(html, /手动高光/)
  assert.match(html, /122 个有效样本/)
  await next.recap.close()
})

test('a recent SC can be withdrawn from a closed recap without affecting the next session', async t => {
  const { coordinator, metrics, start } = await setupTurn(t, (req, res) => {
    req.resume()
    writeDelta(res, firstSentence)
    finishStream(res)
  })
  const directory = await openRecap(t, metrics)
  const { recap } = metrics
  const sc = makeEvent({ tags: ['sc'], text: 'private-content', uid: 'private-user', nickname: 'private-name', id: 'private-id' })
  await start(sc)
  await coordinator.waitForActiveTurn()
  const [first] = recap.page().sessions
  assert.equal(first.counts.spoken, 1)
  assert.equal(first.paid.replied, 1)
  assert.ok(first.timeline.some(m => m.kind === 'sc'))
  assert.ok(await recap.command({ action: 'end', id: first.id }))
  metrics.traces.receive(makeEvent(), false)
  assert.equal(recap.page().sessions.length, 1)
  assert.ok(await recap.command({ action: 'start', id: first.id }))
  assert.equal(await recap.command({ action: 'mark', id: first.id }), false)
  coordinator.revokeEvents([sc.id])
  await recap.close()
  const raw = await readFile(join(directory, 'recaps.json'), 'utf8')
  assert.doesNotMatch(raw, /private-|欢迎你|turn-test-key|traceId|nickname/)
  const [latest, old] = JSON.parse(raw)
  assert.equal(latest.paid.revoked, 0)
  assert.equal(old.paid.replied, 0)
  assert.equal(old.paid.revoked, 1)
  assert.deepEqual(old.timeline, [])
})

test('revoking an SC settled after recording stopped cannot debit an uncounted receipt', async t => {
  const metrics = new Metrics()
  const directory = await openRecap(t, metrics)
  const { queue } = waitingWindow(metrics)
  const { recap, traces } = metrics
  const sc = makeEvent({ tags: ['sc'] })
  traces.receive(sc, true)
  const [{ id }] = recap.page().sessions
  assert.ok(await recap.command({ action: 'end', id }))
  queue.settle({ selected: sc, peers: [] }, 'replied')
  assert.ok(await recap.command({ action: 'start', id }))
  queue.revoke(new Set([sc.id]), performance.now())
  assert.equal(queue.snapshot(null, false).recentPaid[0].outcome, 'revoked')
  assert.ok(isRecapPage(recap.page()))
  await recap.close()
  const restored = new Metrics().recap
  await restored.open(directory, false)
  const page = restored.page()
  assert.equal(page.storage, 'ok')
  assert.equal(page.sessions.length, 2)
  for (const session of page.sessions) {
    assert.equal(session.paid.replied, 0)
    assert.equal(session.paid.revoked, 0)
  }
  await restored.close()
})

test('recap reports a failed device end without credit for the caption', async t => {
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    writeDelta(res, firstSentence)
    finishStream(res)
  }, { device: { ready: true, pid: 0, filler: () => false, async cutoff() {}, async submit() {}, async end() { return false } } })
  await openRecap(t, turn.metrics)
  await turn.start()
  await turn.coordinator.waitForActiveTurn()
  const [session] = turn.metrics.recap.page().sessions
  assert.equal(session.counts.audioError, 1)
  assert.equal(session.counts.spoken, 0)
  assert.equal(session.counts.failed, 1)
})

for (const recover of [false, true]) {
  test(recover ? 'recap retries a failed live save on exit' : 'recap rejects a failed final save after tolerating live errors', async t => {
    const { recap } = new Metrics()
    const dir = join(await fixtureDir(t), 'runtime')
    await recap.open(dir, false)
    await writeFile(dir, 'block directory creation')
    assert.ok(await recap.command({ action: 'start', id: null }))
    assert.equal(recap.page().storage, 'failed')
    recap.receive('chat', false, false)
    assert.equal(recap.page().sessions[0].counts.chat, 1)

    if (!recover) {
      await assert.rejects(recap.close(), /Final recap save failed/)
      await recap.close()
      return
    }
    await rm(dir)
    await recap.close()
    assert.equal(recap.page().storage, 'ok')
    const [saved] = JSON.parse(await readFile(join(dir, 'recaps.json'), 'utf8'))
    assert.equal(saved.status, 'exit')
    assert.equal(saved.counts.chat, 1)
  })
}

test('a corrupt recap is isolated from the operator and never overwritten', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cuetori-bad-recap-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'recaps.json')
  const { recap } = new Metrics()
  await writeFile(path, '[{"unexpected":"private-content"}]')
  await recap.open(directory, true)
  recap.idle()
  const page = recap.page()
  assert.equal(page.storage, 'invalid')
  assert.equal(page.sessions[0].replay, true)
  assert.equal(isRecapPage(page), true)
  assert.doesNotMatch(JSON.stringify(page), /private-/)
  page.sessions[0].timeline.push({ ms: 0, kind: 'manual', ...{ text: 'private-content' } })
  assert.equal(isRecapPage(page), false)
  await recap.close()
  assert.equal(await readFile(path, 'utf8'), '[{"unexpected":"private-content"}]')
})

function read(metrics: Metrics, id: string): EventTrace {
  const trace = metrics.traces.read(id)
  assert.ok(trace)
  assert.ok(isTracePage(JSON.parse(JSON.stringify({ trace }))))
  return trace
}

test('one SC joins both attempts and its receipt, including 429 backoff but no raw content', async t => {
  let attempts = 0
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    if (++attempts === 1) {
      res.writeHead(429, { 'Retry-After': '1' })
      res.end('private-provider-message')
      return
    }
    writeDelta(res, firstSentence)
    finishStream(res)
  })
  const { metrics, coordinator } = turn
  await openRecap(t, metrics)
  metrics.traces.snapshot = () => ({
    pending: 2, llm: 'error', ttsReady: true, deviceReady: false, bufferedMs: 82, underruns: 3,
  })
  const first = await turn.start(makeEvent({
    tags: ['sc'], id: 'platform-secret', text: 'private-content', uid: 'viewer-uid', nickname: 'viewer-name',
  }))
  const [second] = await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(4500) })
  await coordinator.waitForActiveTurn()
  const receipt = coordinator.operatorStatus.recentPaid[0]
  assert.equal(new Set([first.id, second.id, receipt.id]).size, 3)
  const trace = read(metrics, receipt.id)
  assert.equal(trace.traceId, read(metrics, String(first.id)).traceId)
  assert.equal(trace.traceId, read(metrics, second.id).traceId)
  assert.equal(trace.outcome, 'replied')
  const recap = metrics.recap.page().sessions[0]
  assert.equal(recap.counts.sc, 1)
  assert.equal(recap.counts.selected, 1)
  assert.equal(recap.paid.replied, 1)
  assert.equal(recap.counts.spoken, 1)
  assert.equal(trace.attempts, 2)
  assert.deepEqual(trace.steps.filter(s => s.code === 'started').map(s => s.turnId), [first.id, second.id])
  const error = trace.steps.find(s => s.code === 'llm_error')
  assert.equal(error?.status, 429)
  assert.equal(error?.state?.bufferedMs, 82)
  assert.equal(error?.state?.route, 'http')
  assert.equal(trace.steps.find(s => s.code === 'cooldown')?.delayMs, 1000)
  assert.deepEqual(trace.steps.flatMap(s => s.memory ?? []), ['retry', 'spoken'])
  const codes = trace.steps.map(s => s.code)
  assert.equal(codes.filter(code => code === 'selected').length, 1)
  for (const code of ['retry', 'queued', 'dequeued', 'synthesis', 'raw_pcm', 'submit', 'accepted', 'ended'] as const)
    assert.ok(codes.includes(code), code)
  assert.equal(codes.includes('playout'), false) // the test device did not report a start
  assert.equal(metrics.traces.list('issues')[0].traceId, trace.traceId)
  const jsonl = traceJsonl(trace)
  const lines = jsonl.trimEnd().split('\n').map(line => JSON.parse(line))
  assert.equal(lines.length, trace.steps.length + 1)
  assert.ok(lines.every(line => line.traceId === trace.traceId))
  assert.doesNotMatch(jsonl, /private-|platform-secret|viewer-|turn-test-key|欢迎你|reasoning_chunk/)
  assert.equal(isTracePage({ trace: { ...trace, prompt: 'bad' } }), false)
  assert.equal(isTracePage({ trace: { ...trace, steps: [{ ...trace.steps[0], text: 'bad' }] } }), false)
  const html = renderToStaticMarkup(createElement(TraceTimeline, { trace, change() {} }))
  assert.match(html, /HTTP 429/)
  assert.match(html, /当时状态/)
  assert.match(html, /导出 JSONL/)
  assert.match(html, /已回复/)
})

test('manual skip has a trace before a turn exists, revocation updates it, duplicate does not hijack it', async t => {
  const { coordinator, window, metrics } = await setupTurn(t, () => assert.fail('unexpected HTTP request'))
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  const sc = makeEvent({ tags: ['sc'] })
  window.accept(sc)
  window.accept(sc)
  window.flush()
  const id = coordinator.operatorStatus.waiting[0].id
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'skip', id, requestId: 's' })
  const receipt = coordinator.operatorStatus.recentPaid[0]
  assert.deepEqual(metrics.timings().turns, [])
  const trace = read(metrics, receipt.id)
  assert.equal(trace.traceId, read(metrics, id).traceId)
  assert.equal(trace.outcome, 'cancelled')
  assert.deepEqual(trace.steps.map(s => s.code), ['received', 'selected', 'queued', 'paused', 'skip', 'operator', 'cancelled'])
  assert.equal(metrics.traces.list('recent').some(t => t.outcome === 'duplicate'), true)
  coordinator.revokeEvents([sc.id])
  assert.equal(read(metrics, receipt.id).outcome, 'revoked')
  assert.equal(metrics.traces.list('paid').length, 1)
})

for (const age of [14_999, 15_000]) test('same-text promotion preserves the old deadline and selection count at ' + age, async t => {
  const { coordinator, metrics, context, window } = await setupTurn(t, (req, res) => {
    req.resume(); writeDelta(res, firstSentence); finishStream(res)
  })
  await openRecap(t, metrics)
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'pause' })
  const newer = makeEvent({ uid: 'A', id: 'A', text: '同问？' })
  window.accept({ ...newer, uid: 'B', id: 'B' })
  window.flush()
  const oldId = coordinator.operatorStatus.waiting[0].id
  now += 1000
  window.accept(newer)
  window.flush()
  now = 100_000 + age
  window.markReplied(newer)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'resume' })
  await coordinator.waitForActiveTurn()
  const expected = age < 15_000
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), expected ? ['B'] : [])
  assert.equal(metrics.traces.read(oldId)?.outcome, expected ? 'replied' : 'pending_expired')
  assert.equal(metrics.recap.page().sessions[0].counts.selected, 2)
})

test('window and queue gift merges preserve the first trace through plugin clones and expiry', async t => {
  const metrics = new Metrics()
  await openRecap(t, metrics)
  const { queue, window } = waitingWindow(metrics, async e => ({ ...e }))
  const gift = () => makeEvent({ tags: ['gift'], text: '送出 测试 ×1' })
  window.accept(gift())
  const first = metrics.traces.list('paid')[0].traceId
  window.accept(gift())
  await Promise.resolve()
  window.flush()
  window.accept(gift())
  await Promise.resolve()
  window.flush()
  queue.refresh(Infinity)
  const row = queue.snapshot(null, false).recentPaid[0]
  assert.equal(row.outcome, 'expired')
  const trace = read(metrics, row.id)
  assert.equal(trace.traceId, first)
  const links = trace.steps.filter(s => s.code === 'gift_merge')
  const recap = metrics.recap.page().sessions[0]
  assert.equal(recap.counts.gift, 3)
  assert.equal(recap.counts.selected, 1)
  assert.equal(recap.counts.merged, 2)
  assert.equal(recap.paid.expired, 1)
  assert.equal(recap.counts.skipped, 1)
  assert.equal(links.length, 2)
  for (const link of links) {
    const other = read(metrics, link.relatedTraceId!)
    assert.equal(other.outcome, 'merged')
    assert.equal(other.steps.at(-1)?.relatedTraceId, first)
  }
  window.close()
})

for (const [first, total] of [[63, 65], [64, 65], [2, 67], [63, 128]]) test('gift split and remerge ' + first + '/' + total, async t => {
  const metrics = new Metrics()
  await openRecap(t, metrics)
  const { queue, window } = waitingWindow(metrics)
  t.after(() => window.close())
  const finishes = t.mock.method(metrics.traces, 'finish')
  for (let i = 1; i <= total; i++) {
    window.accept(makeEvent({ tags: ['gift'], text: '送出 测试 ×1' }))
    if (i === first || i === total) window.flush()
  }
  assert.deepEqual(queue.snapshot(null, false).waiting.map(row => row.text), ['送出 测试 ×64', '送出 测试 ×' + (total - 64)])
  const { counts } = metrics.recap.page().sessions[0]
  assert.deepEqual([counts.selected, counts.merged], [2, total - 2])
  queue.clear('operator')
  assert.equal(finishes.mock.callCount(), total)
})

test('clear finishes every peer transferred between unlaunched windows', async t => {
  const { coordinator, window, metrics } = await setupTurn(t, () => assert.fail('paused'))
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  for (const uid of ['A', 'B']) {
    window.accept(makeEvent({ uid, text: uid }))
    window.accept(makeEvent({ uid: 'peer' + uid, text: '同问？' }))
    window.flush()
  }
  await coordinator.handleCommand({ type: 'BARGE_IN', scope: 'all', requestId: 'clear' })
  const rows = metrics.traces.list('recent')
  assert.equal(rows.length, 4)
  assert.ok(rows.every(entry => entry.outcome))
})

for (const op of ['skip', 'revoke'] as const) test(op + ' at recovery commits only the automatic winner', async t => {
  const { coordinator, window, metrics, context } = await setupTurn(t, (req, res) => {
    req.resume(); writeDelta(res, firstSentence); finishStream(res)
  })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  await openRecap(t, metrics)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  const question = (uid: string) => makeEvent({ uid, id: uid, text: 'Q' })
  const k = question('K'), d = question('D')
  for (const e of [k, d]) window.viewers.markReplied(e, now - 30_000)
  window.accept(question('P')); window.flush()
  now += 1_000
  window.accept(k); window.flush()
  now += 8_000
  window.accept(d); window.flush()
  const trace = metrics.traces.list('recent')[0].traceId
  now += 1_000
  window.accept(makeEvent({ uid: 'S', id: 'sc', tags: ['sc'] })); window.flush()
  const id = coordinator.operatorStatus.waiting[0].id
  now = 114_000
  window.markReplied(d)
  Object.assign(coordinator, { mutedUntil: 115_000 })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'r' })
  const selected = () => metrics.recap.page().sessions[0].counts.selected
  const before = selected()
  now = 115_000
  if (op === 'skip') await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op, requestId: 's', id })
  else coordinator.revokeEvents(['sc'])
  await coordinator.waitForActiveTurn()
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), ['K'])
  assert.deepEqual(read(metrics, trace).steps.map(s => s.code), ['received', 'compressed'])
  assert.equal(selected() - before, 1)
})

test('dense chat candidates and pending filters preserve waiting SC trace and recap', async t => {
  const metrics = new Metrics()
  await openRecap(t, metrics)
  const { queue, window } = waitingWindow(metrics,
    event => event.id === 'held' ? new Promise(() => {}) : undefined)
  t.after(() => { window.close(); queue.clear('operator') })
  window.accept(makeEvent({ id: 'sc', tags: ['sc'] }))
  window.flush()
  const sc = queue.head!
  for (let i = 0; i < 4; i++) {
    for (let group = 0; group < 7; group++)
      for (let viewer = 0; viewer < 8; viewer++)
        window.accept(makeEvent({ uid: [i, group, viewer].join('-'), text: i + '-' + group }))
    if (i < 3) window.accept(makeEvent({ uid: 'end' + i, text: 'end' + i }))
  }
  window.accept(makeEvent({ id: 'held' }))
  for (let i = 1; i < 64; i++) window.accept(makeEvent())
  const pending = read(metrics, sc.id)
  queue.advance(window.viewers.at(performance.now()), false, { op: 'skip', id: sc.id })
  const receipt = queue.snapshot(null, false).recentPaid[0]
  const trace = read(metrics, receipt.id)
  assert.equal(trace.traceId, pending.traceId)
  assert.equal(trace.outcome, 'cancelled')
  assert.equal(metrics.recap.page().sessions[0].paid.cancelled, 1)
})

test('a withdrawal inside a paid retry snapshot preserves trace order', () => {
  const { traces } = new Metrics()
  const sc = makeEvent({ tags: ['sc'] })
  const id = randomUUID()
  traces.receive(sc, true)
  traces.start(sc, id)
  traces.snapshot = () => {
    traces.finish(sc, 'revoked')
    return { pending: 0, llm: 'error', ttsReady: true, deviceReady: true, bufferedMs: 0, underruns: 0 }
  }
  traces.note(id, 'retry')
  traces.note(sc, 'clear')
  const trace = traces.read(id)!
  assert.ok(isTracePage({ trace }))
  assert.equal(trace.outcome, 'revoked')
  assert.deepEqual(trace.steps.slice(-2).map(step => step.code), ['retry', 'revoked'])
  assert.equal(trace.last, 'revoked')
})

test('a disabled step recorder cannot orphan trace keys outside the retention pools', t => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const { traces } = new Metrics()
  t.mock.method(traces, 'note', () => {})
  const sc = makeEvent({ tags: ['sc'] })
  const id = randomUUID()
  traces.receive(sc, true)
  traces.start(sc, id)
  traces.finish(sc, 'replied')
  for (let i = 0; i < 600; i++) traces.receive(sc, false, 'duplicate')
  assert.equal(traces.read(id)?.outcome, 'replied')
  assert.equal(traces['index'].size, 512 + 2)
  now += 900_001
  assert.equal(traces.read(id), null)
  assert.equal(traces['index'].size, 0)
})

test('active, paid and anomalous traces survive chat churn, trim large traces and expire all aliases', t => {
  let clock = 1
  t.mock.method(performance, 'now', () => clock++)
  const { traces } = new Metrics()
  const sc = makeEvent({ tags: ['sc'] })
  const id = randomUUID()
  traces.receive(sc, true)
  traces.start(sc, id)
  for (let i = 0; i < 180; i++) traces.note(id, 'synthesis', { segmentIndex: i })
  traces.finish(sc, 'replied')
  const chat = makeEvent()
  traces.receive(chat, false)
  traces.finish(chat, 'failed')
  const pending = makeEvent()
  traces.receive(pending, false)
  const pendingId = traces.list('recent')[0].traceId
  const oldest = makeEvent()
  traces.receive(oldest, false)
  traces.finish(oldest, 'compressed')
  const oldId = traces.list('recent')[0].traceId
  for (let i = 0; i < 600; i++) traces.receive(makeEvent(), false, 'duplicate')
  assert.equal(traces.read(oldId), null)
  assert.equal(traces.list('issues').length, 1)
  assert.equal(traces.read(pendingId)?.outcome, null)
  const trace = traces.read(id)!
  assert.equal(trace.steps.length, traceStepLimit)
  assert.equal(trace.steps[0].code, 'received')
  assert.equal(trace.steps.at(-1)?.code, 'replied')
  assert.equal(trace.omitted, 183 - traceStepLimit)
  assert.ok(isTracePage({ trace }))
  clock += 900_001
  assert.equal(traces.read(id), null)
  assert.equal(traces.read(trace.traceId), null)
  assert.deepEqual(traces.list('recent'), [])
})

test('memory writes only acknowledge included committed turns, once, after a failed save', async () => {
  const metrics = new Metrics()
  const writer = new MemoryWriter(async () => {
    if (++attempt === 1) throw new Error('private-write-error')
  }, metrics)
  let attempt = 0
  const pairs = [1, 2].map(() => {
    const event = makeEvent()
    const id = randomUUID()
    metrics.traces.receive(event, false)
    metrics.traces.start(event, id)
    metrics.traces.note(id, 'committed')
    metrics.traces.finish(event, 'replied')
    return { id, ask: 'private-request', said: 'private-answer', ending: 'done' as const }
  })
  const schedule = (history: typeof pairs) => writer.schedule({ schemaVersion: 1, summary: '', profiles: {}, history })
  schedule([pairs[0]])
  const first = writer.flush()
  schedule(pairs)
  assert.equal(await first, false)
  assert.equal(read(metrics, pairs[0].id).last, 'save_failed')
  assert.equal(read(metrics, pairs[1].id).last, 'replied')
  assert.ok(await writer.flush())
  schedule(pairs)
  assert.ok(await writer.flush())
  for (const pair of pairs) {
    const trace = read(metrics, pair.id)
    assert.equal(trace.steps.filter(s => s.code === 'saved').length, 1)
    assert.doesNotMatch(JSON.stringify(trace), /private-/)
  }
})

test('chat links to the first admitted SC when one viewer sends two', t => {
  const metrics = new Metrics()
  const { window, queue } = waitingWindow(metrics)
  t.after(() => window.close())
  window.accept(makeEvent({ uid: 'A' }))
  const chat = metrics.traces.list('recent')[0].traceId
  window.accept(makeEvent({ uid: 'A', tags: ['sc'], text: 'first' }))
  const first = metrics.traces.list('paid')[0].traceId
  window.accept(makeEvent({ uid: 'A', tags: ['sc'], text: 'second' }))
  window.flush()
  assert.deepEqual(queue.snapshot(null, false).waiting.map(row => row.text), ['first', 'second'])
  const link = read(metrics, chat).steps.at(-1)!
  assert.equal(link.code, 'compressed')
  assert.equal(link.relatedTraceId, first)
})

for (const next of ['empty', 'weaker', 'fresh']) test('a gift combo takes the latest admitted peer group: ' + next, t => {
  const metrics = new Metrics()
  const { queue, window } = waitingWindow(metrics)
  t.after(() => window.close())
  const gift = () => makeEvent({ uid: 'A', tags: ['gift'], text: '送出 玫瑰 ×1' })
  window.accept(gift())
  window.accept(makeEvent({ uid: 'B', tags: ['chat', 'mention'], text: '@host' }))
  window.accept(makeEvent({ uid: 'C', text: '旧窗口' }))
  window.flush()
  window.accept(gift())
  if (next !== 'empty') window.accept(makeEvent({ uid: 'B', text: '新问题？' }))
  if (next === 'fresh') window.accept(makeEvent({ uid: 'D', text: '新窗口' }))
  window.flush()
  const selection = queue.refresh(performance.now())
  const reply = queue.next(selection, 0)!
  assert.equal(reply.selected.text, '送出 玫瑰 ×2')
  assert.deepEqual(reply.peers.flat().map(event => event.text), next === 'fresh' ? ['新窗口'] : ['@host', '旧窗口'])
  queue.settle(reply, 'replied')
  const outcomes = metrics.traces.list('recent').filter(row => row.kind === 'chat').map(row => row.outcome)
  const expected = next === 'fresh' ? ['peer', 'pending_replaced', 'pending_replaced'] : ['peer', 'peer']
  if (next !== 'empty') expected.push('pending_lower_priority')
  assert.deepEqual(outcomes.sort(), expected.sort())
})

test('paid admission prunes revoked peers and leaves the rest pending until settlement or discard', async t => {
  const { window, metrics, context, coordinator } = await setupTurn(t, () => assert.fail('paused'))
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  window.accept(makeEvent({ id: 'sc', uid: 's', tags: ['sc'] }))
  window.accept(makeEvent({ id: 'gone', uid: 'a', text: 'A' }))
  window.accept(makeEvent({ id: 'kept', uid: 'b', text: 'B' }))
  context.revoke(new Set(['gone']))
  window.flush()
  const revoked = metrics.traces.list('recent').find(row => row.outcome === 'revoked')!
  assert.deepEqual(read(metrics, revoked.traceId).steps.map(s => s.code), ['received', 'revoked'])
  const kept = metrics.traces.list('recent').find(row => row.kind === 'chat' && row.outcome === null)!
  assert.equal(kept.last, 'received')
  const id = coordinator.operatorStatus.waiting[0].id
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'skip', id, requestId: 's' })
  assert.equal(read(metrics, kept.traceId).outcome, 'cancelled')
})

test('authentication failure expires the old speaker without electing a doomed reserve', async t => {
  const { coordinator, metrics, window } = await setupTurn(t, (req, res) => { req.resume(); res.writeHead(401).end() })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  window.accept(makeEvent({ uid: 'P', text: 'Q' })); window.flush()
  const id = coordinator.operatorStatus.waiting[0].id
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pin', id, requestId: 'pin' })
  now += 10_000
  window.accept(makeEvent({ uid: 'D', text: 'Q' })); window.flush()
  const reserve = metrics.traces.list('recent')[0].traceId
  window.accept(makeEvent({ uid: 'S', tags: ['sc'] })); window.flush()
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'reply', id: coordinator.operatorStatus.waiting[0].id, requestId: 's' })
  now += 5_000
  await coordinator.waitForActiveTurn()
  assert.equal(read(metrics, id).outcome, 'pending_expired')
  assert.deepEqual(read(metrics, reserve).steps.map(s => s.code), ['received', 'llm_auth'])
  assert.equal(metrics.counters.get('queue.discarded_inputs'), 1)
})

test('llm auth drop rejects the full window without recording an unused peer', async t => {
  const { coordinator, window, metrics, start } = await setupTurn(t, (req, res) => {
    req.resume()
    res.writeHead(401)
    res.end('unauthorized')
  })
  await start(makeEvent({ text: '触发鉴权失败' }))
  await coordinator.waitForActiveTurn()
  const sc = makeEvent({ tags: ['sc'], uid: 'u1', text: '付费留言' })
  const gift = makeEvent({ tags: ['gift'], uid: 'u2', text: '送出 鲜花 ×1' })
  const peer = makeEvent({ uid: 'u3', text: '同窗普通弹幕' })
  window.accept(sc)
  window.accept(gift)
  window.accept(peer)
  window.flush()
  const receipts = coordinator.operatorStatus.recentPaid
  assert.equal(receipts.length, 2)
  for (const row of receipts) {
    const trace = read(metrics, row.id)
    assert.equal(trace.outcome, 'failed')
    assert.deepEqual(trace.steps.slice(-2).map(s => s.code), ['llm_auth', 'failed'])
  }
  const peerSummary = metrics.traces.list('recent').find(item => item.outcome === 'llm_auth')
  assert.ok(peerSummary)
  const peerTrace = read(metrics, peerSummary.traceId)
  assert.equal(peerTrace.issue, true)
  assert.deepEqual(peerTrace.steps.map(s => s.code), ['received', 'llm_auth'])

  // A chat-only window has no paid owner. The whole group was rejected by the same gate.
  const before = metrics.counters.get('queue.discarded_inputs') ?? 0
  for (const uid of ['x', 'y', 'z']) window.accept(makeEvent({ uid, text: uid === 'x' ? 'A' : 'B' }))
  window.flush()
  assert.equal(metrics.traces.list('recent').filter(row => row.outcome === 'llm_auth').length, 4)
  assert.equal(metrics.counters.get('queue.discarded_inputs'), before + 2)
})
