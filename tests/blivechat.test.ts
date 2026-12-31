import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import WebSocket from 'ws'
import { BliveChatInput, loadBliveChatBridgeConfig, parseBliveChatBridgeConfig } from '../server/BliveChatInput'
import { BliveChatHostManager, resolveBliveChatExecutable } from '../server/BliveChatHostManager'
import { BliveChatHandoff, armBliveChatHandoff } from '../server/BliveChatHandoff'
import { BliveChatEvidence } from '../server/input/BliveChatEvidence'
import { checkBliveChatHandoff } from '../server/config-source.mjs'
import { MemoryWriter } from '../server/MemoryWriter'
import { ContextManager } from '../server/ContextManager'
import { resolveRuntimeDirectory } from '../server/config'
import { DanmakuInputManager } from '../server/DanmakuInputManager'
import { Recorder, ReplayInput } from '../server/DanmakuClient'
import { digest, normalizeWorld } from '../server/input/bilibili'
import { Metrics } from '../server/Metrics'
import { priority } from '../server/Window'
import { fixtureDir } from './fixtures/workspace'
import { setupTurn } from './fixtures/turn'
import { baseSettings, makeDummyConfig, makeEvent, waitForWorker } from './fixtures'

test('BliveChat validates its own config and keeps open IDs through authenticated reconnect and replay', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'vtuber-blivechat-'))
  const path = join(directory, 'bridge.jsonl')
  const config = makeDummyConfig({ room: '123456' })
  const token = 'a'.repeat(64)
  const bridgePath = join(directory, 'bridge.json')
  await writeFile(bridgePath, '\uFEFF' + JSON.stringify({ room: config.room, port: 19451, token }))
  const bridge = await loadBliveChatBridgeConfig(bridgePath, config.room, config.port)
  assert.deepEqual(bridge, { room: config.room, port: 19451, token })
  assert.throws(() => parseBliveChatBridgeConfig({ ...bridge, strictHandoff: 'true' }, config.room, config.port), /strictHandoff/)
  assert.equal(parseBliveChatBridgeConfig({ ...bridge, strictHandoff: true }, config.room, config.port).strictHandoff, true)
  assert.throws(() => parseBliveChatBridgeConfig({ ...bridge, localEvidence: true }, config.room, config.port), /localEvidence/)
  assert.equal(parseBliveChatBridgeConfig({ ...bridge, strictHandoff: true, localEvidence: true },
    config.room, config.port).localEvidence, true)
  assert.throws(() => parseBliveChatBridgeConfig({ ...bridge, room: '123457' }, config.room, config.port), /room/)
  assert.throws(() => parseBliveChatBridgeConfig({ ...bridge, port: config.port }, config.room, config.port), /separate/)
  assert.throws(() => parseBliveChatBridgeConfig({ ...bridge, port: 12450 }, config.room, config.port), /separate/)
  assert.throws(() => parseBliveChatBridgeConfig({ ...bridge, port: 19555 }, config.room, config.port, 19555), /separate/)
  const stop = new AbortController()
  const metrics = new Metrics()
  const recorder = new Recorder(path, metrics)
  const status = new EventEmitter()
  const input = new BliveChatInput(config, metrics, (_source, event) => status.emit(String(event.type), event),
    { ...bridge, port: 0 }, recorder)
  const inbox = input.events(stop.signal)
  const ready = once(status, 'listening', { signal: AbortSignal.timeout(2500) })
  let reading = inbox.next()
  let socket: WebSocket | null = null
  let recorded = false
  t.after(async () => {
    socket?.terminate()
    stop.abort()
    await inbox.return(undefined)
    if (!recorded) await recorder.close()
    await rm(directory, { recursive: true, force: true })
  })

  const [listener] = await ready
  const url = `ws://127.0.0.1:${listener.port}/events`
  const unauthorized = new WebSocket(url)
  const [denial] = await once(unauthorized, 'error')
  assert.match(String(denial), /403/)

  const connect = async () => {
    const conn = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
    socket = conn
    await once(conn, 'open')
    conn.send(JSON.stringify({ type: 'room_ready', room: config.room }))
    return conn
  }
  const common = { open_id: 'opaque-open-id', nickname: '观众' }
  const send = (conn: WebSocket, raw: object) => conn.send(JSON.stringify({ type: 'event', room: config.room, raw }))
  const before = await connect()
  send(before, { ...common, id: 'm1', kind: 'gift', giftName: '花', count: 2, totalCoin: 200, totalFreeCoin: 0 })
  const first = (await reading).value!
  assert.equal(first.uid, 'blivechat-open:opaque-open-id')
  assert.equal(priority(first), 3)
  send(before, { ...common, id: 'free', kind: 'gift', giftName: '花', count: 1, totalCoin: 0, totalFreeCoin: 100 })
  const free = (await inbox.next()).value!
  assert.equal(priority(free), 0)

  const closed = once(status, 'disconnected', { signal: AbortSignal.timeout(2500) })
  before.close()
  await closed
  reading = inbox.next()
  const after = await connect()
  send(after, { ...common, id: 'm-filtered', kind: 'chat', text: '...' })
  send(after, { ...common, id: 'm2', kind: 'guard', level: 3 })
  const second = (await reading).value!
  assert.equal(second.uid, first.uid)
  assert.equal(priority(second), 4)
  stop.abort()
  await inbox.return(undefined)
  await recorder.close()
  recorded = true
  const { readFile } = await import('node:fs/promises')
  const recordedLines = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(recordedLines.length, 4)
  assert.ok(recordedLines.every(row => row.room === config.room))
  assert.equal(recordedLines[2].raw.id, 'm-filtered')
  const replay = []
  for await (const event of new ReplayInput(path, 100, { ...config, room: '222' }).events(new AbortController().signal)) replay.push(event)
  assert.deepEqual(replay, [first, free, second])
})

test('replay isolates live state and keeps the recorded room on SC deletes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-replay-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  assert.equal(await resolveRuntimeDirectory(undefined), 'runtime')
  assert.equal(await resolveRuntimeDirectory(undefined, '222'), resolve('runtime/replay/222'))
  assert.equal(await resolveRuntimeDirectory(dir, '222'), dir)
  await assert.rejects(resolveRuntimeDirectory(resolve('runtime/replay/..'), '222'), /separate/)
  const path = join(dir, 'delete.jsonl')
  const recorder = new Recorder(path, new Metrics())
  recorder.record({ kind: 'sc_del', ids: ['9981'] }, Date.now(), 'blivechat-open', '111')
  await recorder.close()
  const context = new ContextManager(async () => '')
  context.importState({ schemaVersion: 1, summary: 'keep', summarizedEventIds: ['blivechat-open:222:9981'] })
  const input = new ReplayInput(path, 100, makeDummyConfig({ room: '222' }), ids => context.revoke(new Set(ids)))
  assert.equal((await input.events(new AbortController().signal).next()).done, true)
  assert.equal(context.exportState().summary, 'keep')
  assert.deepEqual(context.exportState().revokedEventIds, ['blivechat-open:111:9981'])

  await writeFile(path, JSON.stringify({ schemaVersion: 1, offsetMs: 3600000, ts: 1, source: 'blivechat-open',
    raw: { kind: 'sc_del', ids: ['9981'] } }))
  const slow = new ReplayInput(path, 0.001, makeDummyConfig(), () => assert.fail('early delete'))
  await assert.rejects(slow.events(AbortSignal.timeout(100)).next(), { name: 'AbortError' })

  await writeFile(path, JSON.stringify({ schemaVersion: 1, offsetMs: 0, ts: 1, source: 'external:one',
    raw: { cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: [1] } } }))
  const forged = new ReplayInput(path, 1, makeDummyConfig(), () => assert.fail('wrong source'))
  await assert.rejects(forged.events(new AbortController().signal).next(), /invalid recording/u)
})

