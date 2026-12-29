import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { audioFormat, initial, timing, type Payload, type ServerPayloads, type StreamEvent } from '../contracts/index'
import { acquireRuntimeLock, loadMemory, saveMemory } from '../server/config'
import { ContextManager, type PersistedMemory } from '../server/ContextManager'
import { LLMStreamWorker } from '../server/LLMStreamWorker'
import { MemoryWriter } from '../server/MemoryWriter'
import { Metrics } from '../server/Metrics'
import { TurnRuntime, type CoordinatorDeps } from '../server/TurnRuntime'
import { SummaryUnavailable, type ChatPair, type Prompt } from '../server/types'
import { Window } from '../server/Window'
import { observedWindow } from './fixtures/turn'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'
import { createServer } from 'node:http'
import { EventEmitter, once } from 'node:events'
import type { AddressInfo } from 'node:net'

const contextOptions = { enabled: true, ttlDays: 30, persistHistory: true }
const emptyMemory = { schemaVersion: 1, summary: '', profiles: {} } satisfies PersistedMemory
const pair = (id: string): ChatPair => ({ id, eventId: id, ask: id, said: `回复 ${id}`, ending: 'done' })
const sc = (id: string, uid: string) => makeEvent({ id, uid, tags: ['sc'], text: id })
const longIdPrefix = '醒'.repeat(199) + '🐟'

test('legacy room keys restore before revocation checks without joining sources or turn IDs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cuetori-source-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const a = 'external:one:123:m', b = 'external:two:123:m', plugin = 'plugin:one:123:m'
  const make = () => new ContextManager(null, undefined, contextOptions)
  const profile = (id: string) => ({ hitCount: 2, lastSeen: Date.now(), traits: ['我喜欢茶'], traitEventIds: [id] })
  const cm = make()
  cm.importState({
    ...emptyMemory, history: [pair(a), pair(b), pair(plugin)], pendingSummary: [pair(a), pair(b)],
    profiles: { 'external:one:v': profile(a), 'external:two:v': profile(b), 'plugin:one:v': profile(plugin) },
    summary: '旧摘要', summarizedEventIds: [a], revokedEventIds: [a, 'external:one:456:m', 'external:one:invalid:m'],
  })
  const saved = cm.exportState()
  assert.deepEqual(saved.profiles['external:one:v'].traits, [])
  assert.deepEqual(saved.profiles['external:two:v'].traitEventIds, ['external:two::m'])
  assert.deepEqual(saved.history?.map(p => [p.id, p.eventId]), [[b, 'external:two::m'], [plugin, 'plugin:one::m']])
  assert.deepEqual(saved.pendingSummary?.map(p => p.eventId), ['external:two::m'])
  assert.equal(saved.summary, '')
  assert.deepEqual(saved.revokedEventIds, ['external:one::m', 'external:one:invalid:m'])
  await saveMemory(saved, dir)
  const restored = make()
  restored.importState((await loadMemory(dir)).state)
  restored.revoke(['external:two::m'])
  await saveMemory(restored.exportState(), dir)
  const final = make()
  final.importState((await loadMemory(dir)).state)
  assert.ok(final.isEventRevoked('external:one::m') && final.isEventRevoked('external:two::m'))
  assert.deepEqual(final.exportState().history?.map(p => p.eventId), ['plugin:one::m'])
  assert.deepEqual(final.exportState().profiles['plugin:one:v'].traits, ['我喜欢茶'])
})

test('runtime ownership excludes a second writer until release and allows independent directories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vtuber-runtime-lock-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const owner = await acquireRuntimeLock(root)
  try {
    await assert.rejects(acquireRuntimeLock(root), /--runtime-dir/)
    const independent = await acquireRuntimeLock(join(root, 'other'))
    independent.close()
  } finally {
    owner.close()
    await once(owner, 'close')
  }
  const next = await acquireRuntimeLock(root)
  next.close()
})

test('revoking an active summary cancels its transport before a retry can resend the old batch', async () => {
  let request!: AbortSignal
  const context = new ContextManager(async (_, batch, signal) => {
    request = signal
    assert.equal(batch.length, initial.summaryBatch)
    await setImmediate()
    signal.throwIfAborted()
    return 'old'
  }, undefined, contextOptions)
  const pendingSummary = Array.from({ length: initial.summaryBatch }, (_, i) => pair(String(i)))
  context.importState({ ...emptyMemory, pendingSummary })
  context.revoke(new Set(['0']))
  assert.equal(request.aborted, true)
  await setImmediate()
  assert.equal(context.exportState().summary, '')
  assert.deepEqual(context.exportState().pendingSummary, pendingSummary.slice(1))
})

test('disabled summarization retains the pending batch and rejects manual compression', () => {
  const context = new ContextManager(null, undefined, contextOptions)
  const pendingSummary = Array.from({ length: initial.summaryBatch }, (_, i) => pair(String(i)))
  context.importState({ ...emptyMemory, pendingSummary })
  assert.equal(context.applyMemoryOp({ op: 'flush_summary' }).ok, false)
  assert.deepEqual(context.exportState().pendingSummary, pendingSummary)
  assert.equal(context.exportState().summaryRetry, undefined)
})

test('summary snapshots survive restart before dispatch, during dispatch and after durable completion', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'summary-restart-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stalled = gate()
  const pending = () => new ContextManager(async () => { await stalled.promise; return '旧进程结果' }, undefined, contextOptions)
  let context = pending()
  const ids = Array.from({ length: 16 }, (_, i) => String(i + 1))
  for (const id of ids.slice(0, 15)) context.commit(pair(id))
  await saveMemory(context.exportState(), dir)
  context = pending()
  context.importState((await loadMemory(dir)).state)
  assert.deepEqual(context.exportState().pendingSummary?.map(p => p.id), ids.slice(0, 7))
  context.commit(pair('16'))
  await saveMemory(context.exportState(), dir)
  const batches: string[][] = []
  const snapshots: PersistedMemory[] = []
  const restored = new ContextManager(async (_, batch) => {
    batches.push(batch.map(p => p.id))
    return '已完成'
  }, s => snapshots.push(s), contextOptions)
  restored.importState((await loadMemory(dir)).state)
  await setImmediate()
  assert.deepEqual(batches, [ids.slice(0, 8)])
  assert.deepEqual(snapshots.at(-1)?.pendingSummary, [])
  await saveMemory(snapshots.at(-1)!, dir)
  const final = new ContextManager(async () => assert.fail('already committed'), undefined, contextOptions)
  final.importState((await loadMemory(dir)).state)
  assert.deepEqual(final.exportState().summarizedEventIds, ids.slice(0, 8))
  context.revoke(new Set(['1']))
  await saveMemory(context.exportState(), dir)
  const clean = pending()
  clean.importState((await loadMemory(dir)).state)
  assert.deepEqual(clean.exportState().pendingSummary?.map(p => p.id), ids.slice(1, 8))
  stalled.release()
})

test('partial SSE timeout and empty stop preserve summary and batch until a successful retry', async t => {
  let attempts = 0
  let abort: AbortController
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (content: string, finish_reason: string | null) =>
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason }] }) + '\n\n')
    if (attempts === 1) {
      send('半截', null)
      setTimeout(() => abort.abort(), 40)
    } else {
      send(attempts === 2 ? '' : '完整摘要', 'stop')
      res.end('data: [DONE]\n\n')
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const endpoint = { url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, model: 'local' }
  const batch = Array.from({ length: 8 }, (_, i) => pair('sc-' + i))
  const events = new EventEmitter()
  const context = new ContextManager(async (_, pairs) => {
    attempts++
    assert.deepEqual(pairs, batch)
    abort = new AbortController()
    try { return await new LLMStreamWorker('fixture', baseSettings, abort.signal, endpoint).summarize([]) }
    finally { events.emit('attempt') }
  }, undefined, contextOptions)
  const result = () => once(events, 'attempt', { signal: AbortSignal.timeout(3000) })
  let done = result()
  context.importState({ ...emptyMemory, summary: '旧摘要', summarizedEventIds: ['old'], pendingSummary: batch })
  for (let i = 1; i <= 2; i++) {
    await done
    await setImmediate()
    const snapshot = context.exportState()
    assert.equal(attempts, i)
    assert.equal(snapshot.summary, '旧摘要')
    assert.deepEqual(snapshot.summarizedEventIds, ['old'])
    assert.deepEqual(snapshot.pendingSummary, batch)
    done = result()
    context.commit(pair('new-' + i))
  }
  await done
  await setImmediate()
  assert.equal(context.exportState().summary, '完整摘要')
  assert.deepEqual(context.exportState().pendingSummary, [])
  assert.deepEqual(context.exportState().summarizedEventIds, ['old', ...batch.map(p => p.id)])
})

test('provider outages back off without evicting the summary batch across restarts', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  let calls = 0
  const service = createServer((_req, res) => {
    if (++calls <= 3) res.writeHead(calls === 2 ? 429 : 503, { 'Retry-After': '2' }).end()
    else res.end('data: {"choices":[{"delta":{"content":"恢复"},"finish_reason":"stop"}]}\n\n')
  })
  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  t.after(() => { service.closeAllConnections(); service.close() })
  const endpoint = { url: 'http://127.0.0.1:' + (service.address() as AddressInfo).port, model: 'local' }
  const batch = Array.from({ length: initial.summaryBatch }, (_, i) => pair(String(i)))
  let state: PersistedMemory = { ...emptyMemory, pendingSummary: batch }
  for (let i = 1; i <= 3; i++) {
    let completed = gate()
    const context = new ContextManager(async () => {
      try { return await new LLMStreamWorker('fixture', baseSettings, new AbortController().signal, endpoint).summarize([]) }
      finally { completed.release() }
    }, undefined, contextOptions)
    context.importState(state)
    await completed.promise
    await setImmediate()
    now += 1999
    context.commit(pair('new-' + i))
    await setImmediate()
    state = context.exportState()
    assert.equal(calls, i)
    assert.equal(state.summaryRetry, undefined)
    assert.deepEqual(state.pendingSummary, batch)
    if (i === 3) {
      now++
      completed = gate()
      context.resumePendingSummary()
      await completed.promise
      await setImmediate()
      assert.equal(context.exportState().summary, '恢复')
      assert.deepEqual(context.exportState().pendingSummary, [])
    }
  }
})

