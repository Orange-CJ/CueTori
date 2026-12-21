import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { traceStepLimit, type EventTrace } from '../contracts/trace'
import { MemoryWriter } from '../server/MemoryWriter'
import { Metrics } from '../server/Metrics'
import { ReplyQueue } from '../server/ReplyQueue'
import { Window } from '../server/Window'
import { TraceTimeline } from '../web/src/panels/TracePanel'
import { isTracePage, traceJsonl } from '../web/src/state/trace'
import { makeEvent } from './fixtures'
import { firstSentence, setupTurn } from './fixtures/turn'
import { writeDelta, finishStream } from './fixtures/sse'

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
  assert.equal(trace.attempts, 2)
  assert.deepEqual(trace.steps.filter(s => s.code === 'started').map(s => s.turnId), [first.id, second.id])
  const error = trace.steps.find(s => s.code === 'llm_error')
  assert.equal(error?.status, 429)
  assert.equal(error?.state?.bufferedMs, 82)
  assert.equal(error?.state?.route, 'http')
  assert.equal(trace.steps.find(s => s.code === 'cooldown')?.delayMs, 1000)
  assert.deepEqual(trace.steps.flatMap(s => s.memory ?? []), ['retry', 'spoken'])
  const codes = trace.steps.map(s => s.code)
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

test('window and queue gift merges preserve the first trace through plugin clones and expiry', async () => {
  const metrics = new Metrics()
  const queue = new ReplyQueue(metrics)
  const window = new Window(metrics, d => queue.enqueue(d), () => false, undefined, async e => ({ ...e }))
  const gift = () => makeEvent({ tags: ['gift'], text: '送出 测试 ×1' })
  window.accept(gift())
  const first = metrics.traces.list('paid')[0].traceId
  window.accept(gift())
  await Promise.resolve()
  window.flush()
  window.accept(gift())
  await Promise.resolve()
  window.flush()
  queue.expire(Infinity)
  const row = queue.snapshot(null, false).recentPaid[0]
  assert.equal(row.outcome, 'expired')
  const trace = read(metrics, row.id)
  assert.equal(trace.traceId, first)
  const links = trace.steps.filter(s => s.code === 'gift_merge')
  assert.equal(links.length, 2)
  for (const link of links) {
    const other = read(metrics, link.relatedTraceId!)
    assert.equal(other.outcome, 'merged')
    assert.equal(other.steps.at(-1)?.relatedTraceId, first)
  }
  window.close()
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

test('llm auth drop records auth failure on selected and paid peers without tainting chat peers', async t => {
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
  const peerSummary = metrics.traces.list('recent').find(item => item.outcome === 'peer')
  assert.ok(peerSummary)
  const peerTrace = read(metrics, peerSummary.traceId)
  assert.equal(peerTrace.issue, false)
  assert.deepEqual(peerTrace.steps.map(s => s.code), ['received', 'peer'])
})