test('BliveChat viewer identity survives loading persisted profiles', () => {
  const opts = { enabled: true, ttlDays: 30 }
  const context = new ContextManager(async () => '', undefined, opts)
  const uid = 'blivechat-open:opaque-open-id'
  context.importState({ schemaVersion: 1, summary: '', profiles: { [uid]: { traits: ['爱喝茶'], lastSeen: Date.now(), hitCount: 1 } } })
  assert.ok(context.exportState().profiles[uid])
  const prompt = context.assemble({ source: 'blivechat-open', uid, id: 'm', nickname: '观众', text: '你好', ts: 0, intensity: 0, tags: ['chat'] }, [], baseSettings)
  assert.match(prompt.at(-1)!.content, /爱喝茶/)
})

test('CLI validates --danmaku-source and --blivechat-config combinations before starting workers', async () => {
  const loader = pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href
  const entry = resolve('server/main.ts')
  const cases: Array<[string[], RegExp]> = [
    [['--danmaku-source', 'invalid'], /--danmaku-source must be web or blivechat/],
    [['--danmaku-source', 'blivechat'], /blivechat requires --blivechat-config/],
    [['--danmaku-source', 'web', '--blivechat-config', 'bridge.json'], /--blivechat-config requires --danmaku-source blivechat/],
    [['--blivechat-config', 'bridge.json'], /--blivechat-config requires --danmaku-source blivechat/],
    [['--input', 'replay.jsonl', '--danmaku-source', 'blivechat', '--blivechat-config', 'bridge.json'], /--input uses only replay/],
  ]
  for (const [extraArgs, expected] of cases) {
    const child = spawn(process.execPath, ['--import', loader, entry, ...extraArgs], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
    const [code] = await once(child, 'exit')
    assert.equal(code, 1)
    assert.match(stderr, expected)
  }
})

test('BliveChatInput handles failed rejection writes and listener errors after binding', async t => {
  const metrics = new Metrics()
  const input = new BliveChatInput(makeDummyConfig(), metrics, () => {}, { room: '42', token: 'a'.repeat(64), port: 0 }, null)
  await input.listen()
  t.after(() => input.close())
  const server = input['server']!
  let destroyed = false
  const wire = Object.assign(new EventEmitter(), {
    end(this: EventEmitter, line: string) {
      assert.match(line, /403/)
      this.emit('error', new Error('peer reset'))
    },
    destroy() { destroyed = true },
  })
  server.emit('upgrade', { headers: {}, url: '/events' }, wire, Buffer.alloc(0))
  assert.equal(destroyed, true)
  server.emit('error', new Error('listener failed'))
  assert.equal(server.listening, true)
})

async function localRecord(dir: string, files: string[]) {
  const session = armBliveChatHandoff(files)
  const evidence = await BliveChatEvidence.open(dir, session, '123')
  const key = (id: string) => digest(JSON.stringify([session, id]))
  async function rows(complete = 1) {
    await evidence.seal(performance.now() + 3000)
    const path = join(dir, 'blivechat-evidence.' + session + '.local.d', 'record.local.json')
    const raw = await readFile(path, 'utf8')
    assert.ok(Buffer.byteLength(raw) <= 1 << 20)
    const record = JSON.parse(raw)
    assert.equal(record.session, session)
    assert.equal(record.complete, complete)
    assert.equal(record.rows.length, record.n)
    return record.rows as Record<string, unknown>[]
  }
  return { evidence, key, rows }
}

test('protected BliveChat retains the first write result after an unconfirmed stop', async t => {
  const dir = await fixtureDir(t)
  const files = checkBliveChatHandoff(dir, null)
  const { evidence, key, rows } = await localRecord(dir, files)
  const shutdown = new AbortController(), metrics = new Metrics()
  let writes = 0
  const memory = new MemoryWriter(async () => {
    if (++writes === 1) throw Error('injected first write failure')
  }, metrics)
  memory.beginShutdown()
  const context = new ContextManager(null, memory.schedule)
  const handoff = new BliveChatHandoff({ context, revokeEvents: ids => context.revoke(ids) },
    memory, metrics, files, shutdown.signal, () => shutdown.abort(), evidence)
  const id = 'blivechat-open:123:one'
  handoff.revoke([id])
  assert.ok(handoff.hasPendingChecks)
  handoff.fail('stop')
  evidence.markIncomplete()
  assert.ok(await memory.drain())
  assert.equal(writes, 2)
  assert.equal(context.revocationStatus(id), 'saved')
  assert.deepEqual((await rows(0)).map(r => [r.type, r.key, r.state]), [
    ['register', key(id), 'new'], ['confirm', key(id), 'failed'],
  ])
})

test('protected BliveChat preserves the prefix after evidence overflow', async t => {
  const dir = await fixtureDir(t)
  const { evidence, rows } = await localRecord(dir, checkBliveChatHandoff(dir, null))
  for (let i = 1; i <= 10_000; i++) evidence.register(i, 'blivechat-open:123:one', 'pending')
  const prefix = await rows(0)
  assert.ok(prefix.length > 0 && prefix.length < 10_000)
  assert.ok(prefix.every((r, i) => r.batch === i + 1))
})

test('protected BliveChat stops before a mixed batch can release a due SC window', async t => {
  const dir = await fixtureDir(t)
  const files = checkBliveChatHandoff(dir, join(dir, 'bridge.json'))
  const { evidence, key, rows } = await localRecord(dir, files)
  assert.throws(() => checkBliveChatHandoff(dir, null), /handoff pending/)
  assert.throws(() => checkBliveChatHandoff(join(dir, 'other'), join(dir, 'bridge.json')), /handoff pending/)
  assert.throws(() => armBliveChatHandoff(files), /EEXIST/)

  const a = 'blivechat-open:123:A', b = 'blivechat-open:123:B'
  const shutdown = new AbortController()
  const memory = new MemoryWriter(async () => {}, new Metrics())
  const { context, window, coordinator, events, metrics } = await setupTurn(t, () => assert.fail('unexpected request'), {
    beforeEvent: event => event.id === a ? new Promise<never>(() => {}) : Promise.resolve(event),
    shutdownSignal: shutdown.signal, onDirty: memory.schedule,
  })
  memory.beginShutdown() // Hold the pending snapshot until the delete forces its first write.
  context.revoke(Array.from({ length: context.getCounts().revokedLimit - 1 }, (_, i) => 'p' + i))
  let stops = 0
  const handoff = new BliveChatHandoff(coordinator, memory, metrics, files, shutdown.signal, () => {
    stops++
    shutdown.abort()
    coordinator.close()
  }, evidence)
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  for (const id of [a, b]) window.accept(makeEvent({ id, text: id, source: 'blivechat-open', tags: ['sc'] }))
  await Promise.resolve()
  now += 450
  assert.equal(window.hasCandidates, true)
  handoff.revoke([a, a, b])
  handoff.revoke([b])
  assert.equal(stops, 1)
  assert.equal(events.some(e => e.type === 'STATE_THINKING'), false)
  assert.equal(context.revocationStatus(b), undefined)
  assert.equal(coordinator.operatorStatus.recentPaid.find(r => r.text === b)?.outcome, 'cancelled')
  assert.ok(await memory.drain())
  assert.equal(context.revocationStatus(a), 'saved')
  const [, failure] = (await readFile(files[0], 'utf8')).trim().split('\n')
  assert.deepEqual(JSON.parse(failure), { reason: 'capacity', ids: [b] })
  assert.deepEqual((await rows()).map(r => [r.type, r.key, r.state]), [
    ['register', key(a), 'new'], ['register', key(b), 'rejected'], ['register', key(b), 'rejected'],
    ['confirm', key(a), 'saved'],
  ])
})

test('protected BliveChat can evict saved neighbours but checks each target of a shared write', async t => {
  const dir = await fixtureDir(t)
  const files = checkBliveChatHandoff(dir, join(dir, 'bridge.json'))
  armBliveChatHandoff(files)
  const context = new ContextManager(null)
  const saved = Array.from({ length: context.getCounts().revokedLimit }, (_, i) => 'saved' + i)
  context.importState({ schemaVersion: 1, revokedEventIds: saved })
  const shutdown = new AbortController()
  const write = Promise.resolve(true) // No snapshot callback for the new targets.
  const handoff = new BliveChatHandoff({ context, revokeEvents: ids => context.revoke(ids) },
    { prepareFlush: () => () => write }, new Metrics(), files, shutdown.signal, () => shutdown.abort())
  handoff.revoke(['a', saved[0]])
  handoff.revoke(['a', 'b'])
  assert.equal(shutdown.signal.aborted, false)
  assert.equal(context.revocationStatus(saved[0]), 'saved')
  assert.equal(context.revocationStatus(saved[1]), undefined)
  await write
  assert.equal(shutdown.signal.aborted, true)
  const [, failure, extra] = (await readFile(files[0], 'utf8')).trim().split('\n')
  assert.deepEqual(JSON.parse(failure), { reason: 'save', ids: ['a', 'b'] })
  assert.equal(extra, undefined)
})

for (const mode of ['duplicate', 'reentrant flush'] as const) {
  test(`protected BliveChat checks the first write across ${mode} and a newer edit`, async t => {
    const dir = await fixtureDir(t)
    const files = checkBliveChatHandoff(dir, null)
    const { evidence, rows } = await localRecord(dir, files)
    const shutdown = new AbortController(), metrics = new Metrics()
    const firstFails = mode === 'reentrant flush'
    let attempts = 0
    const memory = new MemoryWriter(async () => {
      if (++attempts === (firstFails ? 1 : 2)) throw Error('injected save failure')
    }, metrics)
    t.after(() => memory.beginShutdown())
    const context = new ContextManager(null, memory.schedule, undefined, shutdown.signal, () => {
      if (firstFails && !attempts) {
        void memory.flush()
        context.applyMemoryOp({ op: 'clear_summary' })
      }
    })
    const handoff = new BliveChatHandoff({ context, revokeEvents: ids => context.revoke(ids) },
      memory, metrics, files, shutdown.signal, () => shutdown.abort(), evidence)
    handoff.revoke(['a'])
    if (!firstFails) {
      context.applyMemoryOp({ op: 'clear_summary' })
      handoff.revoke(['a'])
    }
    assert.equal(await memory.force(), firstFails)
    assert.equal(attempts, 2)
    assert.equal(context.revocationStatus('a'), 'saved')
    assert.equal(shutdown.signal.aborted, firstFails)
    const notes = (await readFile(files[0], 'utf8')).trim().split('\n').slice(1)
    assert.deepEqual(notes.map(row => JSON.parse(row)), firstFails ? [{ reason: 'save', ids: ['a'] }] : [])
    const records = await rows()
    assert.deepEqual(records.filter(r => r.type === 'confirm').map(r => r.state), [firstFails ? 'failed' : 'saved'])
  })
}

test('protected BliveChat checks identity before dispatching a mixed delete in the same batch', async t => {
  const room = '123', token = 'b'.repeat(64), prefix = 'blivechat-open:123:'
  const files = checkBliveChatHandoff(await fixtureDir(t), null)
  armBliveChatHandoff(files)
  const shutdown = new AbortController(), metrics = new Metrics(), calls: string[][] = []
  const memory = new MemoryWriter(async () => {}, metrics)
  t.after(() => memory.beginShutdown())
  const context = new ContextManager(null, memory.schedule)
  const handoff = new BliveChatHandoff({ context, revokeEvents: ids => {
    assert.ok(shutdown.signal.aborted)
    calls.push([...ids])
    return context.revoke(ids)
  } }, memory, metrics, files, shutdown.signal, () => shutdown.abort())
  const input = new BliveChatInput(makeDummyConfig({ room }), metrics, () => {},
    { room, port: 0, token, strictHandoff: true }, null, undefined, handoff)
  const port = await input.listen()
  const stop = new AbortController(), inbox = input.events(stop.signal)
  const first = inbox.next()
  const socket = new WebSocket(`ws://127.0.0.1:${port}/events`, { headers: { Authorization: 'Bearer ' + token } })
  t.after(async () => { socket.terminate(); stop.abort(); await inbox.return(undefined) })
  await once(socket, 'open')
  const [peer] = input['ws']!.clients
  const send = (raw: object, type = 'event') =>
    peer.emit('message', Buffer.from(JSON.stringify({ type, room, raw })), false)
  send({}, 'room_ready')
  const viewer = { open_id: 'u', nickname: 'n' }
  send({ ...viewer, kind: 'gift', id: 'g', giftName: 'flower', count: 1, totalCoin: 100 })
  send({ ...viewer, kind: 'sc', id: 's', text: 'hello' })
  send({ kind: 'sc_del', ids: ['g', 's', 's', 'late'] })
  assert.deepEqual(calls, [[prefix + 's', prefix + 'late']])
  assert.equal((await first).value?.id, prefix + 'g')
  assert.ok(await memory.drain())
  assert.equal(context.revocationStatus(prefix + 'g'), undefined)
  assert.equal(context.revocationStatus(prefix + 's'), 'saved')
  assert.equal(context.revocationStatus(prefix + 'late'), 'saved')
})

test('protected BliveChat retains member identity across handoff without trusting the paid flag alone', async t => {
  const files = checkBliveChatHandoff(await fixtureDir(t), null)
  armBliveChatHandoff(files)
  const context = new ContextManager(null), shutdown = new AbortController()
  const handoff = new BliveChatHandoff({ context, revokeEvents: ids => context.revoke(ids) },
    { prepareFlush: () => async () => true }, new Metrics(), files, shutdown.signal, () => shutdown.abort())
  const gift = { kind: 'gift', id: 'g', open_id: 'u', nickname: 'n', giftName: 'flower', count: 2, totalCoin: 100 }
  const book = handoff.openRoom('123')
  const admit = (target: typeof book, raw: typeof gift) =>
    target.admit(normalizeWorld(raw, 1, 'blivechat-open', '123', makeDummyConfig())!, raw)
  assert.equal(admit(book, gift), 'accept')
  await book.close()
  const restored = handoff.openRoom('123')
  assert.equal(admit(restored, { ...gift, nickname: 'changed' }), 'duplicate')
  assert.equal(shutdown.signal.aborted, false)
  assert.equal(admit(restored, { ...gift, totalCoin: 200 }), 'conflict')
  assert.ok(shutdown.signal.aborted)
  assert.deepEqual(restored.deletions(['blivechat-open:123:g']), [])
})

test('protected BliveChat never grants SC deletion by the order of legacy references', async t => {
  const prefix = 'blivechat-open:123:'
  const [mixed, summary, trait, valid] = ['mixed', 'summary', 'trait', 'valid'].map(k => prefix + k)
  const pair = (eventId: string, kind?: string) =>
    ({ id: eventId + (kind ?? 'old'), eventId, kind, ask: 'question', said: 'answer', ending: 'done' })
  const sc = pair(mixed, 'sc'), unknown = pair(mixed)
  for (const history of [[sc, unknown], [unknown, sc], [sc], [unknown]]) {
    const files = checkBliveChatHandoff(await fixtureDir(t), null)
    armBliveChatHandoff(files)
    const shutdown = new AbortController()
    const context = new ContextManager(null, undefined, { enabled: true, ttlDays: 30, persistHistory: true })
    const handoff = new BliveChatHandoff({ context, revokeEvents: ids => context.revoke(ids) },
      { prepareFlush: () => async () => true }, new Metrics(), files, shutdown.signal, () => shutdown.abort())
    context.importState({
      schemaVersion: 1, history: [...history, ...[summary, trait, valid].map(id => pair(id, 'sc'))],
      pendingSummary: [sc, unknown].filter(p => !history.includes(p)),
      summary: 'old', summarizedEventIds: [summary],
      profiles: { '123': { traits: ['tea'], traitEventIds: [trait], hitCount: 2, lastSeen: Date.now() } },
    })
    await handoff.openRoom('123').close()
    // After compaction only the summary references remain, including one undisputed SC.
    context.importState({ schemaVersion: 1, history: [], pendingSummary: [], profiles: {},
      summary: 'later', summarizedEventIds: [mixed, summary, trait, valid] })
    const book = handoff.openRoom('123')
    assert.equal(handoff.hasFailed, false)
    assert.deepEqual(book.deletions([mixed, summary, trait, valid]), [valid])
    assert.ok(shutdown.signal.aborted)
  }
})

test('saved BliveChat never falls back to Web when the bridge requests protection or has an invalid flag', async t => {
  const config = makeDummyConfig({ room: '123' })
  const path = join(await fixtureDir(t), 'bridge.json')
  const bridge = { room: config.room, port: 19451, token: 'a'.repeat(64), strictHandoff: true }
  let webStarts = 0
  const input = new DanmakuInputManager({
    config, metrics: new Metrics(), recorder: null, blivechatConfigPath: path,
    observe: () => {}, onEvent: () => {},
    createWeb: () => ({ async *events() { webStarts++ } }),
  })
  t.after(() => input.close())

  for (const [patch, error] of [
    [{ port: config.port }, /separate TCP port/],
    [{ token: 'invalid' }, /token/],
    [{ room: '456' }, /room/],
    [{ strictHandoff: 'false' }, /strictHandoff/],
    [{ strictHandoff: null }, /strictHandoff/],
    [{ strictHandoff: false, localEvidence: true }, /localEvidence/],
    [{ strictHandoff: false, localEvidence: 'true', room: '456' }, /room/],
    [{}, /explicit managed startup/],
  ] as const) {
    await writeFile(path, JSON.stringify({ ...bridge, ...patch }))
    await assert.rejects(input.start('blivechat', true), error)
  }
  assert.equal(webStarts, 0)

  await writeFile(path, JSON.stringify({ ...bridge, room: '456', strictHandoff: false }))
  assert.equal(await input.start('blivechat', true), 'web')
  assert.equal(webStarts, 1)
})

test('protected BliveChat rejects conflicting retained sources before listening or falling back to Web', async t => {
  const room = '123', dir = await fixtureDir(t), files = checkBliveChatHandoff(dir, null)
  armBliveChatHandoff(files)
  const shutdown = new AbortController(), metrics = new Metrics()
  const context = new ContextManager(null, undefined, { enabled: false, ttlDays: 30, persistHistory: true })
  const pair = { eventId: 'blivechat-open:123:same', ask: 'question', said: 'answer', ending: 'done' }
  context.importState({ schemaVersion: 1, history: [{ ...pair, id: 'a', kind: 'gift' }],
    pendingSummary: [{ ...pair, id: 'b', kind: 'sc' }] }, { autoDrain: false })
  const handoff = new BliveChatHandoff({ context, revokeEvents: ids => context.revoke(ids) },
    { prepareFlush: () => async () => true }, metrics, files, shutdown.signal, () => shutdown.abort())
  let listening = false
  const input = new DanmakuInputManager({
    config: makeDummyConfig({ room }), metrics, recorder: null, handoff,
    startupBridge: { room, port: 0, token: 'a'.repeat(64), strictHandoff: true },
    blivechatConfigPath: join(dir, 'bridge.json'), onEvent: () => assert.fail('unexpected input'),
    observe: (_, event) => { if (event.type === 'listening') listening = true },
  })
  t.after(() => input.close())
  await assert.rejects(input.start('blivechat', true), /identity conflict/)
  assert.ok(shutdown.signal.aborted)
  assert.equal(listening, false)
  assert.equal(context.exportState().pendingSummary?.length, 1)
  assert.throws(() => checkBliveChatHandoff(dir, null), /handoff pending/)
})

for (const cause of ['overflow', 'overflow-reinit', 'reinitialize', 'implicit-reinit', 'invalid-delete', 'invalid-paid', 'delivery']) {
  test('protected BliveChat stops dispatch on ' + cause + ' before the next event', async t => {
    const room = '123', token = 'b'.repeat(64), config = makeDummyConfig({ room })
    const dir = await fixtureDir(t)
    const files = checkBliveChatHandoff(dir, null)
    const { evidence, key, rows } = await localRecord(dir, files)
    const shutdown = new AbortController(), metrics = new Metrics()
    const memory = new MemoryWriter(async () => {}, metrics)
    const context = new ContextManager(null, memory.schedule)
    const handoff = new BliveChatHandoff({ context, revokeEvents: ids => context.revoke(ids) },
      memory, metrics, files, shutdown.signal, () => shutdown.abort(), evidence)
    const bridge = { room, token, port: 0, strictHandoff: true, localEvidence: true }
    const input = new BliveChatInput(config, metrics, () => {}, bridge, null, undefined, handoff)
    const port = await input.listen()
    const delivered: string[] = []
    const manager = new DanmakuInputManager({
      config, metrics, handoff, observe() {}, recorder: null, createBliveChat: () => input,
      startupBridge: bridge, blivechatConfigPath: 'fixture.json',
      onEvent(event) {
        delivered.push(event.id)
        if (cause === 'delivery') throw new Error('delivery failed')
      },
    })
    t.after(async () => { await manager.close(); memory.beginShutdown() })
    await manager.start('blivechat', false)
    const socket = new WebSocket(`ws://127.0.0.1:${port}/events`, { headers: { Authorization: 'Bearer ' + token } })
    t.after(() => socket.terminate())
    await once(socket, 'open')
    const [peer] = input['ws']!.clients
    const send = (raw: object, type = 'event', implicit = false) =>
      peer.emit('message', Buffer.from(JSON.stringify({ type, room, raw, implicit })), false)
    const viewer = { open_id: 'u', nickname: 'n', text: 'hello' }
    // Also cover a bridge that labels readiness inferred from its first business frame.
    send({}, 'room_ready', cause === 'implicit-reinit' || cause === 'overflow-reinit')
    assert.equal(shutdown.signal.aborted, false)
    if (cause === 'overflow' || cause === 'overflow-reinit') {
      const closed = once(socket, 'close', { signal: AbortSignal.timeout(2500) })
      for (let i = 0; i < 64; i++) send({ ...viewer, kind: 'chat', id: String(i) })
      send({ ...viewer, kind: 'gift', id: 'g', giftName: 'flower', count: 1, totalCoin: 100 })
      assert.ok(shutdown.signal.aborted)
      send({ ...viewer, kind: 'sc', id: 's' })
      send({ kind: 'sc_del', ids: ['s'] })
      send({}, cause === 'overflow' ? 'room_closed' : 'room_ready')
      send({ kind: 'sc_del', ids: ['stale'] })
      assert.equal((await closed)[0], 1013)
      assert.ok(await memory.drain())
      assert.equal(context.revocationStatus('blivechat-open:123:s'), 'saved')
      assert.equal(context.revocationStatus('blivechat-open:123:stale'), undefined)
      const id = (raw: string) => key('blivechat-open:123:' + raw)
      assert.deepEqual((await rows()).map(r => [r.type, r.key, r.path ?? r.state]), [
        ['seen', id('g'), 'overflow'], ['seen', id('s'), 'tail'],
        ['register', id('s'), 'new'], ['confirm', id('s'), 'saved'],
      ])
      const notes = (await readFile(files[0], 'utf8')).trim().split('\n').slice(1)
      assert.deepEqual(notes.map(line => JSON.parse(line)), ['g', 's'].map(id =>
        ({ reason: 'input_gap', ids: ['blivechat-open:123:' + id] })))
    } else if (cause === 'invalid-paid') {
      const revoke = t.mock.method(handoff, 'revoke')
      send({ ...viewer, kind: 'sc', id: 'a' })
      send({ ...viewer, kind: 'gift', id: 'a', giftName: 'flower', count: 1, totalCoin: 100, nickname: null })
      assert.ok(shutdown.signal.aborted)
      // First sightings in the same batch must also be quarantined before the delete.
      send({ ...viewer, kind: 'sc', id: 'b', open_id: null })
      send({ ...viewer, kind: 'guard', id: 'c', level: 0 })
      send({ kind: 'sc_del', ids: ['a', 'ok', 'b', 'c', 'ok', 'other'] })
      send({ ...viewer, kind: 'chat', id: 'next' })
      assert.deepEqual(revoke.mock.calls.map(call => call.arguments[0]),
        [['blivechat-open:123:ok', 'blivechat-open:123:other']])
      assert.ok(await memory.drain())
      assert.equal(context.getCounts().revokedCount, 2)
      assert.equal(context.revocationStatus('blivechat-open:123:ok'), 'saved')
      assert.equal(context.revocationStatus('blivechat-open:123:other'), 'saved')
      assert.deepEqual((await rows()).filter(r => r.type === 'confirm').map(r => r.key),
        ['ok', 'other'].map(id => key('blivechat-open:123:' + id)))
    } else if (cause === 'invalid-delete') {
      send({ kind: 'sc_del', ids: ['a', '', null, 'b'] })
      assert.ok(shutdown.signal.aborted)
      send({ ...viewer, kind: 'chat', id: 'next' })
      assert.ok(await memory.drain())
      assert.equal(context.revocationStatus('blivechat-open:123:a'), 'saved')
      assert.equal(context.revocationStatus('blivechat-open:123:b'), 'saved')
      assert.equal(context.getCounts().revokedCount, 2)
    } else {
      send({ ...viewer, kind: 'chat', id: 'first' })
      if (cause === 'reinitialize' || cause === 'implicit-reinit') {
        send({}, 'room_ready')
        assert.ok(shutdown.signal.aborted)
      }
      send({ ...viewer, kind: 'chat', id: 'next' })
      await delay(0)
    }
    assert.ok(shutdown.signal.aborted)
    assert.deepEqual(delivered, cause === 'delivery' ? ['blivechat-open:123:first'] : [])
  })
}

test('BliveChat backpressure drains only same-room SC deletes from the received batch', async t => {
  const room = '123', token = 'a'.repeat(64)
  const metrics = new Metrics(), revoked: string[] = []
  const input = new BliveChatInput(makeDummyConfig({ room }), metrics, () => {},
    { room, port: 0, token }, null, ids => revoked.push(...ids))
  const port = await input.listen()
  const stop = new AbortController()
  const inbox = input.events(stop.signal)
  const first = inbox.next()
  const socket = new WebSocket(`ws://127.0.0.1:${port}/events`, { headers: { Authorization: 'Bearer ' + token } })
  t.after(async () => { socket.terminate(); stop.abort(); await inbox.return(undefined) })
  await once(socket, 'open')
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(2500) })
  // Deliver one decoded batch synchronously, independent of TCP packet boundaries.
  const [peer] = input['ws']!.clients
  const send = (raw: object, target = room, type = 'event') =>
    peer.emit('message', Buffer.from(JSON.stringify({ type, room: target, raw })), false)
  send({}, room, 'room_ready')
  const common = { open_id: 'u', nickname: 'n', text: 'hello' }
  send({ ...common, kind: 'sc', id: 'paid' })
  send({ ...common, kind: 'gift', id: 'paid', giftName: 'flower', count: 1, nickname: null })
  assert.equal(metrics.counters.get('input.filtered'), 1)
  for (let i = 1; i <= 64; i++) send({ ...common, kind: 'chat', id: String(i) })
  send({ kind: 'sc_del', ids: ['wrong'] }, '456')
  send({ kind: 'sc_del', ids: ['paid'] })
  send({ ...common, kind: 'chat', id: 'late' })
  send({}, room, 'room_closed')
  send({}, room, 'room_ready')
  send({ kind: 'sc_del', ids: ['stale'] })
  assert.equal((await first).value?.id, 'blivechat-open:123:paid')
  assert.equal((await closed)[0], 1013)
  assert.deepEqual(revoked, ['blivechat-open:123:paid'])
  assert.equal(metrics.counters.get('input.blivechat_backpressure'), 1)
})