test('poison summary batches are evicted on status-less in-stream errors and post-200 truncated SSE', async t => {
  for (const body of [
    'data: {"error":{"type":"invalid_request_error","code":"content_filter","message":"blocked"}}\n\n',
    'data: {"choices":[\n\n',
  ]) {
    let calls = 0
    const service = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (++calls <= 3) res.end(body)
      else res.end('data: {"choices":[{"delta":{"content":"第二批恢复"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    })
    service.listen(0, '127.0.0.1')
    await once(service, 'listening')
    t.after(() => { service.closeAllConnections(); service.close() })
    const endpoint = { url: 'http://127.0.0.1:' + (service.address() as AddressInfo).port, model: 'local' }
    const batch1 = Array.from({ length: initial.summaryBatch }, (_, i) => pair('b1-' + i))
    const batch2 = Array.from({ length: initial.summaryBatch }, (_, i) => pair('b2-' + i))
    const attemptGates = Array.from({ length: 4 }, () => gate())
    let attempt = 0
    const seenBatches: string[][] = []
    const context = new ContextManager(async (_, batch) => {
      const idx = attempt++
      seenBatches.push(batch.map(p => p.id))
      try {
        return await new LLMStreamWorker('fixture', baseSettings, new AbortController().signal, endpoint).summarize([])
      } finally {
        attemptGates[idx]?.release()
      }
    }, undefined, contextOptions)

    context.importState({ ...emptyMemory, pendingSummary: [...batch1, ...batch2] })
    await attemptGates[0].promise
    await setImmediate()
    assert.equal(context.droppedSummaryPairs, 0)

    context.resumePendingSummary()
    await attemptGates[1].promise
    await setImmediate()
    assert.equal(context.droppedSummaryPairs, 0)

    context.resumePendingSummary()
    await attemptGates[3].promise
    await setImmediate()
    assert.equal(calls, 4)
    assert.equal(context.droppedSummaryPairs, initial.summaryBatch)
    assert.deepEqual(seenBatches, [
      batch1.map(p => p.id),
      batch1.map(p => p.id),
      batch1.map(p => p.id),
      batch2.map(p => p.id),
    ])
    assert.equal(context.exportState().summary, '第二批恢复')
    assert.deepEqual(context.exportState().pendingSummary, [])
  }
})

test('summary retries a transient failure without further commits', { timeout: 2000 }, async () => {
  const batch = Array.from({ length: initial.summaryBatch }, (_, i) => pair('retry-' + i))
  let calls = 0
  const context = new ContextManager(async () => {
    if (++calls === 1) throw new SummaryUnavailable('busy', 20)
    return '自动恢复'
  }, undefined, contextOptions)
  context.importState({ ...emptyMemory, pendingSummary: batch })
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(context.exportState().summary, '自动恢复')
  assert.equal(calls, 2)
})

for (const transport of ['HTTP', 'SSE', 'SSE tail']) test(`summary authentication failure preserves the batch until explicit flush (${transport})`, async t => {
  const service = createServer((_req, res) => {
    if (transport === 'HTTP') res.writeHead(403).end()
    else {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const reject = () => res.end('data: {"error":{"status":"401","code":"unauthorized"}}\n\n')
      if (transport === 'SSE tail') {
        res.write('data: {"choices":[{"delta":{"content":"未确认摘要"},"finish_reason":"stop"}]}\n\n')
        setTimeout(reject, 450)
      } else reject()
    }
  })
  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  t.after(() => { service.closeAllConnections(); service.close() })
  const endpoint = { url: 'http://127.0.0.1:' + (service.address() as AddressInfo).port, model: 'local' }
  const attempted = gate()
  let calls = 0
  const context = new ContextManager(async () => {
    if (++calls > 1) return '已恢复'
    try { return await new LLMStreamWorker('fixture', baseSettings, new AbortController().signal, endpoint).summarize([]) }
    finally { attempted.release() }
  }, undefined, contextOptions)
  const batch = Array.from({ length: initial.summaryBatch }, (_, i) => pair('auth-' + i))
  context.importState({ ...emptyMemory, pendingSummary: batch })
  await attempted.promise
  await setImmediate()
  t.mock.method(performance, 'now', () => 1e10)
  context.resumePendingSummary()
  await setImmediate()
  assert.equal(calls, 1)
  assert.equal(context.getCounts().activeBatchCount, batch.length)
  assert.equal(context.exportState().summary, '')
  assert.deepEqual(context.exportState().pendingSummary, batch)
  assert.equal(context.applyMemoryOp({ op: 'flush_summary' }).ok, true)
  await setImmediate()
  assert.equal(context.exportState().summary, '已恢复')
})

test('in-stream unavailable status and pre-response transport errors back off as SummaryUnavailable', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  let calls = 0
  const service = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (++calls === 1) res.end('data: {"status":429,"error":{"code":"rate_limit","message":"slow down"}}\n\n')
    else res.end('data: {"choices":[{"delta":{"content":"限流后恢复"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  t.after(() => { service.closeAllConnections(); service.close() })
  const endpoint = { url: 'http://127.0.0.1:' + (service.address() as AddressInfo).port, model: 'local' }
  const batch = Array.from({ length: initial.summaryBatch }, (_, i) => pair('rl-' + i))

  let completed = gate()
  const context = new ContextManager(async () => {
    try { return await new LLMStreamWorker('fixture', baseSettings, new AbortController().signal, endpoint).summarize([]) }
    finally { completed.release() }
  }, undefined, contextOptions)
  context.importState({ ...emptyMemory, pendingSummary: batch })
  await completed.promise
  await setImmediate()
  assert.equal(calls, 1)
  assert.equal(context.droppedSummaryPairs, 0)
  assert.equal(context.exportState().summaryRetry, undefined)

  now += timing.llmRateLimitBackoffMs - 1
  context.resumePendingSummary()
  await setImmediate()
  assert.equal(calls, 1)

  now += 1
  completed = gate()
  context.resumePendingSummary()
  await completed.promise
  await setImmediate()
  assert.equal(calls, 2)
  assert.equal(context.exportState().summary, '限流后恢复')
  assert.equal(context.droppedSummaryPairs, 0)

  const closedServer = createServer()
  closedServer.listen(0, '127.0.0.1')
  await once(closedServer, 'listening')
  const closedPort = (closedServer.address() as AddressInfo).port
  closedServer.close()
  await once(closedServer, 'close')
  const closedEndpoint = { url: `http://127.0.0.1:${closedPort}`, model: 'local' }

  await assert.rejects(
    new LLMStreamWorker('fixture', baseSettings, new AbortController().signal, closedEndpoint).summarize([]),
    err => err instanceof SummaryUnavailable && err.retryAfterMs === timing.llmRateLimitBackoffMs
  )

  let transportDone = gate()
  let transportAttempts = 0
  const transportContext = new ContextManager(async () => {
    transportAttempts++
    try { return await new LLMStreamWorker('fixture', baseSettings, new AbortController().signal, closedEndpoint).summarize([]) }
    finally { transportDone.release() }
  }, undefined, contextOptions)
  transportContext.importState({ ...emptyMemory, pendingSummary: batch })
  await transportDone.promise
  await setImmediate()
  assert.equal(transportAttempts, 1)
  assert.equal(transportContext.droppedSummaryPairs, 0)
  assert.equal(transportContext.exportState().summaryRetry, undefined)
  transportContext.resumePendingSummary()
  await setImmediate()
  assert.equal(transportAttempts, 1)
})

test('summary eviction immediately advances a full waiting batch without a new commit', async () => {
  const snapshots: PersistedMemory[] = []
  const batches: string[][] = []
  let attempts = 0
  const context = new ContextManager(async (_, batch) => {
    attempts++
    batches.push(batch.map(p => p.id))
    if (attempts <= 3) throw new Error(`summary failed #${attempts}`)
    return '第二批已恢复'
  }, state => snapshots.push(state), contextOptions)

  for (let i = 0; i < initial.contextTurns + initial.summaryBatch; i++) {
    context.commit(pair(String(i)))
  }
  await setImmediate()
  assert.equal(attempts, 1)
  assert.equal(context.droppedSummaryPairs, 0)

  for (let i = initial.contextTurns + initial.summaryBatch; i < initial.contextTurns + initial.summaryBatch * 2; i++) {
    context.commit(pair(String(i)))
  }
  await setImmediate()
  assert.equal(attempts, 2)
  assert.equal(context.droppedSummaryPairs, 0)

  const beforeDropSnapshots = snapshots.length
  context.commit(pair('24'))
  await setImmediate()
  assert.equal(context.droppedSummaryPairs, initial.summaryBatch)
  assert.ok(snapshots.length > beforeDropSnapshots)
  assert.equal(attempts, 4)
  assert.deepEqual(batches[0], ['0', '1', '2', '3', '4', '5', '6', '7'])
  assert.deepEqual(batches[1], ['0', '1', '2', '3', '4', '5', '6', '7'])
  assert.deepEqual(batches[2], ['0', '1', '2', '3', '4', '5', '6', '7'])
  assert.deepEqual(batches[3], ['8', '9', '10', '11', '12', '13', '14', '15'])
  assert.equal(context.exportState().summary, '第二批已恢复')
  assert.deepEqual(context.exportState().pendingSummary?.map(p => p.id), ['16'])
})

test('summary shutdown during the third attempt preserves the batch and its two failures', async t => {
  const shutdown = new AbortController()
  const batch = Array.from({ length: 8 }, (_, i) => pair(String(i)))
  let attempts = 0
  const context = new ContextManager(async (_, _batch, signal) => {
    if (++attempts === 3) {
      await once(signal, 'abort')
      throw signal.reason
    }
    throw new Error('provider failure')
  }, undefined, contextOptions, shutdown.signal)
  context.importState({ ...emptyMemory, summary: '原摘要', pendingSummary: batch })
  await setImmediate()
  context.commit(pair('retry-2'))
  await setImmediate()
  context.commit(pair('retry-3'))
  assert.equal(attempts, 3)
  shutdown.abort()
  await setImmediate()
  context.resumePendingSummary()
  assert.equal(attempts, 3)
  assert.equal(context.getCounts().summarizing, false)
  assert.equal(context.droppedSummaryPairs, 0)
  assert.deepEqual(context.exportState().pendingSummary, batch)
  assert.equal(context.exportState().summary, '原摘要')
  const dir = await mkdtemp(join(tmpdir(), 'summary-shutdown-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await saveMemory(context.exportState(), dir)
  const restarted = new ContextManager(async () => { throw new Error('provider failure') }, undefined, contextOptions)
  restarted.importState((await loadMemory(dir)).state)
  await setImmediate()
  assert.equal(restarted.droppedSummaryPairs, 8)
})

test('summary failure budget follows the same batch across disk restarts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'summary-retry-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const batch = Array.from({ length: 8 }, (_, i) => pair(String(i)))
  await saveMemory({ ...emptyMemory, pendingSummary: batch }, dir)
  for (let attempt = 1; attempt <= 3; attempt++) {
    const writes: PersistedMemory[] = []
    const context = new ContextManager(async () => { throw new Error('bad batch') },
      snapshot => writes.push(snapshot), contextOptions)
    context.importState((await loadMemory(dir)).state)
    await setImmediate()
    assert.equal(writes.length, 1)
    assert.deepEqual(writes[0].pendingSummary, attempt < 3 ? batch : [])
    assert.equal(context.droppedSummaryPairs, attempt < 3 ? 0 : batch.length)
    await saveMemory(writes[0], dir)
  }
})

test('a manual partial batch keeps its retry budget across restart without consuming newer pairs', async () => {
  const batch = Array.from({ length: initial.summaryBatch - 1 }, (_, i) => pair(String(i)))
  const fail = async () => { throw new Error('bad batch') }
  const first = new ContextManager(fail, undefined, contextOptions)
  first.importState({ ...emptyMemory, pendingSummary: batch })
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.ok(first.applyMemoryOp({ op: 'flush_summary' }).ok)
    await setImmediate()
  }
  const state = first.exportState()
  assert.equal(state.summaryRetry?.failures, 2)
  for (const newer of [[], [pair('new')]]) {
    const restored = new ContextManager(fail, undefined, contextOptions)
    restored.importState({ ...state, pendingSummary: [...batch, ...newer] })
    await setImmediate()
    assert.equal(restored.droppedSummaryPairs, batch.length)
    assert.deepEqual(restored.exportState().pendingSummary, newer)
  }
})

test('a revoked member prevents the replacement batch from inheriting a persisted retry count', async () => {
  const rows = Array.from({ length: initial.summaryBatch + 1 }, (_, i) => pair(String(i)))
  const ids = rows.map(row => row.id)
  const context = new ContextManager(async () => { throw new Error('bad batch') }, undefined, contextOptions)
  context.importState({
    ...emptyMemory,
    pendingSummary: rows,
    revokedEventIds: [ids[0]],
    summaryRetry: { ids: ids.slice(0, -1), failures: 2 },
  })
  await setImmediate()
  assert.equal(context.droppedSummaryPairs, 0)
  assert.deepEqual(context.exportState().summaryRetry, { ids: ids.slice(1), failures: 1 })
})

test('ContextManager.importState({ autoDrain: false }) defers summary dispatch until resumePendingSummary', async () => {
  let summaryCalls = 0
  const batch = Array.from({ length: initial.summaryBatch }, (_, i) => pair(`defer-${i}`))
  const context = new ContextManager(async (_, pairs) => {
    summaryCalls++
    return `共${pairs.length}条`
  }, undefined, contextOptions)

  context.importState({
    ...emptyMemory,
    revokedEventIds: ['revoked-sc'],
    pendingSummary: batch,
  }, { autoDrain: false })

  await setImmediate()
  assert.equal(summaryCalls, 0)
  assert.equal(context.isEventRevoked('revoked-sc'), true)
  assert.deepEqual(context.exportState().pendingSummary?.map(p => p.id), batch.map(p => p.id))

  context.resumePendingSummary()
  await setImmediate()
  assert.equal(summaryCalls, 1)
  assert.equal(context.exportState().summary, `共${initial.summaryBatch}条`)
  assert.deepEqual(context.exportState().pendingSummary, [])
})

test('ContextManager.importState({ autoDrain: false }) pauses drain on null or legacy snapshots without pendingSummary', async () => {
  for (const snapshot of [
    null,
    {
      ...emptyMemory,
      summary: '旧摘要',
      history: Array.from({ length: initial.contextTurns }, (_, i) => pair('h-' + i)),
    },
  ]) {
    let summaryCalls = 0
    const context = new ContextManager(async (_, pairs) => {
      summaryCalls++
      return `摘要-${pairs.length}`
    }, undefined, contextOptions)

    context.importState(snapshot, { autoDrain: false })
    const commits = snapshot === null
      ? initial.contextTurns + initial.summaryBatch * 2
      : initial.summaryBatch * 2
    for (let i = 0; i < commits; i++) context.commit(pair('c-' + i))

    await setImmediate()
    assert.equal(summaryCalls, 0)
    assert.equal(context.droppedSummaryPairs, 0)
    assert.equal(context.exportState().pendingSummary?.length, initial.summaryBatch * 2)

    context.resumePendingSummary()
    await setImmediate()
    assert.equal(summaryCalls, 2)
    assert.equal(context.exportState().summary, `摘要-${initial.summaryBatch}`)
    assert.deepEqual(context.exportState().pendingSummary, [])
  }
})

test('import filters revoked pairs before limiting and restores profiles before dispatch', () => {
  const live = Array.from({ length: initial.summaryBatch * 3 }, (_, i) => pair(String(i)))
  const rows = [...live, pair('removed')]
  let atDispatch: PersistedMemory | undefined
  const context: ContextManager = new ContextManager(async () => {
    atDispatch = context.exportState()
    return '摘要'
  }, undefined, contextOptions)
  context.importState({ ...emptyMemory, pendingSummary: rows, revokedEventIds: ['removed'],
    profiles: { '42': { traits: ['观众'], hitCount: 2, lastSeen: Date.now() } } })
  assert.deepEqual(atDispatch?.pendingSummary, live)
  assert.deepEqual(atDispatch.profiles['42'].traits, ['观众'])
})

test('a commit before startup resumes keeps the restored batch and all queued pairs', () => {
  const rows = Array.from({ length: initial.summaryBatch * 3 }, (_, i) => pair(String(i)))
  const context = new ContextManager(async () => assert.fail('paused'), undefined, contextOptions)
  context.importState({ ...emptyMemory, pendingSummary: rows }, { autoDrain: false })
  context.commit(pair('startup'))
  assert.deepEqual(context.exportState().pendingSummary, rows)
  context.revoke(new Set([rows[0].eventId!]))
  assert.deepEqual(context.exportState().pendingSummary, rows.slice(1))
  assert.equal(context.droppedSummaryPairs, 0)
})

test('a partial restored batch can fill up during paused startup without losing pairs', () => {
  const rows = Array.from({ length: 7 }, (_, i) => pair(String(i)))
  const history = Array.from({ length: initial.contextTurns }, (_, i) => pair('history-' + i))
  const ctx = new ContextManager(async () => assert.fail('paused'), undefined, contextOptions)
  ctx.importState({ ...emptyMemory, history, pendingSummary: rows }, { autoDrain: false })
  const added = Array.from({ length: 17 }, (_, i) => pair('new-' + i))
  for (const item of added) ctx.commit(item)
  assert.deepEqual(ctx.exportState().pendingSummary, [...rows, ...history, ...added].slice(0, 24))
  assert.equal(ctx.droppedSummaryPairs, 0)
})

test('revoking a failed batch dispatches the replacement without a new commit', async () => {
  const calls: string[][] = []
  const context = new ContextManager(async (_, batch) => {
    calls.push(batch.map(p => p.id))
    if (calls.length === 1) throw new Error('summary failed')
    return '替换摘要'
  }, undefined, contextOptions)
  const rows = Array.from({ length: initial.summaryBatch * 3 }, (_, i) => pair(String(i)))
  context.importState({ ...emptyMemory, pendingSummary: rows })
  await setImmediate()
  context.revoke(new Set(['0']))
  await setImmediate()
  assert.deepEqual(calls.slice(1).flat(), rows.slice(1, 17).map(p => p.id))
  assert.deepEqual(context.exportState().pendingSummary, rows.slice(17))
  assert.equal(context.droppedSummaryPairs, 0)
  assert.equal(context.exportState().summary, '替换摘要')
})

test('a superseded summary cannot dispatch a deferred import when its request finishes', async () => {
  const old = gate()
  const calls: string[] = []
  const context = new ContextManager(async (_, batch) => {
    calls.push(batch[0].id)
    await old.promise
    return batch[0].id
  }, undefined, contextOptions)
  for (const id of ['old', 'new']) {
    context.importState({ ...emptyMemory, pendingSummary: Array.from({ length: initial.summaryBatch },
      (_, i) => pair(id + i)) }, { autoDrain: id === 'old' })
  }
  old.release()
  await setImmediate()
  assert.deepEqual(calls, ['old0'])
  assert.equal(context.exportState().summary, '')
  context.resumePendingSummary()
  await setImmediate()
  assert.equal(context.exportState().summary, 'new0')
})

function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

function setupCoordinator(
  t: TestContext,
  source: ContextManager | NonNullable<CoordinatorDeps['memory']>,
  stream: (prompt: Prompt) => AsyncGenerator<StreamEvent>,
  device: Partial<CoordinatorDeps['device']> = {},
) {
  const previousKey = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = 'memory-revocation-test'
  t.after(() => {
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = previousKey
  })
  t.mock.method(LLMStreamWorker.prototype, 'stream', stream)
  const events: Payload<ServerPayloads>[] = []
  const metrics = new Metrics()
  const coordinator = new TurnRuntime({
    config: makeDummyConfig({ ttsPlaybackMode: 'stream' }),
    runtimeDirectory: '.',
    metrics,
    ...(source instanceof ContextManager ? { context: source } : {
      memory: source, summarize: async () => '', profiles: contextOptions,
    }),
    tts: {
      ready: true,
      voice: 'bench',
      productionRtf: 1,
      async *synthesize() {
        yield { samples: Float32Array.of(0.25, -0.5), sampleRate: audioFormat.sampleRate }
      },
    },
    device: {
      ready: true,
      pid: 0,
      filler: () => false,
      async submit() { return true },
      async end() { return true },
      async cutoff() {},
      ...device,
    },
    voices: ['bench'],
    initialSettings: baseSettings,
    initialStageState: {},
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
  })
  const window = coordinator.attach({
    publish: event => { events.push(event) },
    updateSettings() {},
    updateStageState() {},
  })
  t.after(() => coordinator.close())
  return { coordinator, context: coordinator.context, window, metrics, events }
}

test('a replacement writer receives both schedule and flush on the same instance', async t => {
  class Writer {
    #snapshot?: PersistedMemory
    schedule(state: PersistedMemory) { this.#snapshot = state }
    async flush() { return this.#snapshot?.summary === 'edited' }
  }
  const { coordinator, events } = setupCoordinator(t, new Writer(), async function* () {})
  await coordinator.handleCommand({
    type: 'MEMORY_OP', requestId: 'edit', op: 'set_summary', baseSummary: '', summary: 'edited',
  })
  assert.deepEqual(events.filter(e => e.type === 'ack').map(e => e.ok), [true])
})

test('closing a runtime stops summaries even for a context without a shutdown signal', async t => {
  let requests = 0
  const context = new ContextManager(async (_, _batch, signal) => {
    requests++
    await once(signal, 'abort')
    return 'late'
  }, undefined, contextOptions)
  const { coordinator } = setupCoordinator(t, context, async function* () {})
  const pendingSummary = Array.from({ length: initial.summaryBatch }, (_, i) => pair(String(i)))
  context.importState({ ...emptyMemory, pendingSummary })
  coordinator.close()
  await setImmediate()
  assert.equal(requests, 1)
  assert.equal(context.getCounts().summarizing, false)
  assert.equal(context.exportState().summary, '')
  assert.deepEqual(context.exportState().pendingSummary, pendingSummary)
})

test('a preloaded context cannot supply scheduling without a flush binding', t => {
  const writer = new MemoryWriter(async () => {}, new Metrics())
  const context = new ContextManager(null, writer.schedule)
  assert.throws(() => setupCoordinator(t, context, async function* () {}), /complete writer/)
})

test('resaving an unchanged summary retries a failed handoff without another edit', async t => {
  const writes: string[] = []
  const writer = new MemoryWriter(async state => { writes.push(state.summary) }, new Metrics())
  t.after(() => writer.beginShutdown())
  let fail = false
  const { coordinator, context, events } = setupCoordinator(t, {
    schedule(snapshot, saved) {
      if (fail) throw Error('not scheduled')
      writer.schedule(snapshot, saved)
    },
    flush: writer.flush,
  }, async function* () {})
  const save = (baseSummary: string, summary: string) => coordinator.handleCommand({
    type: 'MEMORY_OP', requestId: baseSummary + summary, op: 'set_summary', baseSummary, summary,
  })
  await save('', 'A')
  fail = true
  await save('A', 'B')
  const version = context.getDirtyPayload().version
  fail = false
  await save('B', 'B')
  assert.deepEqual(events.filter(e => e.type === 'ack').map(e => e.ok), [true, false, true])
  assert.deepEqual(writes, ['A', 'B'])
  assert.equal(context.getDirtyPayload().version, version)
})

test('a rejected save handoff cannot skip SC cleanup or repeat it on retry', async t => {
  const started = gate(), finish = gate()
  t.after(finish.release)
  let attempts = 0, stops = 0
  let confirm!: () => void
  const { coordinator, context, window, metrics } = setupCoordinator(t, {
    schedule(state, saved) {
      if (++attempts === 1) throw Error('schedule unavailable')
      assert.deepEqual(state.revokedEventIds, ['active'])
      confirm = saved
    },
    async flush() { return true },
  }, async function* () {
    started.release()
    await finish.promise
    yield { type: 'done', finishReason: 'stop' }
  }, { async cutoff() { stops++ } })
  window.accept(sc('active', '11'))
  window.flush()
  await started.promise
  assert.equal(coordinator.revokeEvents(['active']).needsSave, true)
  assert.equal(stops, 1)
  assert.deepEqual(coordinator.operatorStatus.recentPaid.map(p => [p.outcome, p.nickname, p.text]), [['revoked', '', '']])
  assert.equal(context.revocationStatus('active'), 'pending')
  assert.equal(coordinator.revokeEvents(['active']).added.size, 0)
  assert.equal(coordinator.revokeEvents(['active']).needsSave, true)
  assert.equal(attempts, 2)
  assert.equal(context.revocationStatus('active'), 'pending')
  confirm()
  assert.equal(context.revocationStatus('active'), 'saved')
  finish.release()
  await coordinator.waitForActiveTurn(1000)
  assert.equal(stops, 1)
  assert.equal(metrics.counters.get('sc.deleted'), 1)
  assert.deepEqual(context.exportState().history, [])
})

test('a failed schedule leaves live settlement and manual edits observable', async t => {
  let flushes = 0
  const { coordinator, window, context, metrics, events } = setupCoordinator(t, {
    schedule() { throw Error('schedule unavailable') },
    async flush() { flushes++; return true },
  }, async function* () {
    yield { type: 'text', delta: '欢迎你来到直播间。' }
    yield { type: 'done', finishReason: 'stop' }
  })
  window.accept(makeEvent({ id: 'A', uid: '11', tags: ['chat'] }))
  window.flush()
  await coordinator.waitForActiveTurn()
  window.accept(makeEvent({ id: 'B', uid: '11', text: '追问', tags: ['chat'] }))
  assert.equal(metrics.counters.get('drop.recent_viewer'), 1)
  assert.equal(metrics.counters.get('turn.error'), undefined)
  assert.equal(events.filter(e => e.type === 'metrics').length, 1)
  assert.equal(context.getMemorySnapshot().pairs.length, 1)
  const version = context.getDirtyPayload().version
  const result = await coordinator.handleCommand({ type: 'MEMORY_OP', requestId: 'edit', op: 'clear_history' })
  assert.ok(result?.writeError)
  assert.equal(context.getDirtyPayload().version, version + 1)
  assert.ok(events.some(e => e.type === 'memory_snapshot' && !e.pairs.length))
  assert.deepEqual(events.filter(e => e.type === 'ack').map(e => e.ok), [false])
  assert.equal(flushes, 0)
})

test('MEMORY_OP waits for disk flush and reports a failed write after updating memory', async t => {
  const flush = gate()
  const { coordinator, context, events } = setupCoordinator(t, {
    schedule() {},
    async flush() {
      await flush.promise
      return false
    },
  }, async function* () {})
  const command = coordinator.handleCommand({
    type: 'MEMORY_OP', requestId: 'save-memory', op: 'set_summary', baseSummary: '', summary: '人工摘要',
  })
  assert.deepEqual(events.map(event => event.type), ['memory_snapshot'])
  assert.equal(context.getMemorySnapshot().summary, '人工摘要')

  flush.release()
  assert.deepEqual(await command, { writeError: new Error('memory flush failed') })
  assert.deepEqual(events.map(event => event.type), ['memory_snapshot', 'health', 'ack'])
  assert.deepEqual(events.at(-1), {
    type: 'ack', requestId: 'save-memory', ok: false, revision: baseSettings.revision,
    message: '记忆已更新，但写入磁盘失败',
  })
})

for (const mode of ['throw', 'reject'] as const) test('MEMORY_OP reports a flush ' + mode + ' as a memory failure', async t => {
  const { coordinator, events } = setupCoordinator(t, {
    schedule() {},
    flush() {
      if (mode === 'throw') throw Error('flush offline')
      return Promise.reject(Object.create(null))
    },
  }, async function* () {})
  const result = await coordinator.handleCommand({
    type: 'MEMORY_OP', requestId: 'edit', op: 'set_summary', baseSummary: '', summary: 'edited',
  })
  assert.ok(result?.writeError)
  assert.deepEqual(events.map(e => e.type), ['memory_snapshot', 'health', 'ack'])
  assert.deepEqual(events.at(-1), {
    type: 'ack', requestId: 'edit', ok: false, revision: baseSettings.revision, message: '记忆已更新，但写入磁盘失败',
  })
})

test('MEMORY_OP acknowledges its own file while a later dialogue still awaits persistence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'memory-ack-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const first = gate()
  const writer = new MemoryWriter(async state => {
    await first.promise
    await saveMemory(state, dir)
  }, new Metrics())
  const { coordinator, context, events } = setupCoordinator(t, writer, async function* () {})
  const command = coordinator.handleCommand({
    type: 'MEMORY_OP', requestId: 'A', op: 'set_summary', baseSummary: '', summary: 'A',
  })
  context.commit(pair('B'))
  writer.beginShutdown()
  first.release()
  assert.equal(await command, undefined)
  assert.deepEqual(events.filter(e => e.type === 'ack').map(e => [e.requestId, e.ok]), [['A', true]])
  const written = (await loadMemory(dir)).state as PersistedMemory
  assert.equal(written.summary, 'A')
  assert.deepEqual(written.history, [])
  assert.equal(await writer.drain(), true)
  const restored = new ContextManager(async () => '', undefined, contextOptions)
  restored.importState((await loadMemory(dir)).state)
  assert.equal(restored.exportState().summary, 'A')
  assert.deepEqual(restored.exportState().history?.map(p => p.id), ['B'])
})

test('a failed command keeps its negative ACK when the queued save coalesces a late revocation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'memory-revoke-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const first = gate()
  const writes: PersistedMemory[] = []
  const metrics = new Metrics()
  const writer = new MemoryWriter(async state => {
    writes.push(state)
    if (writes.length === 1) {
      await first.promise
      throw new Error('injected memory write failure')
    }
    await saveMemory(state, dir)
  }, metrics)
  const { coordinator, context, events } = setupCoordinator(t, writer, async function* () {})
  const command = coordinator.handleCommand({
    type: 'MEMORY_OP', requestId: 'A', op: 'set_summary', baseSummary: '', summary: 'A',
  })
  writer.beginShutdown()
  context.commit(pair('B'))
  const queued = writer.flush()
  context.revoke(new Set(['B']))
  const revoked = writer.force()
  assert.equal(queued, revoked)
  assert.equal(writes.length, 1)
  first.release()
  assert.deepEqual(await command, { writeError: new Error('memory flush failed') })
  assert.deepEqual(events.filter(e => e.type === 'ack').map(e => [e.requestId, e.ok]), [['A', false]])
  assert.equal(await revoked, true)
  assert.equal(await writer.drain(), true)
  assert.equal(writes.length, 2)
  assert.equal(metrics.faults.has('config_io'), false)
  const restored = new ContextManager(async () => '', undefined, contextOptions)
  restored.importState((await loadMemory(dir)).state)
  assert.equal(restored.isEventRevoked('B'), true)
  assert.deepEqual(restored.exportState().history, [])
})

test('automatic retries stop at five failures but a duplicate revoke can force one shared successor', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const metrics = new Metrics()
  let attempts = 0
  const writer = new MemoryWriter(() => {
    if (++attempts === 1) throw Error('synchronous write failure')
    if (attempts <= 6) return Promise.reject(Error('injected memory write failure'))
    return Promise.resolve()
  }, metrics)
  writer.schedule(emptyMemory)
  for (const ms of [500, 500, 1000, 2000, 4000, 30000]) {
    t.mock.timers.tick(ms)
    await setImmediate()
  }
  assert.equal(attempts, 5)
  assert.ok(metrics.faults.has('config_io'))
  const retry = writer.force()
  const repeated = writer.force()
  assert.equal(await retry, false)
  assert.equal(await repeated, true)
  assert.equal(attempts, 7)
  assert.equal(metrics.faults.has('config_io'), false)
})