test('BliveChatInput ignores frames after invalid JSON close and recovers on reconnect', async t => {
  const config = makeDummyConfig({ room: '123456' })
  const token = 'b'.repeat(64)
  const stop = new AbortController()
  const metrics = new Metrics()
  const status = new EventEmitter()
  const input = new BliveChatInput(
    config,
    metrics,
    (_source, event) => status.emit(String(event.type), event),
    { room: config.room, port: 0, token },
    null
  )
  const inbox = input.events(stop.signal)
  const ready = once(status, 'listening', { signal: AbortSignal.timeout(2500) })
  const nextEvent = inbox.next()
  let socket: WebSocket | null = null
  t.after(async () => {
    socket?.terminate()
    stop.abort()
    await inbox.return(undefined)
  })

  const [listener] = await ready
  const url = `ws://127.0.0.1:${listener.port}/events`
  const first = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
  socket = first
  await once(first, 'open')
  first.send(JSON.stringify({ type: 'room_ready', room: config.room }))
  await once(status, 'room_ready', { signal: AbortSignal.timeout(2500) })
  assert.equal(metrics.faults.has('bili_down'), false)

  const closed = once(first, 'close', { signal: AbortSignal.timeout(2500) })
  const disconnected = once(status, 'disconnected', { signal: AbortSignal.timeout(2500) })
  first.send('{not-json')
  first.send(JSON.stringify({
    type: 'event',
    room: config.room,
    raw: { id: 'ignored-after-invalid', open_id: 'u1', nickname: '观众', kind: 'chat', text: '不应投递' },
  }))
  const [closeCode] = await closed
  await disconnected
  assert.equal(closeCode, 1007)
  assert.equal(metrics.faults.has('bili_down'), true)

  const second = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
  socket = second
  await once(second, 'open')
  second.send(JSON.stringify({ type: 'room_ready', room: config.room }))
  second.send(JSON.stringify({
    type: 'event',
    room: config.room,
    raw: { id: 'after-reconnect', open_id: 'u1', nickname: '观众', kind: 'chat', text: '重连成功' },
  }))
  const delivered = await nextEvent
  assert.equal(delivered.value?.id, 'blivechat-open:123456:after-reconnect')
})