for (const arrival of ['during', 'after']) test(`a revocation ${arrival} the fifth failed write keeps the capped delay`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fifth = gate()
  const writes: PersistedMemory[] = []
  const writer = new MemoryWriter(async state => {
    writes.push(state)
    if (writes.length === 5) await fifth.promise
    if (writes.length <= 5) throw Error('injected memory write failure')
  }, new Metrics())
  const context = new ContextManager(null, writer.schedule)
  context.revoke(['A'])
  for (const ms of [500, 500, 1000, 2000, 4000]) {
    t.mock.timers.tick(ms)
    await setImmediate()
  }
  assert.equal(writes.length, 5)
  if (arrival === 'during') context.revoke(['B'])
  fifth.release()
  await setImmediate()
  if (arrival === 'after') context.revoke(['B'])

  t.mock.timers.tick(3999)
  assert.equal(writes.length, 5)
  assert.equal(writer.status.failures, 5)
  assert.equal(context.revocationStatus('B'), 'pending')
  context.revoke(['C'])
  t.mock.timers.tick(1)
  await setImmediate()
  assert.equal(writes.length, 6)
  assert.deepEqual(writes[5].revokedEventIds, ['A', 'B', 'C'])
  assert.equal(context.revocationStatus('B'), 'saved')
  assert.equal(writer.status.failures, 0)
})

test('a revocation forced inside the save callback cannot be overwritten by the older snapshot', async () => {
  const saved: PersistedMemory[] = []
  let next!: Promise<boolean>
  const writer = new MemoryWriter(async state => {
    if (state.revokedEventIds?.length === 1) {
      context.revoke(['B'])
      next = writer.force()
    }
    saved.push(state)
  }, new Metrics())
  const context = new ContextManager(null, writer.schedule)
  context.revoke(['A'])
  assert.equal(await writer.force(), true)
  assert.equal(await next, true)
  assert.deepEqual(saved.map(state => state.revokedEventIds), [['A'], ['A', 'B']])
  assert.equal(context.revocationStatus('B'), 'saved')
})

for (const fault of ['onSaved', 'setFaultSource', 'clearFaultSource'] as const) {
  test(`a queued force keeps its own result when ${fault} throws`, async t => {
    const metrics = new Metrics()
    const logged = t.mock.method(console, 'error', () => {})
    const fail = () => { throw Error(fault) }
    if (fault !== 'onSaved') t.mock.method(metrics, fault, fail, { times: 1 })
    const writes: PersistedMemory[] = []
    const writer = new MemoryWriter(async state => {
      writes.push(state)
      if (writes.length === 1 && fault === 'setFaultSource') throw Error('disk')
    }, metrics)
    const context = new ContextManager(null, (snapshot, confirm) => {
      writer.schedule(snapshot, fault === 'onSaved' && !writes.length ? fail : confirm)
    })
    context.revoke(['A'])
    const first = writer.flush()
    context.revoke(['B'])
    const next = writer.force()
    assert.equal(writer.flush(), next)
    assert.deepEqual(await Promise.all([first, next]), [fault !== 'setFaultSource', true])
    assert.ok(logged.mock.calls.some(call => String(call.arguments[1]).includes(fault)))
    assert.equal(context.revocationStatus('A'), 'saved')
    assert.equal(context.revocationStatus('B'), 'saved')
    writer.beginShutdown()
    context.revoke(['C'])
    assert.equal(await writer.drain(), true)
    assert.deepEqual(writes.map(state => state.revokedEventIds), [['A'], ['A', 'B'], ['A', 'B', 'C']])
  })
}