test('normalizeWorld falls back to default gift label and Metrics.health includes danmakuSource when set', () => {
  const config = makeDummyConfig({ room: '123456' })
  const event = normalizeWorld(
    { id: 'g1', open_id: 'u1', nickname: '观众', kind: 'gift', giftName: '   ', count: 2 },
    1000,
    'blivechat-open',
    config.room,
    config
  )
  assert.equal(event?.text, '送出 礼物 ×2')
  assert.equal(priority(event!), 0) // Legacy recordings have no evidence of payment.

  const metrics = new Metrics()
  assert.equal('danmakuSource' in metrics.health(), false)
  metrics.danmakuSource = 'blivechat'
  assert.equal(metrics.health().danmakuSource, 'blivechat')
})

test('BliveChatInput shares a pending bind and closes it before shutdown settles', async () => {
  const input = new BliveChatInput(makeDummyConfig(), new Metrics(), () => {},
    { room: '123456', port: 0, token: 'c'.repeat(64) }, null)
  const pending = input.listen()
  assert.equal(input.listen(), pending)
  const server = input['server']!
  await Promise.all([assert.rejects(pending, /stopped/), input.close()])
  assert.equal(server.listening, false)
  await assert.rejects(input.listen(), /stopped/)
})

test('BliveChatInput.listen fails fast on EADDRINUSE', async t => {
  const blocker = createServer()
  blocker.listen(0, '127.0.0.1')
  await once(blocker, 'listening')
  t.after(() => new Promise<void>(resolveClose => blocker.close(() => resolveClose())))
  const occupiedPort = (blocker.address() as AddressInfo).port
  const input = new BliveChatInput(
    makeDummyConfig({ room: '123456' }),
    new Metrics(),
    () => {},
    { room: '123456', port: occupiedPort, token: 'c'.repeat(64) },
    null
  )
  t.after(() => input.close())
  await assert.rejects(() => input.listen(), (error: NodeJS.ErrnoException) => error.code === 'EADDRINUSE')
})

test('shutdown during bridge startup releases the reservation without launching fallback', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-start-close-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'bridge.json')
  const config = makeDummyConfig({ room: '123456' })
  await writeFile(path, JSON.stringify({ room: config.room, token: 'a'.repeat(64), port: 19451 }))
  const events = new EventEmitter()
  const binding = once(events, 'binding')
  let closed = 0, launched = 0
  const manager = new DanmakuInputManager({
    config, metrics: new Metrics(), observe() {}, recorder: null, onEvent() {}, blivechatConfigPath: path,
    createWeb: () => assert.fail('no fallback while closing'),
    createBliveChat: () => ({
      async listen() { events.emit('binding'); await once(events, 'finish'); return 19451 },
      async close() { closed++ },
      async *events() { launched++ },
    }),
  })
  const started = manager.start('blivechat', true)
  await binding
  const stopping = manager.close()
  events.emit('finish')
  await Promise.all([stopping, assert.rejects(started, /关闭/)])
  assert.equal(closed, 1)
  assert.equal(launched, 0)
})

test('BliveChat preparation and canceled activation leave the live source health alone', async t => {
  const room = '123456'
  const token = 'e'.repeat(64)
  const metrics = new Metrics()
  const status = new EventEmitter()
  const input = new BliveChatInput(makeDummyConfig({ room }), metrics,
    (_source, event) => status.emit(String(event.type)), { room, port: 0, token }, null)
  t.after(() => input.close())

  const port = await input.listen()
  assert.equal(metrics.faults.has('bili_down'), false)
  const ws = new WebSocket(`ws://127.0.0.1:${port}/events`, { headers: { Authorization: `Bearer ${token}` } })
  t.after(() => ws.terminate())
  await once(ws, 'open')
  const closed = once(status, 'room_closed', { signal: AbortSignal.timeout(2500) })
  ws.send(JSON.stringify({ type: 'room_closed', room }))
  await closed
  assert.equal(metrics.faults.has('bili_down'), false)

  assert.equal((await input.events(AbortSignal.abort()).next()).done, true)
  assert.equal(metrics.faults.has('bili_down'), false)
})