test('a rejected write hands off to the queued snapshot without hiding the original error', async () => {
  const writes: string[] = []
  const writer = new MemoryWriter(async state => { writes.push(state.summary) }, new Metrics())
  // Fail the predecessor after IO, outside the normal storage failure and notification paths.
  writer.schedule({ ...emptyMemory, summary: 'A', get history(): never { throw Error('report failed') } })
  const first = writer.force()
  writer.schedule({ ...emptyMemory, summary: 'B' })
  const next = writer.force()
  await assert.rejects(first, /report failed/)
  assert.equal(await next, true)
  assert.deepEqual(writes, ['A', 'B'])
})

test('shutdown retries an in-flight failure and waits for a revoke arriving during its last save', async () => {
  const lastSave = gate()
  const release = gate()
  const writes: PersistedMemory[] = []
  const writer = new MemoryWriter(async state => {
    writes.push(state)
    if (writes.length <= 3) throw new Error('injected memory write failure')
    if (writes.length === 4) {
      lastSave.release()
      await release.promise
    } else await setImmediate()
  }, new Metrics())
  const context = new ContextManager(async () => '', writer.schedule, contextOptions)
  context.revoke(new Set(['A']))
  void writer.force()
  writer.beginShutdown()
  assert.equal(await writer.force(), false)
  assert.equal(writes.length, 2)
  const drained = writer.drain()
  await lastSave.promise
  context.revoke(new Set(['B']))
  void writer.force()
  release.release()
  assert.equal(await drained, true)
  assert.equal(writes.length, 5)
  assert.deepEqual(writes.at(-1)?.revokedEventIds, ['A', 'B'])
})

test('queued revocations spare a playing gift, but revoking its prompt history cuts it off without replay', async t => {
  const context = new ContextManager(async () => '', undefined, contextOptions)
  context.commit(pair('sc-in-history'))
  context.commit(pair('unrelated-history'))
  const firstAudio = gate()
  const finishFirst = gate()
  t.after(finishFirst.release)
  const selectedTexts: string[] = []
  const turn = setupCoordinator(t, context, async function* (prompt) {
    assert.equal(JSON.stringify(prompt).includes('sc-in-history'), selectedTexts.length === 0)
    selectedTexts.push(JSON.parse(prompt.at(-1)!.content).selected.text)
    yield { type: 'text', delta: '欢迎来到直播间，感谢大家的支持！' }
    if (selectedTexts.length === 1) await finishFirst.promise
    yield { type: 'done', finishReason: 'stop' }
  }, {
    async submit() { firstAudio.release() },
  })

  turn.window.accept(sc(longIdPrefix + '-window', '11'))
  turn.coordinator.revokeEvents(['', longIdPrefix])
  assert.equal(turn.window.hasCandidates, false)

  turn.window.accept(makeEvent({ id: 'other-viewer', uid: '12', tags: ['gift'], text: '送出 小心心 ×1' }))
  turn.window.flush()
  await firstAudio.promise
  await setImmediate() // Let the coordinator observe the resolved submit before scheduling the SC.
  turn.window.accept(sc('sc-queued-remove', '13'))
  turn.window.accept(sc('sc-queued-keep', '14'))
  turn.window.flush()
  turn.window.accept(makeEvent({ id: 'chat-queued-remove', uid: '15' }))
  turn.window.flush()
  turn.coordinator.revokeEvents(['sc-queued-remove', 'chat-queued-remove'])
  assert.equal(turn.events.some(event => event.type === 'BARGE_IN'), false)
  turn.coordinator.revokeEvents(['sc-in-history'])
  assert.equal(turn.events.filter(event => event.type === 'BARGE_IN').length, 1)
  assert.deepEqual(context.exportState().history?.map(item => item.id), ['unrelated-history'])

  finishFirst.release()
  await turn.coordinator.waitForActiveTurn()
  await turn.coordinator.waitForActiveTurn()
  assert.deepEqual(selectedTexts, ['送出 小心心 ×1', 'sc-queued-keep'])
  assert.deepEqual(
    turn.events.filter(event => event.type === 'speak_done').map(event => [event.ok, event.cancelled]),
    [[false, true], [true, false]],
  )
  const restored = new ContextManager(null, undefined, contextOptions)
  restored.importState(JSON.parse(JSON.stringify(context.exportState())))
  assert.deepEqual(restored.exportState().history?.map(item => item.eventId), [
    'unrelated-history', 'sc-queued-keep',
  ])
})

test('revoking the selected SC cuts it off and waitForActiveTurn waits for finalization', async t => {
  const context = new ContextManager(async () => '', undefined, contextOptions)
  const firstAudio = gate()
  const finishStream = gate()
  const finishCutoff = gate()
  t.after(finishStream.release)
  t.after(finishCutoff.release)
  const turn = setupCoordinator(t, context, async function* () {
    yield { type: 'text', delta: '感谢这条醒目留言，欢迎来到直播间！' }
    await finishStream.promise
    yield { type: 'done', finishReason: 'stop' }
  }, {
    async submit() { firstAudio.release() },
    cutoff: () => finishCutoff.promise,
  })

  turn.window.accept(sc(longIdPrefix + '-active', '21'))
  turn.window.flush()
  await firstAudio.promise
  turn.coordinator.revokeEvents([longIdPrefix])
  turn.coordinator.close()
  finishStream.release()
  let finalized = false
  const waiting = turn.coordinator.waitForActiveTurn().then(() => { finalized = true })
  await turn.coordinator.waitForActiveTurn(0)
  assert.equal(finalized, false)
  assert.equal(turn.events.filter(event => event.type === 'BARGE_IN').length, 1)
  finishCutoff.release()
  await waiting
  const done = turn.events.find(event => event.type === 'speak_done')
  assert.equal(done?.cancelled, true)
  assert.deepEqual(context.exportState().history, [])
})

test('restore excludes normalized revoked history, summary and traits before the first prompt', () => {
  const dirty: PersistedMemory[] = []
  const context = new ContextManager(async () => '', state => dirty.push(state), contextOptions)
  const lastSeen = Date.now()
  context.importState({
    ...emptyMemory,
    revokedEventIds: [longIdPrefix + '-previous'],
    summary: '已撤回的内容',
    summarizedEventIds: [longIdPrefix + '-summary'],
    history: [pair(longIdPrefix + '-history'), pair('unrelated')],
    profiles: {
      '41': { traits: ['旧画像', '对应的 SC 画像', '无关画像'], traitEventIds: [null, longIdPrefix + '-trait', 'unrelated'], lastSeen, hitCount: 3 },
      '42': { traits: ['旧版普通观众'], lastSeen, hitCount: 2 },
    },
  })
  const restored = context.exportState()
  assert.equal(restored.summary, '')
  assert.deepEqual(restored.history, [pair('unrelated')])
  assert.deepEqual(restored.profiles, {
    '41': { traits: ['旧画像', '无关画像'], traitEventIds: [null, 'unrelated'], lastSeen, hitCount: 3 },
    '42': { traits: ['旧版普通观众'], lastSeen, hitCount: 2 },
  })
  assert.deepEqual(restored.revokedEventIds, [longIdPrefix])
  assert.equal(context.revoke(new Set([longIdPrefix])).removed, 0)
  assert.equal(dirty.length, 0)
})

test('revocation removes pending pairs and rebuilds an in-flight summary using only the remaining batch', async () => {
  const first = gate()
  const batches: Array<{ old: string; ids: (string | undefined)[] }> = []
  const snapshots: PersistedMemory[] = []
  const context = new ContextManager(async (old, batch) => {
    batches.push({ old, ids: batch.map(item => item.eventId) })
    if (batches.length === 1) {
      await first.promise
      return '过期摘要'
    }
    return '干净摘要'
  }, state => snapshots.push(state), contextOptions)

  const batchIds = ['sc-in-flight', ...Array.from({ length: initial.summaryBatch - 1 }, (_, i) => `batch-${i}`)]
  const historyIds = ['sc-pending', 'history-keep', 'sc-history',
    ...Array.from({ length: initial.contextTurns - 3 }, (_, i) => `history-${i}`)]
  for (const id of [...batchIds, ...historyIds, 'next-history']) context.commit(pair(id))
  assert.deepEqual(batches, [{ old: '', ids: batchIds }])
  assert.equal(context.revoke(new Set(['sc-pending', 'sc-in-flight', 'sc-history'])).removed, 3)
  context.commit(pair('refill-history'))
  context.commit(pair('latest-history'))
  first.release()
  await setImmediate()

  const cleanIds = [...batchIds.slice(1), 'history-keep']
  assert.deepEqual(batches[1], { old: '', ids: cleanIds })
  assert.equal(snapshots.some(state => state.summary === '过期摘要'), false)
  assert.equal(context.exportState().history?.some(item => item.eventId === 'sc-history'), false)
  assert.deepEqual(context.exportState().summarizedEventIds, cleanIds)
  assert.equal(context.revoke(new Set(['unrelated-id'])).removed, 0)
  assert.equal(context.exportState().summary, '干净摘要')
  assert.equal(context.revoke(new Set([cleanIds[0]])).removed, 1)
  assert.equal(context.exportState().summary, '')
  assert.equal(context.exportState().summarizedEventIds, undefined)
})

test('clearing a completed summary discards its in-flight successor and requeues the clean batch', async () => {
  const first = gate()
  const batches: Array<{ old: string; ids: string[] }> = []
  const context = new ContextManager(async (old, batch) => {
    batches.push({ old, ids: batch.map(item => item.id) })
    if (batches.length === 1) await first.promise
    return old ? '仍有撤回内容' : '全量重建'
  })
  context.importState({ ...emptyMemory, summary: '旧 SC 摘要', summarizedEventIds: ['sc-completed'] })
  const ids = Array.from({ length: initial.summaryBatch + initial.contextTurns }, (_, i) => `clean-${i}`)
  for (const id of ids) context.commit(pair(id))
  assert.equal(context.revoke(new Set(['sc-completed'])).removed, 1)
  first.release()
  await setImmediate()
  assert.deepEqual(batches, [
    { old: '旧 SC 摘要', ids: ids.slice(0, initial.summaryBatch) },
    { old: '', ids: ids.slice(0, initial.summaryBatch) },
  ])
  assert.equal(context.exportState().summary, '全量重建')
})

test('revocation preserves the active batch and two full pending batches without dropping clean pairs', async () => {
  const first = gate()
  const batches: string[][] = []
  const context = new ContextManager(async (_old, batch) => {
    batches.push(batch.map(item => item.id))
    if (batches.length === 1) await first.promise
    return '摘要'
  }, undefined, contextOptions)
  const capacity = initial.summaryBatch * 2
  const ids = Array.from({ length: initial.summaryBatch + capacity + initial.contextTurns }, (_, i) => `pair-${i}`)
  for (const id of ids) context.commit(pair(id))

  const droppedBefore = context.droppedSummaryPairs
  assert.equal(context.revoke(new Set([ids[0]])).removed, 1)
  const clean = ids.slice(1, initial.summaryBatch + capacity)
  const snapshot = context.exportState()
  assert.deepEqual(snapshot.pendingSummary?.map(item => item.id), clean)
  assert.equal(context.getCounts().activeBatchCount, initial.summaryBatch)
  assert.equal(context.getCounts().pendingCount, capacity - 1)
  assert.equal(batches.length, 1)
  first.release()
  await setImmediate()

  assert.deepEqual(batches.slice(1).flat(), clean.slice(0, capacity))
  assert.deepEqual(context.exportState().pendingSummary, clean.slice(capacity).map(pair))
  assert.equal(context.droppedSummaryPairs, droppedBefore)
})

test('Window deduplicates overlong IDs by the same normalized ID used for revocation', () => {
  const metrics = new Metrics()
  const window = new Window(metrics, () => assert.fail('revoked candidate must not run'), () => false, () => false)
  window.accept(makeEvent({ id: longIdPrefix + '-original', uid: '71' }))
  window.accept(makeEvent({ id: longIdPrefix + '-duplicate', uid: '72' }))
  assert.equal(metrics.counters.get('drop.duplicate_id'), 1)
  assert.equal(window.revoke([longIdPrefix + '-withdrawal']), 1)
  window.accept(makeEvent({ id: longIdPrefix, uid: '73' }))
  assert.equal(metrics.counters.get('drop.duplicate_id'), 2)
  assert.equal(window.hasCandidates, false)
  window.close()
})

test('summary attribution becomes unavailable after exceeding its 1024-ID limit', async () => {
  const context = new ContextManager(async () => '累计摘要')
  context.importState({
    ...emptyMemory,
    summary: '旧摘要',
    summarizedEventIds: Array.from({ length: 1024 }, (_, i) => `summarized-${i}`),
  })
  for (let i = 0; i < initial.summaryBatch + initial.contextTurns; i++) context.commit(pair(`clean-${i}`))
  await setImmediate()
  assert.equal(context.exportState().summary, '累计摘要')
  assert.equal(context.exportState().summarizedEventIds, undefined)
  assert.equal(context.revoke(new Set(['unattributed-id'])).removed, 1)
  assert.equal(context.exportState().summary, '')
})