test('M36 pre-bound bridge ignores events until ownership passes, then delivers after a callback failure', async t => {
  const config = makeDummyConfig()
  const room = config.room
  const token = 'c'.repeat(64)
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-m36-'))
  const path = join(dir, 'bridge.json')
  await writeFile(path, JSON.stringify({ room, token, port: 19451 }))
  const metrics = new Metrics()
  const notices = new EventEmitter()
  const recorder = new Recorder(join(dir, 'record.jsonl'), metrics)
  const record = t.mock.method(recorder, 'record')
  const revoke = t.mock.fn()
  let release!: () => void
  const draining = new Promise<void>(done => { release = done })
  const manager = new DanmakuInputManager({
    config, metrics, recorder, observe() {}, blivechatConfigPath: path,
    createWeb: () => ({ async *events(signal) { await once(signal, 'abort'); await draining } }),
    createBliveChat: bridge => new BliveChatInput(config, metrics,
      (_, e) => {
        notices.emit(String(e.type), e)
        if (e.type === 'revoked') throw new Error('injected revoke observer failure')
        if (e.type === 'received' && Array.isArray(e.tags)) {
          e.tags[0] = 'sc'
          return Promise.reject(new Error('injected receive observer failure'))
        }
      }, { ...bridge, port: 0 }, recorder, revoke),
    onEvent(event) {
      if (event.id.endsWith(':fail')) throw new Error('injected delivery failure')
      notices.emit('delivered', event.id, event.tags[0])
    },
  })
  t.after(async () => {
    release()
    await manager.close()
    await recorder.close()
    await rm(dir, { recursive: true, force: true })
  })
  const notice = (type: string) => once(notices, type, { signal: AbortSignal.timeout(3000) })
  await manager.start('web', false)
  const listening = notice('listening')
  const switching = manager.switchTo('blivechat')
  const [bound] = await listening
  const ws = new WebSocket(`ws://127.0.0.1:${bound.port}/events`, { headers: { Authorization: `Bearer ${token}` } })
  await once(ws, 'open')
  const send = (raw: object) => ws.send(JSON.stringify({ type: 'event', room, raw }))
  const chat = (id: string) => send({ kind: 'chat', nickname: '测试', open_id: 'user', text: '你好', id })
  const ready = () => ws.send(JSON.stringify({ type: 'room_ready', room }))
  const closed = notice('room_closed')
  ready()
  chat('early')
  send({ kind: 'sc_del', ids: ['a'] })
  ws.send(JSON.stringify({ type: 'room_closed', room }))
  await closed
  assert.equal(record.mock.callCount(), 0)
  assert.equal(revoke.mock.callCount(), 0)
  release()
  await switching
  const delivered = notice('delivered')
  ready()
  send({ kind: 'sc_del', ids: ['b'] })
  chat('fail')
  chat('late')
  assert.deepEqual(await delivered, [`blivechat-open:${room}:late`, 'chat'])
  assert.equal(metrics.counters.get('input.delivery_failed'), 1)
  assert.equal(metrics.faults.has('bili_down'), false)
  assert.equal(record.mock.callCount(), 3)
  assert.equal(revoke.mock.callCount(), 1)
  ws.terminate()
})

test('DanmakuInputManager supports hot-switching round-trip, preserves active source on bind failure, and handles persisted fallback', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-input-mgr-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const probeServer = createServer()
  probeServer.listen(0, '127.0.0.1')
  await once(probeServer, 'listening')
  const freePort = (probeServer.address() as AddressInfo).port
  await new Promise<void>(resolveClose => probeServer.close(() => resolveClose()))

  const bridgePath = join(dir, 'bridge.json')
  const token = 'd'.repeat(64)
  await writeFile(bridgePath, JSON.stringify({ room: '123456', port: freePort, token }))

  const config = makeDummyConfig({ room: '123456' })
  const metrics = new Metrics()
  const received: string[] = []
  let webStarts = 0
  let webAborted = 0
  const manager = new DanmakuInputManager({
    config,
    metrics,
    observe: () => {},
    recorder: null,
    onEvent: event => received.push(event.id),
    blivechatConfigPath: bridgePath,
    createWeb: () => ({
      async *events(signal) {
        webStarts++
        metrics.faults.delete('bili_down')
        yield {
          source: 'bilibili',
          id: `web-${webStarts}`,
          ts: 1,
          intensity: 0.2,
          tags: ['chat'],
          uid: '100',
          nickname: '观众',
          text: 'web',
        }
        await new Promise<void>(resolveStop => {
          if (signal.aborted) {
            webAborted++
            resolveStop()
            return
          }
          signal.addEventListener('abort', () => {
            webAborted++
            resolveStop()
          }, { once: true })
        })
      },
    }),
  })
  t.after(() => manager.close())

  assert.equal(await manager.start('web', false), 'web')
  assert.equal(manager.source, 'web')
  assert.equal(metrics.danmakuSource, 'web')
  await new Promise<void>(resolveTick => setTimeout(resolveTick, 20))
  assert.deepEqual(received, ['web-1'])

  await manager.switchTo('blivechat')
  assert.equal(manager.source, 'blivechat')
  assert.equal(metrics.danmakuSource, 'blivechat')
  assert.equal(metrics.faults.has('bili_down'), true)
  assert.equal(webAborted, 1)

  const ws = new WebSocket(`ws://127.0.0.1:${freePort}/events`, { headers: { Authorization: `Bearer ${token}` } })
  await once(ws, 'open')
  ws.send(JSON.stringify({ type: 'room_ready', room: '123456' }))
  ws.send(JSON.stringify({
    type: 'event',
    room: '123456',
    raw: { id: 'bc-1', open_id: 'u1', nickname: '观众', kind: 'chat', text: 'blive' },
  }))
  await new Promise<void>(resolveTick => setTimeout(resolveTick, 30))
  assert.deepEqual(received, ['web-1', 'blivechat-open:123456:bc-1'])
  ws.close()

  await manager.switchTo('web')
  assert.equal(manager.source, 'web')
  await new Promise<void>(resolveTick => setTimeout(resolveTick, 20))
  assert.equal(webStarts, 2)

  // Re-bind the exact same port after switching back to web
  await manager.switchTo('blivechat')
  assert.equal(manager.source, 'blivechat')
  await manager.switchTo('web')
  assert.equal(manager.source, 'web')

  // If target bridge port is occupied, switch fails and preserves active web input
  const blocker = createServer()
  blocker.listen(freePort, '127.0.0.1')
  await once(blocker, 'listening')
  try {
    await assert.rejects(() => manager.switchTo('blivechat'), (error: NodeJS.ErrnoException) => error.code === 'EADDRINUSE')
    assert.equal(manager.source, 'web')
    assert.equal(metrics.danmakuSource, 'web')
    assert.equal(metrics.faults.has('bili_down'), false)
  } finally {
    await new Promise<void>(resolveClose => blocker.close(() => resolveClose()))
  }

  // Persisted fallback falls back to web when allowPersistedFallback=true, but throws when false
  const fallbackManager = new DanmakuInputManager({
    config,
    metrics: new Metrics(),
    observe: () => {},
    recorder: null,
    onEvent: () => {},
    blivechatConfigPath: null,
    createWeb: () => ({ async *events() {} }),
  })
  t.after(() => fallbackManager.close())
  assert.equal(await fallbackManager.start('blivechat', true), 'web')
  const current = fallbackManager['activeAbort']
  assert.equal(await fallbackManager.start('web', false), 'web')
  assert.equal(fallbackManager['activeAbort'], current)
  await assert.rejects(() => fallbackManager.start('blivechat', false), /blivechatConfig/)

  // Replay mode rejects live switching
  const replayPath = join(dir, 'replay.jsonl')
  await mkdir(dir, { recursive: true })
  await writeFile(replayPath, '')
  const replayManager = new DanmakuInputManager({
    config,
    metrics: new Metrics(),
    observe: () => {},
    recorder: null,
    onEvent: () => {},
    blivechatConfigPath: bridgePath,
    replay: { path: replayPath, speed: 10, signal: new AbortController().signal },
  })
  t.after(() => replayManager.close())
  assert.equal(await replayManager.start('web', false), 'replay')
  await assert.rejects(() => replayManager.switchTo('blivechat'), /回放模式/)
})

test('replay shutdown stops the clock before the control plane drains', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-replay-stop-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'replay.jsonl')
  const raw = { cmd: 'SUPER_CHAT_MESSAGE', data: { id: '42', uid: 7, uname: 'n', message: 'hello' } }
  await writeFile(path, [raw, { cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: ['42'] } }, raw]
    .map((raw, offsetMs) => JSON.stringify({ schemaVersion: 1, source: 'bilibili', room: '123', ts: 1, offsetMs, raw }))
    .join('\n'))
  const stop = new AbortController(), seen: string[] = []
  const manager = new DanmakuInputManager({
    config: makeDummyConfig(), metrics: new Metrics(), observe() {}, recorder: null, blivechatConfigPath: null,
    replay: { path, speed: 1, signal: stop.signal },
    onEvent(event) { seen.push(event.id); stop.abort() },
    onRevoke(ids) { seen.push(...ids) },
  })
  t.after(() => manager.close())
  await manager.start('web', false)
  await manager['activeLoop']
  assert.deepEqual(seen, ['bilibili:123:sc:42'])
})

test('diagnostics distinguish replay EOF from an unreadable recording', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-replay-status-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'replay.jsonl')
  for (const [content, expected] of [['', 'ended'], ['{}', 'offline']] as const) {
    await writeFile(path, content)
    const metrics = new Metrics()
    const manager = new DanmakuInputManager({
      config: makeDummyConfig(), metrics, observe() {}, recorder: null, onEvent() {},
      blivechatConfigPath: null, replay: { path, speed: 1, signal: new AbortController().signal },
    })
    metrics.readDanmakuState = () => manager.state
    try {
      await manager.start('web', false)
      assert.equal(manager.state, 'replay')
      assert.equal(metrics.health().danmakuState, 'replay')
      const signal = AbortSignal.timeout(2500)
      while (manager.state === 'replay') await delay(10, undefined, { signal })
      assert.equal(manager.state, expected)
      assert.equal(metrics.health().danmakuState, expected)
    } finally {
      await manager.close()
    }
  }
})