test('only a missed handoff needs a new snapshot when a pending target repeats', () => {
  const saved: (() => void)[] = []
  let calls = 0
  const context = new ContextManager(null, (_, confirm) => {
    if (++calls === 2) throw Error('B not scheduled')
    saved.push(confirm)
  })
  context.revoke(['A'])
  context.revoke(['B'])
  context.revoke(['A'])
  assert.equal(calls, 2)
  saved[0]()
  assert.equal(context.revocationStatus('B'), 'pending')
  context.revoke(['B'])
  assert.equal(calls, 3)
  saved[1]()
  assert.equal(context.revocationStatus('B'), 'saved')
})

test('a summary restarted by withdrawal survives a continuing schedule failure', async () => {
  const old = gate()
  let batches = 0, attempts = 0
  const context = new ContextManager(async () => {
    if (++batches === 1) await old.promise
    return 'updated'
  }, (_, confirm) => {
    if (++attempts <= 2) throw Error('schedule unavailable')
    confirm()
  })
  const clean = Array.from({ length: initial.summaryBatch }, (_, i) => pair(String(i)))
  context.importState({ ...emptyMemory, pendingSummary: [pair('removed'), ...clean] })
  context.revoke(['removed'])
  old.release()
  await setImmediate()
  assert.equal(attempts, 2)
  assert.equal(context.revocationStatus('removed'), 'pending')
  context.revoke(['removed'])
  assert.equal(context.revocationStatus('removed'), 'saved')
  assert.deepEqual(context.exportState().summarizedEventIds, clean.map(p => p.id))
})

test('only a successful snapshot containing a revocation can release its slot', async t => {
  const { dir } = await memoryDirectory(t)
  const hold = gate()
  let writes = 0
  const writer = new MemoryWriter(async state => {
    if (++writes === 1) await hold.promise
    if (writes === 2) throw new Error('injected write failure')
    await saveMemory(state, dir)
  }, new Metrics())
  writer.beginShutdown()
  const context = new ContextManager(null, writer.schedule)
  writer.schedule(emptyMemory)
  const old = writer.force()
  context.revoke(['B'])
  context.revoke(Array.from({ length: 2047 }, (_, i) => String(i)))
  hold.release()
  assert.equal(await old, true)
  assert.equal(context.revocationStatus('B'), 'pending')
  assert.equal(await writer.force(), false)
  assert.deepEqual([...context.revoke(['extra']).rejected], ['extra'])
  assert.equal(context.revoke(['B']).needsSave, true)
  assert.equal(await writer.force(), true)
  assert.equal(context.revoke(['B']).needsSave, false)
  const restored = new ContextManager(null)
  restored.importState((await loadMemory(dir)).state)
  assert.equal(restored.revocationStatus('B'), 'saved')
  // The duplicate touched B in memory but did not schedule a new snapshot.
  assert.deepEqual([...restored.revoke(['extra', 'B']).added], ['extra'])
  assert.equal(restored.isEventRevoked('B'), true)
  assert.equal(restored.isEventRevoked('0'), false)
})

test('a nested withdrawal on summary abort cannot restore the old batch', async () => {
  const batches: string[][] = []
  const context = new ContextManager(async (_, batch, signal) => {
    batches.push(batch.map(p => p.id))
    signal.addEventListener('abort', () => context.revoke(['B']), { once: true })
    return '摘要'
  }, undefined, contextOptions)
  const clean = Array.from({ length: initial.summaryBatch }, (_, i) => pair(String(i)))
  context.importState({ ...emptyMemory, pendingSummary: [pair('A'), pair('B'), ...clean] })
  context.revoke(['A'])
  await setImmediate()
  assert.equal(batches.length, 2)
  assert.deepEqual(batches[1], clean.map(p => p.id))
  assert.deepEqual(context.exportState().summarizedEventIds, batches[1])
})

test('duplicate revocation preserves subsequent manual edits and blocks late commits', () => {
  const context = new ContextManager(null, undefined, contextOptions)
  context.revoke(['A'])
  context.applyMemoryOp({ op: 'set_summary', baseSummary: '', summary: '新摘要' })
  const version = context.getDirtyPayload().version
  context.revoke(['A'])
  context.commit(pair('A'), '42')
  assert.equal(context.getDirtyPayload().version, version)
  assert.equal(context.exportState().summary, '新摘要')
  assert.deepEqual(context.exportState().history, [])
})

test('revoked IDs are limited to 2048 with LRU refresh on import and repeated revocation', () => {
  const context = new ContextManager(async () => '')
  const ids = Array.from({ length: 2050 }, (_, i) => `sc-${i}`)
  context.importState({ ...emptyMemory, revokedEventIds: [...ids, 'sc-2'] })
  assert.equal(context.isEventRevoked('sc-0'), false)
  assert.equal(context.isEventRevoked('sc-1'), false)
  assert.equal(context.exportState().revokedEventIds?.at(-1), 'sc-2')

  context.revoke(new Set(['sc-3']))
  context.revoke(new Set([longIdPrefix + '-new']))
  const persisted = context.exportState().revokedEventIds!
  assert.equal(persisted.length, 2048)
  assert.equal(context.isEventRevoked('sc-4'), false)
  assert.equal(context.isEventRevoked('sc-2'), true)
  assert.equal(context.isEventRevoked('sc-3'), true)
  assert.equal(context.isEventRevoked(longIdPrefix + '-replay'), true)
  assert.deepEqual(persisted.slice(-3), ['sc-2', 'sc-3', longIdPrefix])
})

async function memoryDirectory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-memory-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  return { dir, path: join(dir, 'memory.json') }
}

for (const persistHistory of [false, true]) {
  test(`memory rejects revoked SC, chat and gift replay before filtering after restart with persistHistory=${persistHistory}`, async t => {
    const { dir, path } = await memoryDirectory(t)
    const options = { ...contextOptions, persistHistory }
    const context = new ContextManager(async () => '', undefined, options)
    context.importState({ ...emptyMemory, summary: '独立摘要', summarizedEventIds: ['clean-summary'] })
    context.commit(pair('history-keep'), '51')
    context.revoke([longIdPrefix + '-persisted', 'alpha:7', 'alpha:8'])
    const state = context.exportState()
    assert.deepEqual(state.history, persistHistory ? [pair('history-keep')] : undefined)
    await saveMemory(state, dir)
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), state)
    const loaded = await loadMemory(dir)
    assert.equal(loaded.corrupted, false)

    const restarted = new ContextManager(async () => '', undefined, options)
    restarted.importState(loaded.state)
    assert.deepEqual(restarted.exportState(), state)
    const metrics = new Metrics()
    const selected: string[] = []
    const filter = t.mock.fn(() => undefined)
    const window = observedWindow(metrics, decision => selected.push(decision.selected.id), () => false, restarted.isEventRevoked, filter)
    t.after(() => window.close())
    window.accept(sc(longIdPrefix + '-replay', '52'))
    window.accept(makeEvent({ source: 'alpha', id: 'alpha:7' }))
    window.accept(makeEvent({ source: 'alpha', id: 'alpha:8', tags: ['gift'] }))
    assert.equal(window.hasCandidates, false)
    assert.equal(metrics.counters.get('drop.revoked'), 3)
    assert.equal(filter.mock.callCount(), 0)

    window.accept(makeEvent({ source: 'beta', id: 'beta:7' }))
    window.flush()
    window.accept(makeEvent({ source: 'beta', id: 'beta:8', tags: ['gift'] }))
    window.flush()
    assert.equal(filter.mock.callCount(), 2)
    assert.deepEqual(selected, ['beta:7', 'beta:8'])
  })
}

const ioError = (code: string) => Object.assign(new Error(`injected ${code}`), { code })

function mockRead(t: TestContext, path: string, errors: string[]) {
  const actualRead = fs.readFile
  const calls: string[] = []
  const mock = t.mock.method(fs, 'readFile', async (...args: Parameters<typeof fs.readFile>) => {
    if (args[0] === path) {
      calls.push(path)
      const code = errors.shift()
      if (code) throw ioError(code)
    }
    return actualRead(...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  return calls
}

function mockRename(t: TestContext, path: string, errors: string[]) {
  const actualRename = fs.rename
  const sources: string[] = []
  const mock = t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    if (args[1] === path) {
      sources.push(String(args[0]))
      const code = errors.shift()
      if (code) throw ioError(code)
    }
    return actualRename(...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  return sources
}

test('saveMemory retries EACCES and EPERM while replacing the old snapshot atomically', async t => {
  const { dir, path } = await memoryDirectory(t)
  await writeFile(path, JSON.stringify(emptyMemory))
  const sources = mockRename(t, path, ['EACCES', 'EPERM'])
  const next = { ...emptyMemory, revokedEventIds: ['sc-new'] }

  await saveMemory(next, dir)

  assert.equal(sources.length, 3)
  assert.equal(new Set(sources).size, 1)
  assert.match(basename(sources[0]), new RegExp(`^memory\\.${process.pid}\\.[0-9a-f]{16}\\.tmp$`))
  assert.deepEqual(await readdir(dir), ['memory.json'])
  assert.deepEqual(await loadMemory(dir), { state: next, corrupted: false })
})

test('saveMemory keeps the original snapshot and removes its temp file when rename exhausts retries', async t => {
  const { dir, path } = await memoryDirectory(t)
  const old = JSON.stringify(emptyMemory)
  await writeFile(path, old)
  const sources = mockRename(t, path, Array(5).fill('EPERM'))

  await assert.rejects(saveMemory({ ...emptyMemory, summary: '待落盘' }, dir), { code: 'EPERM' })

  assert.equal(sources.length, 5)
  assert.equal(await readFile(path, 'utf8'), old)
  assert.deepEqual(await readdir(dir), ['memory.json'])
})

test('loadMemory returns empty on the first ENOENT', async t => {
  const { dir, path } = await memoryDirectory(t)
  const calls = mockRead(t, path, [])
  assert.deepEqual(await loadMemory(dir), { state: null, corrupted: false })
  assert.equal(calls.length, 1)
})

test('loadMemory returns empty on ENOENT after an EACCES retry', async t => {
  const { dir, path } = await memoryDirectory(t)
  const calls = mockRead(t, path, ['EACCES'])
  assert.deepEqual(await loadMemory(dir), { state: null, corrupted: false })
  assert.equal(calls.length, 2)
})

test('loadMemory reads the original snapshot after a transient EACCES', async t => {
  const { dir, path } = await memoryDirectory(t)
  const state = { ...emptyMemory, revokedEventIds: ['sc-on-disk'] }
  await writeFile(path, JSON.stringify(state))
  const calls = mockRead(t, path, ['EACCES'])
  assert.deepEqual(await loadMemory(dir), { state, corrupted: false })
  assert.equal(calls.length, 2)
})

test('loadMemory rejects persistent EACCES and leaves the snapshot untouched', async t => {
  const { dir, path } = await memoryDirectory(t)
  const original = JSON.stringify({ ...emptyMemory, revokedEventIds: ['sc-protected'] })
  await writeFile(path, original)
  const calls = mockRead(t, path, Array(5).fill('EACCES'))
  await assert.rejects(loadMemory(dir), { code: 'EACCES' })
  assert.equal(calls.length, 5)
  assert.equal(await readFile(path, 'utf8'), original)
  assert.deepEqual(await readdir(dir), ['memory.json'])
})

for (const raw of ['{broken JSON', '{"schemaVersion":2}', '[]']) {
  test(`loadMemory backs up invalid memory and reports corruption: ${raw}`, async t => {
    const { dir, path } = await memoryDirectory(t)
    await writeFile(path, raw)
    const logged = t.mock.method(console, 'error', () => {})
    assert.deepEqual(await loadMemory(dir), { state: null, corrupted: true })
    assert.equal(logged.mock.calls[0].arguments[0], 'memory.corrupt')
    const files = await readdir(dir)
    assert.equal(files.length, 1)
    assert.match(files[0], /^memory\.corrupt\.\d+\.json$/)
    assert.equal(await readFile(join(dir, files[0]), 'utf8'), raw)
    assert.deepEqual(await loadMemory(dir), { state: null, corrupted: false })
  })
}

test('loadMemory reports corruption even when moving the original file fails', async t => {
  const { dir, path } = await memoryDirectory(t)
  const raw = '{broken JSON'
  await writeFile(path, raw)
  t.mock.method(Date, 'now', () => 123)
  const sources = mockRename(t, join(dir, 'memory.corrupt.123.json'), ['EACCES'])
  const logged = t.mock.method(console, 'error', () => {})
  assert.deepEqual(await loadMemory(dir), { state: null, corrupted: true })
  assert.deepEqual(sources, [path])
  assert.deepEqual(logged.mock.calls.map(call => call.arguments[0]), ['memory.corrupt_backup', 'memory.corrupt'])
  assert.equal(await readFile(path, 'utf8'), raw)
})

test('ContextManager memory snapshot, atomic ops, epoch guard, flush_summary and reset_all preserve revokedEventIds', async () => {
  let resolveSlowSummary!: (value: string) => void
  let summaryCalls = 0
  const retry = gate()
  const dirtyVersions: number[] = []
  const context = new ContextManager(
    async () => {
      summaryCalls++
      if (summaryCalls === 1) {
        return new Promise<string>(resolve => {
          resolveSlowSummary = resolve
        })
      }
      await retry.promise
      return '手动压缩后的新摘要'
    },
    undefined,
    { enabled: false, ttlDays: 30, persistHistory: true },
    undefined,
    dirty => dirtyVersions.push(dirty.version)
  )

  context.revoke(new Set(['revoked-1']))
  for (let i = 0; i < initial.contextTurns + 2; i++) {
    context.commit(pair(`p-${i}`))
  }

  // Manual flush_summary works even when pending < summaryBatch
  const flushRes = context.applyMemoryOp({ op: 'flush_summary' })
  assert.equal(flushRes.ok, true)
  assert.equal(summaryCalls, 1)
  assert.equal(context.getCounts().summarizing, true)

  // The old result is ignored and the retained batch is retried.
  const editRes = context.applyMemoryOp({ op: 'set_summary', baseSummary: '', summary: '人工纠偏摘要' })
  assert.equal(editRes.ok, true)
  resolveSlowSummary('过期慢响应不应覆盖人工摘要')
  await setImmediate()
  assert.equal(context.getMemorySnapshot().summary, '人工纠偏摘要')
  assert.equal(summaryCalls, 2)
  retry.release()
  await setImmediate()
  assert.equal(context.getMemorySnapshot().summary, '手动压缩后的新摘要')

  // Viewer profile toggle + manual trait add/delete + source classification
  context.setViewerProfilesEnabled(true)
  assert.equal(context.viewerProfilesEnabled, true)
  assert.equal(context.applyMemoryOp({ op: 'add_trait', uid: 'bad uid!', text: '非法' }).ok, false)
  assert.equal(context.applyMemoryOp({ op: 'add_trait', uid: '12345', text: '喜欢猫猫' }).ok, true)
  assert.equal(context.applyMemoryOp({ op: 'add_trait', uid: 'blivechat-open:open-1', text: '常驻舰长' }).ok, true)
  const snap = context.getMemorySnapshot()
  assert.equal(snap.profiles.find(p => p.uid === '12345')?.source, 'bili')
  assert.equal(snap.profiles.find(p => p.uid === 'blivechat-open:open-1')?.source, 'blivechat')
  const deleteTrait = { op: 'delete_trait', uid: '12345', text: '喜欢猫猫', eventId: null } as const
  assert.deepEqual(context.applyMemoryOp({ ...deleteTrait, eventId: 'stale-event' }), {
    ok: false, message: '该特征已变更或不存在，请刷新后重试',
  })
  assert.equal(context.applyMemoryOp({ ...deleteTrait, text: '过期特征' }).ok, false)
  assert.deepEqual(context.getMemorySnapshot(), snap)
  assert.equal(context.applyMemoryOp(deleteTrait).ok, true)
  assert.equal(context.getMemorySnapshot().profiles.find(p => p.uid === '12345')?.traits.length, 0)

  // Delete single pair and verify reset_all preserves revokedEventIds
  assert.equal(context.applyMemoryOp({ op: 'delete_pair', id: 'p-9' }).ok, true)
  assert.equal(context.getMemorySnapshot().pairs.some(p => p.id === 'p-9'), false)
  assert.equal(context.applyMemoryOp({ op: 'reset_all' }).ok, true)
  const afterReset = context.getMemorySnapshot()
  assert.equal(afterReset.summary, '')
  assert.equal(afterReset.pairs.length, 0)
  assert.equal(afterReset.profiles.length, 0)
  assert.equal(afterReset.counts.revokedCount, 1)
  assert.ok(dirtyVersions.length > 0)
})

for (const op of ['set_summary', 'delete_pair'] as const) {
  test(`${op} preserves unselected pairs with a full pending queue and in-flight batch`, async () => {
    const first = gate()
    const calls: Array<{ old: string; ids: string[] }> = []
    const context = new ContextManager(async (old, batch) => {
      calls.push({ old, ids: batch.map(item => item.id) })
      if (calls.length === 1) {
        await first.promise
        return '过期摘要'
      }
      return '新摘要'
    }, undefined, contextOptions)
    const batchSize = initial.summaryBatch
    const rows = Array.from({ length: batchSize * 3 }, (_, i) => pair(`queued-${i}`))
    context.importState({ ...emptyMemory, pendingSummary: rows })
    assert.equal(context.getCounts().pendingCount, batchSize * 2)
    assert.equal(context.getCounts().summarizing, true)

    const active = rows.slice(0, batchSize)
    const pending = rows.slice(batchSize)
    const retained = op === 'delete_pair' ? active.slice(1) : active
    const result = context.applyMemoryOp(op === 'delete_pair'
      ? { op, id: active[0].id }
      : { op, baseSummary: '', summary: '人工摘要' })
    assert.equal(result.ok, true)
    assert.equal(context.getCounts().activeBatchCount, retained.length)
    assert.equal(context.getCounts().pendingCount, pending.length)
    assert.deepEqual(context.exportState().pendingSummary, [...retained, ...pending])
    assert.equal(context.droppedSummaryPairs, 0)

    first.release()
    await setImmediate()
    assert.deepEqual(calls[1], {
      old: op === 'set_summary' ? '人工摘要' : '',
      ids: retained.map(item => item.id),
    })
    assert.deepEqual(calls.slice(1).flatMap(call => call.ids), [...retained, ...pending].map(item => item.id))
    assert.deepEqual(context.exportState().pendingSummary, [])
    assert.equal(context.droppedSummaryPairs, 0)
  })
}

for (const op of ['clear_history', 'reset_all'] as const) {
  test(`${op} lets fresh pairs summarize after a pause or retry backoff`, async t => {
    t.mock.method(performance, 'now', () => 0)
    const batch = Array.from({ length: initial.summaryBatch }, (_, i) => pair(`old-${i}`))
    for (const paused of [true, false]) {
      let calls = 0
      const context = new ContextManager(async () => {
        calls++
        if (!paused && calls === 1) throw new SummaryUnavailable('provider unavailable', 60_000)
        return '新对话摘要'
      }, undefined, contextOptions)
      context.importState({ ...emptyMemory, pendingSummary: batch }, { autoDrain: !paused })
      await setImmediate()
      const callsBeforeReset = paused ? 0 : 1
      assert.equal(calls, callsBeforeReset)
      assert.equal(context.getCounts().activeBatchCount, batch.length)

      assert.equal(context.applyMemoryOp({ op }).ok, true)
      for (let i = 0; i < initial.contextTurns + initial.summaryBatch; i++) {
        context.commit(pair(`fresh-${i}`))
      }
      await setImmediate()
      assert.equal(calls, callsBeforeReset + 1)
      assert.equal(context.getMemorySnapshot().summary, '新对话摘要')
      assert.deepEqual(context.exportState().pendingSummary, [])
    }
  })
}