test('resolveBliveChatExecutable resolves explicit paths and infers sibling host binary', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-blc-resolve-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pluginDir = join(dir, 'data/plugins/live2d-input')
  await mkdir(pluginDir, { recursive: true })
  const configPath = join(pluginDir, 'config.blivechat-bridge.local.json')
  await writeFile(configPath, '{}')

  assert.equal(resolveBliveChatExecutable(undefined, configPath), null)
  const binaryPath = join(dir, process.platform === 'win32' ? 'blivechat.exe' : 'blivechat')
  await writeFile(binaryPath, '')
  assert.equal(resolveBliveChatExecutable(undefined, configPath), binaryPath)
  const explicitPath = join(dir, 'custom.exe')
  assert.equal(resolveBliveChatExecutable(explicitPath, configPath), explicitPath)
})

test('BliveChatHostManager manages lifecycle, external instances, unexpected exits, timeouts, and in-flight close', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-blc-mgr-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const exePath = join(dir, 'blivechat.exe')
  await writeFile(exePath, '')

  class FakeChild extends EventEmitter {
    pid: number | undefined = 4242
    exitCode: number | null = null
    signalCode: NodeJS.Signals | null = null
    stdout = new EventEmitter() as any
    stderr = new EventEmitter() as any
    kill() {
      this.exitCode = 0
      this.emit('exit', 0, null)
      this.emit('close', 0, null)
      return true
    }
    unref() {}
  }

  let reachable = false
  let spawnedCount = 0
  let killCalls = 0
  let currentChild: FakeChild | null = null
  const statuses: string[] = []
  const manager = new BliveChatHostManager({
    executablePath: exePath,
    port: 19465,
    runtimeDirectory: dir,
    startTimeoutMs: 600,
    pollIntervalMs: 15,
    stopTimeoutMs: 200,
    onStatusChange: status => statuses.push(status.state),
    probeUrl: async () => reachable ? 'blivechat' : 'offline',
    spawnProcess: () => {
      spawnedCount++
      currentChild = new FakeChild()
      setTimeout(() => {
        reachable = true
      }, 25)
      return currentChild as any
    },
    killTree: async child => {
      killCalls++
      reachable = false
      ;(child as unknown as FakeChild).kill()
    },
  })

  assert.equal(manager.status.state, 'stopped')
  assert.equal(await waitForWorker(manager.start(), 3000), 'started')
  assert.equal(manager.status.state, 'running')
  assert.equal(manager.status.pid, 4242)
  assert.equal(spawnedCount, 1)
  assert.equal(await manager.start(), 'already_running')
  assert.equal(spawnedCount, 1)

  assert.equal(await manager.stop(), 'stopped')
  assert.equal(killCalls, 1)
  assert.equal(manager.status.state, 'stopped')
  assert.equal(await manager.stop(), 'already_stopped')

  // Unexpected crash while running flips status to stopped with error
  reachable = false
  assert.equal(await waitForWorker(manager.start(), 3000), 'started')
  currentChild!.exitCode = 1
  currentChild!.emit('exit', 1, null)
  assert.equal(manager.status.state, 'stopped')
  assert.equal(manager.status.pid, null)
  currentChild!.emit('close', 1, null)
  assert.equal(manager.status.state, 'stopped')
  assert.match(manager.status.error ?? '', /code=1/)

  // External instance detection avoids spawn and refuses stop
  reachable = true
  assert.equal(await manager.start(), 'external')
  assert.equal(manager.status.state, 'external')
  assert.equal(manager.status.managed, false)
  await assert.rejects(() => manager.stop(), /外部/)
  reachable = false
  await manager.refreshProbe()
  assert.equal(manager.status.state, 'stopped')

  // Startup timeout cleans up child tree
  let timeoutKills = 0
  const timeoutMgr = new BliveChatHostManager({
    executablePath: exePath,
    port: 19466,
    runtimeDirectory: dir,
    startTimeoutMs: 60,
    pollIntervalMs: 10,
    stopTimeoutMs: 100,
    probeUrl: async () => 'offline',
    spawnProcess: () => new FakeChild() as any,
    killTree: async child => {
      timeoutKills++
      ;(child as unknown as FakeChild).kill()
    },
  })
  await waitForWorker(assert.rejects(() => timeoutMgr.start(), /超时/), 3000)
  assert.equal(timeoutKills, 1)
  assert.equal(timeoutMgr.status.state, 'stopped')

  // close() aborts an in-flight startup immediately and terminates child tree
  let abortKills = 0
  let inFlightChild: FakeChild | null = null
  const abortMgr = new BliveChatHostManager({
    executablePath: exePath,
    port: 19467,
    runtimeDirectory: dir,
    startTimeoutMs: 5000,
    pollIntervalMs: 25,
    stopTimeoutMs: 100,
    probeUrl: async () => 'offline',
    spawnProcess: () => {
      inFlightChild = new FakeChild()
      return inFlightChild as any
    },
    killTree: async child => {
      abortKills++
      ;(child as unknown as FakeChild).kill()
    },
  })
  const startPromise = abortMgr.start()
  while (inFlightChild === null) await new Promise<void>(r => setTimeout(r, 5))
  const t0 = Date.now()
  await abortMgr.close()
  assert.ok(Date.now() - t0 < 1000)
  await assert.rejects(() => startPromise, /关闭/)
  assert.ok(abortKills >= 1)
  assert.ok(statuses.includes('starting'))
  assert.ok(statuses.includes('running'))
})

test('BliveChatHostManager terminates real parent and nested child processes on kernel exit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-blc-tree-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pidFile = join(dir, 'pids.json')
  const scriptPath = join(dir, 'parent.mjs')
  await writeFile(
    scriptPath,
    [
      "import { spawn } from 'node:child_process'",
      "import { createServer } from 'node:http'",
      "import { writeFileSync } from 'node:fs'",
      'const port = Number(process.argv[process.argv.indexOf("--port") + 1])',
      // Bound both fixtures independently if the OS refuses tree termination.
      // These deadlines exceed startup + shutdown + the liveness assertion.
      'const child = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(1), 15000)"], { stdio: "ignore", windowsHide: true })',
      'const server = createServer((req, res) => { if (req.url !== "/api/plugin/plugins") return res.writeHead(404).end(); res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ plugins: [] })) })',
      `server.listen(port, "127.0.0.1", () => writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parent: process.pid, child: child.pid })))`,
      'setTimeout(() => process.exit(1), 15000)',
    ].join('\n')
  )

  const probeServer = createServer()
  probeServer.listen(0, '127.0.0.1')
  await once(probeServer, 'listening')
  const port = (probeServer.address() as AddressInfo).port
  await new Promise<void>(r => probeServer.close(() => r()))

  const dummyExe = join(dir, 'blivechat.exe')
  await writeFile(dummyExe, '')
  const manager = new BliveChatHostManager({
    executablePath: dummyExe,
    port,
    runtimeDirectory: dir,
    startTimeoutMs: 5000,
    pollIntervalMs: 30,
    spawnProcess: (_cmd, args, options) => spawn(process.execPath, [scriptPath, ...args], options),
  })
  t.after(() => manager.close())

  assert.equal(await manager.start(), 'started')
  const { readFile } = await import('node:fs/promises')
  const pids = JSON.parse(await readFile(pidFile, 'utf8')) as { parent: number; child: number }
  assert.ok(pids.parent > 0 && pids.child > 0)

  await manager.close()
  await new Promise<void>(r => setTimeout(r, 150))
  for (const pid of [pids.parent, pids.child]) {
    assert.throws(() => process.kill(pid, 0))
  }
})
