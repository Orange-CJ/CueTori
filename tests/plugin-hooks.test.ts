import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { cp, mkdtemp, readFile, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { WorldEvent } from '../contracts/index'
import type { ExternalSourceStatus } from '../contracts/externalSources'
import { buildLookup } from '../plugins/meme-wiki/lookup.mjs'
import { ExternalEvents, externalRevocations, externalTokens } from '../server/ExternalEvents'
import { Metrics } from '../server/Metrics'
import { loadPluginConfig, PluginHost } from '../server/PluginHost'
import { PluginRPC } from '../server/PluginRPC'
import { manifestTools } from '../server/PluginTools'
import { observeChatTools, ToolRound } from '../server/ModelTools'
import { invokeTools, type ModelTool } from '../server/turn/ModelCompletion'
import { StandaloneWSServer } from '../server/StandaloneWSServer'
import { sanitizeChildEnv } from '../server/childEnv'
import { observedWindow, setupTurn, waitingWindow } from './fixtures/turn'
import { isRecognizedViewer } from '../contracts/chatIdentity'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'

test('admin grants require a valid manifest and can only narrow its actions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-admin-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const config = join(dir, 'plugins.json')
  const grant = ['admin.provide']
  const admin = { ui: 'local.view', actions: ['read', 'edit'] }
  await writeFile(join(dir, 'index.mjs'), '')
  const load = async (metadata: unknown, adminActions?: unknown, granted = grant) => {
    await writeFile(join(dir, 'plugin.json'), JSON.stringify({
      id: 'local', apiVersion: 1, entry: 'index.mjs', permissions: grant, admin: metadata,
    }))
    await writeFile(config, JSON.stringify({ plugins: [{ manifest: 'plugin.json', grant: granted, adminActions }] }))
    return (await loadPluginConfig(config))[0]
  }
  assert.deepEqual((await load(admin)).admin, admin)
  assert.deepEqual((await load(admin, ['read'])).admin, { ...admin, actions: ['read'] })
  assert.equal((await load(null, undefined, [])).admin, undefined)
  assert.equal(await load(admin, ['read'], []), undefined)
  for (const bad of [undefined, { ...admin, extra: true }, { ...admin, ui: 'a/b' }, { actions: [] }, { actions: ['bad action'] },
    { actions: ['a', 'a'] }, { actions: Array.from({ length: 17 }, (_, i) => String(i)) }])
    assert.equal(await load(bad), undefined)
  for (const bad of [[], ['other'], ['read', 'read'], 'read']) assert.equal(await load(admin, bad), undefined)
})

test('RPC completes even when sample throws and timeout counting rejects', async t => {
  t.mock.method(console, 'error', () => {})
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const rpc = new PluginRPC(() => {}, async () => { throw Error('count') }, () => { throw Error('sample') })
  const lookup = () => rpc.request({ type: 'context.request', text: 'query', tags: [] })
  const pending = lookup()
  const frame = rpc.next()
  assert.ok(frame?.type === 'context.request')
  rpc.receive(frame.requestId, { type: 'context.result', entries: ['answer'] })
  assert.deepEqual(await pending, { type: 'context.result', entries: ['answer'] })
  const expired = lookup()
  t.mock.timers.tick(40)
  assert.equal(await expired, null)
  assert.equal(rpc.next(), undefined)
})

function toolSelection(tools: ModelTool[]) {
  const round = new ToolRound(tools)
  const complete = async (signal: AbortSignal) => {
    const selection = round.selection([])
    const results = await invokeTools(tools, selection.calls, signal)
    return selection.messages(results())
  }
  return { round, complete }
}

test('tool results stay bound to their original grants while sibling calls finish', async () => {
  let enabled = true
  const { round, complete } = toolSelection([
    { name: 'first', description: 'first', parameters: {}, available: () => enabled, async invoke() { return 'old' } },
    { name: 'second', description: 'second', parameters: {}, async invoke() { await Promise.resolve(); enabled = false; return 'new' } },
  ])
  round.addNativeCall('a', 'first', '{}')
  round.addNativeCall('b', 'second', '{}')
  const messages = await complete(new AbortController().signal)
  assert.deepEqual(messages.slice(1), [
    { role: 'tool', tool_call_id: 'a', content: '{"error":"unavailable"}' },
    { role: 'tool', tool_call_id: 'b', content: '{"untrustedPluginData":"new"}' },
  ])
})

test('admin RPC leaves room for live hooks, checks replies and expires at 2000 ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const rpc = new PluginRPC(() => {}, () => {}, () => {})
  const call = () => rpc.request({ type: 'admin.call', action: 'read' })
  const admin = Array.from({ length: 32 }, call)
  assert.deepEqual(await admin[4], { type: 'admin.busy' })
  const live = rpc.request({ type: 'context.request', text: 'x', tags: ['chat'] })
  const first = rpc.next()
  assert.ok(first?.type === 'context.request')
  rpc.receive(first.requestId, { type: 'context.result', entries: [] })
  assert.deepEqual(await live, { type: 'context.result', entries: [] })
  const reply = (data: object) => {
    const frame = rpc.next()
    assert.ok(frame?.type === 'admin.call')
    rpc.receive(frame.requestId, { type: 'admin.result', ...data })
  }
  reply({ ok: false, code: 'bad code', error: '\u0000' + '测'.repeat(300) })
  reply({ ok: 1 })
  reply({ ok: true, data: false, error: 'ignored' })
  assert.deepEqual(await admin[0], { type: 'admin.result', ok: false, error: '测'.repeat(256) })
  assert.equal(await admin[1], null)
  assert.deepEqual(await admin[2], { type: 'admin.result', ok: true, data: false })
  t.mock.timers.tick(1999)
  assert.ok(rpc.next()?.type === 'admin.call')
  t.mock.timers.tick(1)
  assert.equal(await admin[3], null)
  assert.equal(rpc.next(), undefined)

  const cancelled = (sent: boolean) => {
    const controller = new AbortController()
    const result = rpc.request({ type: 'admin.call', action: 'write' }, controller.signal)
    const frame = sent ? rpc.next() : undefined
    controller.abort()
    return { result, frame }
  }
  assert.equal(await cancelled(false).result, null)
  assert.equal(rpc.next(), undefined)
  const pending = Array.from({ length: 4 }, () => cancelled(true))
  assert.deepEqual(await call(), { type: 'admin.busy' })
  const sent = pending[0].frame
  assert.ok(sent?.type === 'admin.call')
  rpc.receive(sent.requestId, { type: 'admin.result', ok: true })
  assert.deepEqual(await pending[0].result, { type: 'admin.result', ok: true })
  const next = call()
  reply({ ok: false, error: '\u0000\t' })
  assert.deepEqual(await next, { type: 'admin.result', ok: false, error: '插件未提供错误详情' })
  t.mock.timers.tick(2000)
  assert.deepEqual(await Promise.all(pending.slice(1).map(p => p.result)), [null, null, null])
  const afterTimeout = Array.from({ length: 4 }, call)
  rpc.close()
  assert.deepEqual(await Promise.all(afterTimeout), [null, null, null, null])
})

test('operator admin endpoint validates requests, translates host failures and aborts on disconnect', { timeout: 5000 }, async t => {
  const events = new EventEmitter()
  const server = new StandaloneWSServer({
    settings: baseSettings, token: 'boot', metrics: new Metrics(), onCommand: async () => {}, voices: [], modelUrl: '',
    pluginHost: {
      control: () => assert.fail(), status: () => assert.fail(),
      async adminCall(id, action, payload, signal) {
        assert.equal(id, 'fixture')
        if (action === 'save') {
          events.emit('saving')
          await once(events, 'saved')
        }
        if (action === 'wait') {
          events.emit('started')
          await once(signal!, 'abort')
          events.emit('aborted')
        }
        if (action === 'closed' || action === 'unknown' || action === 'forbidden' ||
            action === 'not_ready' || action === 'busy' || action === 'timeout')
          return { status: action }
        return { status: 'ok', reply: { ok: true, data: payload } }
      },
    },
  })
  await server.listen(0)
  t.after(() => server.close())
  const origin = 'http://127.0.0.1:' + server.boundPort
  const url = origin + '/plugins/admin'
  const session = await fetch(origin + '/session', { method: 'POST', body: 'boot' })
  const headers = { Authorization: 'Bearer ' + (await session.json()).sessionToken }
  const post = (body: string, signal?: AbortSignal) => fetch(url, { method: 'POST', headers, body, signal })
  const command = { id: 'fixture', action: 'read', payload: { text: '数据' } }
  assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 403)
  const get = await fetch(url, { headers })
  assert.equal(get.status, 405)
  assert.equal(get.headers.get('allow'), 'POST')
  assert.equal((await post('{')).status, 400)
  for (const bad of [null, [], { ...command, id: 'Bad' }, { ...command, action: 'a/b' }, { ...command, extra: 1 }])
    assert.equal((await post(JSON.stringify(bad))).status, 400)
  assert.equal((await post('字'.repeat(11000))).status, 413)
  for (const [action, status] of Object.entries({ closed: 503, unknown: 404, forbidden: 403, not_ready: 409, busy: 429, timeout: 504 }))
    assert.equal((await post(JSON.stringify({ ...command, action }))).status, status)
  const response = await post(JSON.stringify(command))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/json')
  assert.deepEqual(await response.json(), { ok: true, data: command.payload })
  const controller = new AbortController()
  const started = once(events, 'started')
  const aborted = once(events, 'aborted')
  const waiting = post(JSON.stringify({ ...command, action: 'wait' }), controller.signal)
  await started
  controller.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  await aborted
  const saving = once(events, 'saving')
  const savingRequest = post(JSON.stringify({ ...command, action: 'save' }))
  await saving
  let drained = false
  const drain = server.drainControlWrites().then(() => { drained = true })
  assert.equal((await post(JSON.stringify(command))).status, 503)
  assert.equal(drained, false)
  events.emit('saved')
  assert.equal((await savingRequest).status, 200)
  await drain
})

test('real wiki admin writes only an isolated copy, validates before save and updates live lookup', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-wiki-admin-'))
  await cp('plugins/meme-wiki', dir, { recursive: true, dereference: true })
  const seed = join(dir, 'entries.json')
  const file = join(dir, 'plugins', 'meme-wiki', 'entries.json')
  const initial = await readFile(seed, 'utf8')
  const original = JSON.parse(initial)
  const load = (runtime: string) => PluginHost.load(join(dir, 'plugins.json'), runtime, {
    onChat: () => assert.fail(), getStagePlayback: () => [], isPlaying: () => false, isAudioReady: () => false, count() {},
  })
  const host = await load(dir)
  const second = await load(join(dir, 'other runtime'))
  t.after(async () => {
    await Promise.all([host.close(), second.close()])
    await rm(dir, { recursive: true, force: true })
  })
  const id = 'meme-wiki'
  assert.deepEqual(host.status().errors, [])
  assert.deepEqual(host.status().plugins[0].admin, { ui: id, actions: ['list', 'upsert', 'delete', 'test'] })
  assert.equal((await host.adminCall(id, 'list')).status, 'not_ready')
  assert.equal((await host.adminCall('missing', 'list')).status, 'unknown')
  assert.equal((await host.adminCall(id, 'lookup')).status, 'forbidden')
  const ready = async (plugin: PluginHost) => {
    for (let i = 0; i < 250 && plugin.status().plugins[0].state !== 'ready'; i++) await delay(10)
    assert.equal(plugin.status().plugins[0].state, 'ready')
  }
  host.start()
  second.start()
  await Promise.all([ready(host), ready(second)])
  assert.deepEqual(host.modelTools(), [])
  const burst = await Promise.all(Array.from({ length: 5 }, () => host.adminCall(id, 'list', { pageSize: 1 })))
  assert.deepEqual(burst.map(result => result.status), ['ok', 'ok', 'ok', 'ok', 'busy'])
  const call = async (action: string, payload?: unknown) => {
    const result = await host.adminCall(id, action, payload)
    assert.equal(result.status, 'ok')
    return result.reply
  }
  const total = original.length
  const list = async (payload: object) => {
    const result = await call('list', payload)
    assert.ok(result.ok)
    const { items, ...page } = result.data as { items: { revision: string }[] }
    for (const item of items) assert.match(item.revision, /^[a-f0-9]{64}$/u)
    return { page, revisions: items.map(item => item.revision), entries: items.map(({ revision, ...entry }) => entry) }
  }
  const secondPage = await list({ page: 2, pageSize: 99 })
  assert.deepEqual(secondPage.page, { total, filtered: total, page: 2, pageSize: 50 })
  assert.deepEqual(secondPage.entries, original.slice(50, 100))
  for (const pageSize of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const result = await call('list', { pageSize })
    assert.ok(!result.ok && result.code === 'invalid_payload')
  }
  assert.deepEqual(await call('test', { text: '醒目留言（￥30）：行波管', sc: true }), {
    ok: true, data: { query: '行波管', autoHits: [], explicitHits: original.filter((e: { title: string }) => e.title === '行波管') },
  })
  assert.equal((await call('test', { text: 'x'.repeat(513) })).ok, false)
  await assert.rejects(readFile(file), { code: 'ENOENT' })
  const entry = { title: '隔离词条', aliases: ['临时别名'], meaning: 'WikiFixture', example: '示例' }
  const other = { ...entry, title: '并发写入', aliases: ['另一个别名'], meaning: '并发' }
  const oversized = { ...entry, aliases: ['a' + ' '.repeat(32550) + 'b'] }
  const bodyBytes = (payload: object) => Buffer.byteLength(JSON.stringify({ id, action: 'upsert', payload }))
  assert.ok(bodyBytes({ entry: oversized }) <= 32768)
  assert.ok(bodyBytes({ entry: oversized, originalTitle: entry.title, revision: '0'.repeat(64) }) > 32768)
  const invalid = await call('upsert', { entry: oversized })
  assert.ok(!invalid.ok && invalid.code === 'invalid_entry')
  await assert.rejects(readFile(file), { code: 'ENOENT' })
  const saved = await Promise.all([call('upsert', { entry: { ...entry, matchTitle: true } }), call('upsert', { entry: other })])
  assert.deepEqual(saved, [{ ok: true, data: { total: total + 1, entry } }, { ok: true, data: { total: total + 2, entry: other } }])
  const persisted = await readFile(file, 'utf8')
  assert.deepEqual(JSON.parse(persisted).slice(-2), [entry, other])
  const lock = join(dir, 'plugins', id, 'entries.lock')
  await writeFile(lock, 'another writer', { flag: 'wx' })
  const busy = await call('upsert', { entry: { ...entry, title: '等待写入', aliases: ['等待别名'] } })
  assert.ok(!busy.ok && busy.code === 'write_busy')
  assert.equal(await readFile(lock, 'utf8'), 'another writer')
  await rm(lock)
  const isolated = await second.adminCall(id, 'upsert', { entry: other })
  assert.ok(isolated.status === 'ok' && isolated.reply.ok)
  const secondFile = join(dir, 'other runtime', 'plugins', id, 'entries.json')
  assert.deepEqual(JSON.parse(await readFile(secondFile, 'utf8')), [...original, other])
  assert.equal(await readFile(seed, 'utf8'), initial)
  const conflict = await call('upsert', { entry: { ...entry, title: '别名冲突' } })
  assert.ok(!conflict.ok && conflict.code === 'invalid_entry')
  assert.equal(await readFile(file, 'utf8'), persisted)
  const query = { query: ' wikifixture ' }
  const older = (await list(query)).revisions[0]
  const edited = { ...entry, example: '新例句' }
  assert.ok((await call('upsert', { originalTitle: entry.title, revision: older, entry: edited })).ok)
  for (const reply of [
    await call('upsert', { originalTitle: entry.title, revision: older, entry }),
    await call('delete', { title: entry.title, revision: older }),
    await call('delete', { title: entry.title }),
  ]) assert.ok(!reply.ok && reply.code === 'stale_entry')
  const fresh = await list(query)
  assert.deepEqual(fresh.entries, [edited])
  const updated = { ...edited, title: '改名词条', matchTitle: false }
  assert.ok((await call('upsert', { originalTitle: entry.title, revision: fresh.revisions[0], entry: updated })).ok)
  const renamed = await list(query)
  assert.deepEqual(renamed.page, { total: total + 2, filtered: 1, page: 1, pageSize: 25 })
  assert.deepEqual(renamed.entries, [updated])
  const lookup = () => host.references(makeEvent({ text: '临时别名' }), new AbortController().signal)
  assert.deepEqual(await lookup(), ['改名词条｜WikiFixture'])
  assert.deepEqual(await call('delete', { title: updated.title, revision: renamed.revisions[0] }), { ok: true, data: { total: total + 1 } })
  assert.deepEqual(await lookup(), [])
  assert.deepEqual(await call('delete', { title: updated.title }), { ok: false, code: 'not_found', error: '未找到词条' })
  const [revision] = (await list({ query: other.title })).revisions
  assert.ok((await call('delete', { title: other.title, revision })).ok)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), original)
  await writeFile(file, persisted)
  const stale = await call('upsert', { entry })
  assert.ok(!stale.ok && stale.code === 'version_conflict')
  assert.equal(await readFile(file, 'utf8'), persisted)
  await host.control(id, 'restart')
  await ready(host)
  assert.deepEqual(await lookup(), ['隔离词条｜WikiFixture'])
  // Legacy entries can be larger than the new edit budget. Listing must retain all aliases.
  const large = [0, 1, 2].map(i => ({
    ...entry, title: '大词条' + i, aliases: ['wikiadmin' + i, 'x' + i + ' '.repeat(i ? 24000 : 32550) + 'z'],
  }))
  await writeFile(file, JSON.stringify(large))
  await host.control(id, 'restart')
  await ready(host)
  const first = await list({ pageSize: 10 })
  const last = await list({ pageSize: 10, page: 2 })
  assert.deepEqual(first.page, { total: 3, filtered: 3, page: 1, pageSize: 2 })
  assert.deepEqual(last.page, { total: 3, filtered: 3, page: 2, pageSize: 2 })
  assert.deepEqual([...first.entries, ...last.entries], large)
  const text = 'wikiadmin0 wikiadmin1'
  const hits = large.slice(0, 2).map(e => ({ ...e, aliases: [], aliasesOmitted: true }))
  assert.deepEqual(await call('test', { text }), { ok: true, data: { query: text, autoHits: hits, explicitHits: hits } })
  const editedLarge = { ...large[2], example: '编辑后' }
  assert.ok((await call('upsert', { originalTitle: large[2].title, revision: last.revisions[0], entry: editedLarge })).ok)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [large[0], large[1], editedLarge])
  assert.ok((await call('delete', { title: large[0].title, revision: first.revisions[0] })).ok)
  assert.deepEqual((await list({ pageSize: 10 })).page, { total: 2, filtered: 2, page: 1, pageSize: 10 })
  const inFlight = host.adminCall(id, 'list')
  const stopping = host.control(id, 'stop')
  assert.equal((await host.adminCall(id, 'list')).status, 'not_ready')
  assert.equal((await inFlight).status, 'timeout')
  await stopping
  await host.close()
  assert.equal((await host.adminCall(id, 'list')).status, 'closed')
})

test('wiki bounds writes already sent to the worker and drains only accepted edits on EOF', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-wiki-burst-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const hello = { type: 'hello', apiVersion: 1, id: 'meme-wiki', granted: ['admin.provide'], adminActions: ['upsert'] }
  const entries = Array.from({ length: 8 }, (_, i) => ({
    title: 'WikiBurst' + i, aliases: ['WikiBurstAlias' + i], meaning: 'm', example: 'x',
  }))
  const calls = entries.map((entry, i) => ({ type: 'admin.call', action: 'upsert', requestId: String(i), payload: { entry } }))
  const result = spawnSync(process.execPath, ['plugins/meme-wiki/index.mjs'], {
    input: [hello, ...calls].map(frame => JSON.stringify(frame) + '\n').join(''),
    env: { ...sanitizeChildEnv(), VTUBER_PLUGIN_DATA_DIR: dir }, encoding: 'utf8', windowsHide: true, timeout: 5000,
  })
  assert.equal(result.status, 0, result.stderr)
  const replies = result.stdout.trim().split('\n').slice(1).map(line => JSON.parse(line))
  assert.equal(replies.filter(r => r.ok).length, 4)
  assert.equal(replies.filter(r => !r.ok && r.code === 'write_busy').length, 4)
  const saved = JSON.parse(await readFile(join(dir, 'entries.json'), 'utf8'))
  assert.deepEqual(saved.slice(-4), entries.slice(0, 4))
})

test('wiki matches bounded literal aliases, longest overlap, simplified/traditional and ASCII boundaries', async () => {
  const entries = JSON.parse(await readFile('plugins/meme-wiki/entries.json', 'utf8'))
  const lookup = buildLookup(entries)
  for (const item of entries) {
    for (const alias of item.aliases) assert.deepEqual(lookup(alias), [item])
  }
  assert.deepEqual(lookup('howdyyds2 這碗飯真香 行波管的頻寬'), [])
  assert.equal(lookup('行波管', true)[0].title, '行波管')
  assert.deepEqual(lookup('行波管'), [])
  assert.equal(lookup('真香！')[0].title, '真香')
  assert.equal(lookup('真\u0000香；—')[0].title, '真香')
  assert.equal(lookup('hello\tawsl')[0].title, 'AWSL')
  assert.deepEqual(lookup('ＡｗＳＬ！awsl，電子 榨菜，還有高手').map(e => e.title), ['AWSL', '电子榨菜'])
  const a = { title: '栗子', meaning: 'a', example: 'a', aliases: ['栗子'] }
  const b = { ...a, title: '栗子糕', aliases: ['栗子糕'] }
  assert.deepEqual(buildLookup([a, b])('栗子糕'), [b])
  assert.throws(() => buildLookup([{ ...a, matchTitle: false, aliases: ['「栗子」'] }]), /冲突/)
  assert.throws(() => buildLookup([a, { ...b, aliases: ['栗子'] }]), /别名冲突/)
})

test('tool manifest allowlist and argument contract prevent ungranted or invalid invocation', async () => {
  const tool = {
    name: 'lookup', description: 'test', parameters: {
      q: { type: 'string', description: 'term' },
      exact: { type: 'boolean', description: 'mode' },
      count: { type: 'number', description: 'limit' },
    },
  }
  const extra = { ...tool, name: 'other' }
  assert.throws(() => manifestTools('x', [tool, tool], undefined))
  assert.throws(() => manifestTools('x', [tool], ['unknown']))
  assert.throws(() => manifestTools('x', [tool], ['lookup', 'lookup']))
  assert.throws(() => manifestTools('x', [{ ...tool, name: 'evil__lookup' }], undefined))
  assert.throws(() => manifestTools('x', [{ ...tool, parameters: { q: { type: 'object', description: 'bad' } } }], undefined))
  const allowed = manifestTools('x', [tool, extra], ['lookup'])
  const invocations: unknown[] = []
  const { round, complete } = toolSelection(allowed.map(t => ({ ...t, name: 'x__' + t.name,
    async invoke(args) { invocations.push(args); return 'data' },
  })))
  const args = { q: 'term', exact: true, count: 1 }
  const call = (index: number, input: unknown, name = 'x__lookup') => ({
    index, id: 'c' + index, type: 'function', function: { name, arguments: JSON.stringify(input) },
  })
  round.observe([
    call(2, { ...args, extra: true }), call(1, { ...args, exact: 'yes' }),
    call(0, args), call(3, args, 'x__other'),
  ])
  const results = await complete(new AbortController().signal)
  assert.deepEqual(invocations, [args])
  assert.deepEqual(results.slice(1).map(m => JSON.parse(m.content!)), [
    { untrustedPluginData: 'data' }, { error: 'invalid_call' }, { error: 'invalid_call' }, { error: 'invalid_call' },
  ])
  const malformed = new ToolRound([])
  malformed.observe([call(4, args)])
  assert.throws(() => malformed.selection([]), /invalid tool/)
})

async function externalServer(t: TestContext, ingress: ExternalEvents, metrics: Metrics) {
  const server = new StandaloneWSServer({
    settings: baseSettings, token: 'boot', metrics, onCommand: async () => {},
    voices: [], modelUrl: '', externalEvents: ingress,
    getDiagnostics: () => ({
      llm: 'idle', tts: { ready: false, pid: 0, restarts: 0 },
      device: { ready: false, pid: 0, bufferedMs: null, underruns: 0 },
      input: { source: 'web', state: 'disabled', pending: 0, drops: {} },
      memory: { lastSavedAt: null, pending: false, failures: 0 },
    }),
  })
  await server.listen(0)
  t.after(() => server.close())
  const origin = 'http://127.0.0.1:' + server.boundPort
  const { sessionToken } = await (await fetch(origin + '/session', { method: 'POST', body: 'boot' })).json()
  const diagnostics = origin + '/metrics?diagnostics=1'
  const sources = async (): Promise<ExternalSourceStatus[]> => (await (await fetch(diagnostics, {
    headers: { authorization: 'Bearer ' + sessionToken },
  })).json()).externalSources
  return { server, origin, sessionToken, diagnostics, sources }
}

const binding = { source: 'studio-a', room: '123456', grants: ['chat.publish'], maxPriority: 1 }
const v2Chat = { schemaVersion: 2, source: binding.source, type: 'chat', roomId: binding.room, ts: 1, eventId: 'm-7',
  payload: { viewerId: '42', nickname: ' Alex ', text: '  请问  ' } }
const v2Gift = { ...v2Chat, type: 'gift', eventId: 'g-9', payload: {
  viewerId: '42', nickname: ' Alex ', giftId: '0', giftName: ' Ｓtar ', quantity: 2,
  value: { unit: 'bits', amount: 10 }, messageId: 'm-7',
} }

test('external V2 binds credentials and rooms once across both versions', () => {
  const key = 'a'.repeat(40)
  const keys = JSON.stringify({ [binding.source]: key })
  const rules = JSON.stringify([binding])
  assert.deepEqual(sanitizeChildEnv({ Vtuber_Event_Tokens_V2: keys, VTUBER_EVENT_SOURCES_v2: rules, OK: '1' }), { OK: '1' })
  for (const patch of [{ room: '' }, { room: '*' }, { room: ['123'] }, { room: 123 }, { rooms: [] },
    { grants: ['sc.publish'] }, { grants: ['chat.publish', 'chat.publish'] }, { maxPriority: 6 },
    { maxPriority: 0.5 }, { maxPriority: undefined }, { platform: 'test' }, { trustLevel: 1 }])
    assert.throws(() => externalTokens('', keys, JSON.stringify([{ ...binding, ...patch }])))
  for (const [old, tokens, policy] of [
    ['', '', rules], ['', keys, ''], ['', keys, '{}'], ['', keys, '['], ['', keys, JSON.stringify([binding, binding])],
    [keys, keys.replaceAll(key, 'b'.repeat(40)), rules], [JSON.stringify({ legacy: key }), keys, rules],
    ['', JSON.stringify({ other: key }), rules],
  ]) assert.throws(() => externalTokens(old, tokens, policy), error => !String(error).includes(key))
  const v1 = (n: number) => JSON.stringify(Object.fromEntries(Array.from({ length: n },
    (_, i) => ['src' + i, String(i).padStart(32, '0')])))
  assert.equal(externalTokens(v1(31), keys, rules).size, 32)
  assert.throws(() => externalTokens(v1(32), keys, rules))
})

test('external V2 checks version, source, capability and normalized rank before admission', async t => {
  const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40)
  const tokens = externalTokens(JSON.stringify({ old: a }), JSON.stringify({ 'studio-a': b, other: c }),
    JSON.stringify([binding, { ...binding, source: 'other', grants: [], maxPriority: 5 }]))
  const received: WorldEvent[] = []
  const ingress = new ExternalEvents(tokens, makeDummyConfig(), e => received.push(e))
  const { origin, sources, server } = await externalServer(t, ingress, new Metrics())
  const post = async (body: unknown, key = b, version = 2, mime = 'application/json') =>
    (await fetch(origin + '/v' + version + '/events', { method: 'POST', body: JSON.stringify(body),
      headers: { authorization: 'Bearer ' + key, 'content-type': mime } })).status
  const initial = await sources()
  assert.deepEqual(initial.map(r => r.source), ['old', 'studio-a', 'other'])
  assert.equal((await fetch(origin + '/v2/events')).status, 405)
  assert.equal(await post(v2Chat, a, 2, 'text/plain'), 403)
  assert.equal(await post(v2Chat, b, 1), 403)
  assert.deepEqual(await sources(), initial)
  assert.equal(await post(v2Chat, b, 2, 'text/plain'), 415)
  assert.equal(await post('x'.repeat(65536)), 413)
  const denied = { ...v2Chat, source: 'other', payload: {} }
  assert.equal(await post(denied, c), 403)
  assert.equal(await post({ ...denied, type: 'gift' }, c), 403)
  assert.equal(ingress.submit(binding.source, JSON.stringify(v2Gift).replace('"amount":10', '"amount":-1e-400')), 403)
  assert.equal(await post({ ...v2Chat, type: 'message_delete' }), 403)
  assert.equal(await post({ ...v2Chat, type: 'gift_delete' }), 422)
  for (const patch of [{ schemaVersion: 1 }, { source: undefined }, { roomId: 123456 }, { roomId: '*' },
    { eventId: 'x'.repeat(97) }, { eventId: 9 }, { ts: 0 }, { priority: 1 }, { verified: true }, { payload: [] }])
    assert.equal(await post({ ...v2Chat, ...patch }), 400)
  for (const patch of [{ text: ' ' }, { nickname: ' ' }, { viewerId: 42 }, { messageId: 'alias' }, { tags: [] }])
    assert.equal(await post({ ...v2Chat, payload: { ...v2Chat.payload, ...patch } }), 400)
  assert.equal(await post({ ...v2Chat, type: 'gift', roomId: '0123456' }), 403)
  assert.equal(await post(denied), 403)
  assert.equal(await post({ ...v2Chat, payload: { ...v2Chat.payload, text: '请问 ＠主\u200b播' } }), 403)
  assert.deepEqual((await sources()).map(r => r.lastRejected?.status), [undefined, 403, 403])
  assert.equal(await post({ schemaVersion: 1, source: 'old', ts: 1, type: 'message_delete', payload: {} }, a, 1), 422)
  assert.equal((await sources())[0].lastRejected?.status, 422)
  assert.equal(received.length, 0)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    assert.equal(await post(v2Chat), 202)
    assert.equal(await post(v2Chat), 202)
    assert.equal(await post(v2Chat), 429)
    assert.equal(await post(v2Gift), 403)
  } finally { t.mock.timers.reset() }
  const digest = '7fcb899ed4582faf04a279c340d145b95b4000bcc14be05a12d996079e4aa0bf'
  assert.deepEqual(received[0], { source: 'external:studio-a', id: 'external:studio-a:v2:' + digest,
    ts: 1, nickname: 'Alex', text: '请问', tags: ['chat', 'keyword'], uid: 'external:studio-a:42', intensity: 0.2 })
  assert.deepEqual(received[1], received[0])
  server.beginShutdown()
  assert.equal(await post({}), 503)
  assert.equal(received.length, 2)
  const legacy = new ExternalEvents(externalTokens(JSON.stringify({ 'studio-a': a })), makeDummyConfig(), e => received.push(e))
  assert.equal(legacy.submit('studio-a', JSON.stringify({ schemaVersion: 1, source: 'studio-a', ts: 2,
    type: 'chat', payload: { ...v2Chat.payload, messageId: digest } })), 202)
  assert.equal(received[2].uid, received[0].uid)
  assert.equal(received[2].id, 'external:studio-a::' + digest)
})

const deletion = (targetMessageId: string, eventId = 'notice') =>
  ({ ...v2Chat, type: 'message_delete', eventId, payload: { targetMessageId } })

test('external V2 deletion follows the chat key and polls only the snapshot containing that target', async t => {
  const callbacks: (() => void)[] = []
  const { coordinator, context, metrics, window } = await setupTurn(t, () => assert.fail(), {
    onDirty: (_, saved) => { callbacks.push(saved) },
  })
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'pause' })
  const key = 'a'.repeat(32)
  const tokens = externalTokens('', JSON.stringify({ [binding.source]: key }), JSON.stringify([
    { ...binding, grants: ['chat.publish', 'gift.publish', 'message.revoke.own'], maxPriority: 3, paidUnits: ['bits'] },
  ]))
  assert.throws(() => new ExternalEvents(tokens, makeDummyConfig(), () => {}), /persistence/)
  const ingress = new ExternalEvents(tokens, makeDummyConfig(), e => window.accept(e), externalRevocations(coordinator))
  const { origin, sources, server } = await externalServer(t, ingress, metrics)
  const post = async (event: unknown) => (await fetch(origin + '/v2/events', { method: 'POST', body: JSON.stringify(event),
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' } })).status
  const first = deletion(v2Chat.eventId)
  for (const payload of [{}, { targetMessageId: 7 }, { targetMessageId: 'external:other::7' },
    { targetMessageId: 'x'.repeat(97) }, { ...first.payload, kind: 'gift' }])
    assert.equal(await post({ ...first, payload }), 400)
  assert.equal(await post({ ...first, roomId: 'elsewhere' }), 403)
  assert.equal(await post(v2Chat), 202)
  window.flush()
  assert.equal(coordinator.pendingCount, 1)
  assert.equal(await post(first), 202)
  assert.equal(coordinator.pendingCount, 0)
  assert.equal(ingress.hasPendingRevocations, true)
  const accepted = await sources()
  assert.equal(await post(deletion(v2Chat.eventId, 'other')), 202)
  assert.deepEqual(await sources(), accepted)
  assert.equal(await post(deletion('007')), 202)
  const second = await sources()
  callbacks[0]()
  assert.equal(await post(first), 200)
  assert.equal(await post(deletion('007')), 202)
  assert.deepEqual(await sources(), second)
  assert.equal(ingress.hasPendingRevocations, true)
  callbacks[1]()
  assert.equal(await post(deletion('007')), 200)
  assert.equal(ingress.hasPendingRevocations, false)
  assert.equal(callbacks.length, 2)
  assert.equal(metrics.counters.get('external.studio-a.accepted'), 3)
  assert.equal(metrics.counters.get('message.revoked'), 2)
  assert.equal(metrics.counters.has('sc.deleted'), false)
  assert.equal(context.getCounts().revokedCount, 2)
  assert.equal(await post({ ...v2Gift, eventId: v2Chat.eventId }), 202)
  window.flush()
  assert.equal(coordinator.pendingCount, 1)
  server.beginShutdown()
  assert.equal(await post(first), 503)
})

test('external V2 deletion reserves through reentry, isolates sources and leaves one SC slot', async t => {
  const nested: unknown[] = []
  let writes = 0
  const { coordinator, context, metrics } = await setupTurn(t, () => assert.fail(), {
    onDirty() {
      if (++writes === 50) nested.push(submit('49'), submit('extra'), submit('49', 'other'))
    },
  })
  const tokens = externalTokens('', JSON.stringify({ [binding.source]: 'a'.repeat(32), other: 'b'.repeat(32) }),
    JSON.stringify([binding.source, 'other'].map(source => ({ ...binding, source, grants: ['message.revoke.own'], maxPriority: 0 }))))
  const ingress = new ExternalEvents(tokens, makeDummyConfig(), () => assert.fail(), externalRevocations(coordinator))
  const submit = (id: string, source = binding.source) => ingress.submit(source, JSON.stringify({ ...deletion(id), source }))
  assert.equal(ingress.submit(binding.source, JSON.stringify(v2Chat)), 403)
  for (let i = 0; i < 50; i++) assert.equal(submit(String(i)), 202)
  assert.deepEqual(nested, ['pending', 429, 202])
  const { revokedCount, revokedLimit } = context.getCounts()
  context.revoke(Array.from({ length: revokedLimit - revokedCount - 2 }, (_, i) => 'sc-' + i))
  assert.equal(submit('last', 'other'), 202)
  assert.equal(submit('full'), 429)
  assert.equal(submit('full', 'other'), 503)
  assert.equal(submit('49'), 'pending')
  assert.equal(writes, 53)
  assert.equal(metrics.counters.get('message.revoked'), 52)
  assert.equal(coordinator.revokeEvents(['last-sc']).added.size, 1)
  assert.equal(context.getCounts().revokedCount, revokedLimit)
})

test('external V2 gifts require a separate grant, an allowed unit and sufficient priority', () => {
  const received: WorldEvent[] = []
  const open = (patch: object = {}) => new ExternalEvents(externalTokens('', JSON.stringify({ 'studio-a': 'a'.repeat(32) }),
    JSON.stringify([{ ...binding, grants: ['gift.publish'], paidUnits: ['bits'], maxPriority: 3, ...patch }])),
    makeDummyConfig(), event => received.push(event))
  const units = Array.from({ length: 16 }, (_, i) => 'unit-' + i)
  for (const paidUnits of [null, 'bits', ['Bits'], ['x '], [1], ['bits', 'bits'], [...units, 'extra']])
    assert.throws(() => open({ paidUnits }))
  open({ paidUnits: units })
  assert.throws(() => open({ grants: ['chat.publish'] }))
  assert.throws(() => open({ grants: ['gift.publish', 'gift.publish'] }))
  const submit = (ingress: ExternalEvents, body: unknown) => ingress.submit(binding.source, JSON.stringify(body))
  const limited = open({ maxPriority: 2 })
  assert.equal(submit(limited, v2Chat), 403)
  assert.equal(submit(limited, v2Gift), 403)
  for (const patch of [{ viewerId: '' }, { nickname: ' ' }, { giftName: '\u200b' }, { giftName: ' '.repeat(256) + 'a' },
    { giftId: '' }, { messageId: 9 }, { quantity: 0 }, { quantity: '1' }, { value: null }, { value: { amount: 1 } },
    { value: { unit: 'other', amount: -1 } }, { value: { unit: 'Bits', amount: 1 } },
    { value: { ...v2Gift.payload.value, extra: 1 } }, { paid: true }])
    assert.equal(submit(limited, { ...v2Gift, payload: { ...v2Gift.payload, ...patch } }), 400)
  assert.equal(received.length, 0)
  for (const value of [undefined, { unit: 'bits', amount: 0 }, { unit: 'points', amount: 3 }]) {
    const payload = { ...v2Gift.payload, value, giftName: '@主播 请问'.padEnd(256, 'a') }
    assert.equal(submit(open({ maxPriority: 0 }), { ...v2Gift, payload }), 202)
    assert.deepEqual(received.at(-1)?.tags, ['free_gift'])
    assert.equal(received.at(-1)?.gift?.name.length, 80)
  }
  assert.equal(submit(open({ paidUnits: undefined }), v2Gift), 202)
  assert.deepEqual(received.at(-1)?.tags, ['free_gift'])
})

test('external V2 gifts keep paidUnits scoped to each source', () => {
  const policy = { room: binding.room, grants: ['gift.publish'], maxPriority: 3 }
  const keys = JSON.stringify({ a: 'a'.repeat(32), b: 'b'.repeat(32) })
  const tokens = externalTokens('', keys, JSON.stringify([
    { ...policy, source: 'a', paidUnits: ['bits'] },
    { ...policy, source: 'b', paidUnits: ['points'] },
  ]))
  const received: WorldEvent[] = []
  const ingress = new ExternalEvents(tokens, makeDummyConfig(), e => received.push(e))
  for (const source of ['a', 'b']) for (const [eventId, unit] of [['g-9', 'bits'], ['g-10', 'points']]) {
    const payload = { ...v2Gift.payload, value: { unit, amount: 10 } }
    assert.equal(ingress.submit(source, JSON.stringify({ ...v2Gift, source, eventId, payload })), 202)
  }
  assert.deepEqual(received.map(e => [e.source, e.tags[0]]), [
    ['external:a', 'gift'], ['external:a', 'free_gift'],
    ['external:b', 'free_gift'], ['external:b', 'gift'],
  ])
})

test('external V2 gift literals cannot round into paid inputs or override HTTP refusal order', async t => {
  const received: WorldEvent[] = []
  const key = 'a'.repeat(32)
  const tokens = externalTokens('', JSON.stringify({ 'studio-a': key }), JSON.stringify([
    { ...binding, grants: ['chat.publish', 'gift.publish'], maxPriority: 3, paidUnits: ['bits'] },
  ]))
  const metrics = new Metrics()
  const { window, queue } = waitingWindow(metrics)
  t.after(() => window.close())
  const ingress = new ExternalEvents(tokens, makeDummyConfig(), e => { received.push(e); window.accept(e) })
  const { origin } = await externalServer(t, ingress, metrics)
  const post = async (body: string) => (await fetch(origin + '/v2/events', { method: 'POST', body,
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' } })).status
  const raw = JSON.stringify(v2Gift)
  const rounded = raw.replace('"amount":10', '"amount":0.99999999999999999')
  assert.equal(await post(rounded.replace(binding.room, 'other')), 403)
  assert.equal(await post(rounded.replace('"gift"', '"guard"')), 422)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    for (const n of ['0.99999999999999999', '1e2', '2.0', '-0', '-1e-400', '9007199254740991.1', '9007199254740992']) {
      assert.equal(await post(raw.replace('"amount":10', '"amount":' + n)), 400)
      assert.equal(await post(raw.replace('"quantity":2', '"quantity":' + n)), 400)
    }
    assert.equal(await post(raw), 202)
    assert.equal(await post(JSON.stringify({ ...v2Chat, eventId: 'g-9' })), 202)
    assert.equal(await post(raw), 429)
    assert.deepEqual(received[0], {
      source: 'external:studio-a', id: 'external:studio-a:v2:1e902c2213a07aad6083917fa4664de2e3a1b5ef6bdf8ad53ed202fcae7c0e0f',
      ts: 1, uid: 'external:studio-a:42', nickname: 'Alex', text: '送出 Star ×2', tags: ['gift'], intensity: 0.6,
      gift: { room: '123456', id: '0', name: 'Star', count: 2 },
    })
    assert.notEqual(received[0].id, received[1].id)
    assert.equal(received[0].uid, received[1].uid)
    window.flush()
    t.mock.timers.tick(100)
    assert.equal(await post(raw), 202)
    assert.equal(await post(raw.replace('g-9', 'g-10').replace('"quantity":2', '"quantity":3')), 202)
    window.flush()
    assert.equal(metrics.counters.get('drop.duplicate_id'), 1)
    assert.equal(queue.head?.selected.gift?.count, 5)
    queue.clear('operator')
    assert.deepEqual(queue.snapshot(null, false).recentPaid.map(p => [p.text, p.outcome]), [['送出 Star ×5', 'cancelled']])
  } finally { t.mock.timers.reset() }
})

test('external V2 rejects malformed UTF-8 before admission and leaves V1 decoding unchanged', async t => {
  const a = 'a'.repeat(40), b = 'b'.repeat(40)
  const tokens = externalTokens(JSON.stringify({ old: a }), JSON.stringify({ 'studio-a': b }), JSON.stringify([binding]))
  const received: string[] = []
  const ingress = new ExternalEvents(tokens, makeDummyConfig(), e => received.push(e.text))
  const { origin, sources, server } = await externalServer(t, ingress, new Metrics())
  const post = async (body: BodyInit, version = 2) =>
    (await fetch(origin + '/v' + version + '/events', { method: 'POST', body,
      headers: { authorization: 'Bearer ' + (version === 2 ? b : a), 'content-type': 'application/json; charset=utf-8' } })).status
  const payload = { viewerId: '42', nickname: 'Alex', text: 'café' }
  const json = JSON.stringify({ ...v2Chat, payload })
  const malformed = Buffer.from(json, 'latin1')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    assert.equal(await post(malformed), 400)
    assert.deepEqual((await sources()).map(r => r.lastRejected?.status), [undefined, 400])
    assert.deepEqual(received, [])
    assert.equal(await post(json), 202)
    assert.equal(await post(json.replace('é', '\ufffd')), 202)
    assert.equal(await post(malformed), 400)
  } finally { t.mock.timers.reset() }
  const legacy = { schemaVersion: 1, source: 'old', type: 'chat', ts: 1, payload: { ...payload, messageId: 'm' } }
  assert.equal(await post(Buffer.from(JSON.stringify(legacy), 'latin1'), 1), 202)
  assert.deepEqual(received, ['café', 'caf\ufffd', 'caf\ufffd'])
  server.beginShutdown()
  assert.equal(await post(malformed), 503)
  assert.equal(await post(Buffer.alloc(65537, 0xff)), 413)
})

test('external event input binds tokens to sources, only accepts normalized chat, and cannot access operator APIs', async t => {
  const received: WorldEvent[] = []
  const token = 'a'.repeat(40)
  const other = 'b'.repeat(40)
  assert.throws(() => externalTokens(JSON.stringify({ one: token, two: token })))
  assert.throws(() => externalTokens(JSON.stringify({ 'Bad:Id': token })))
  assert.throws(() => externalTokens('{"one":"short"}'))
  assert.deepEqual(sanitizeChildEnv({
    Vtuber_Event_Tokens: token, Vtuber_Plugin_Data_Dir: 'old', Blc_Token: 'fixture', SAME: 'ok',
    TWITCH_ACCESS_TOKEN: 'fixture', CueTori_Event_Token: 'fixture', CUETORI_PORT: '8787',
  }), { SAME: 'ok', CUETORI_PORT: '8787' })
  const config = makeDummyConfig()
  const metrics = new Metrics()
  const window = observedWindow(metrics, () => {}, () => false)
  t.after(() => window.close())
  const ingress = new ExternalEvents(externalTokens(JSON.stringify({ one: token, two: other })),
    config, e => { received.push(e); window.accept(e) })
  const { server, origin, sessionToken, diagnostics, sources } = await externalServer(t, ingress, metrics)
  assert.equal((await fetch(origin + '/v2/events')).status, 404)
  const endpoint = origin + '/v1/events'
  const payload = { messageId: 'm1', viewerId: 'v1', nickname: ' Name ', text: '  Ａ  ＠主播  ' }
  const started = Date.now()
  const data = { schemaVersion: 1, source: 'one', type: 'chat', ts: 1, payload }
  const post = async (body: unknown, key = token, mime = 'application/json') => (await fetch(endpoint, {
    method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': mime },
    body: JSON.stringify(body),
  })).status
  assert.equal((await fetch(diagnostics, { headers: { authorization: 'Bearer ' + token } })).status, 403)
  assert.equal((await fetch(endpoint)).status, 405)
  assert.equal(await post(data, sessionToken), 403)
  assert.equal((await fetch(origin + '/plugins', { headers: { authorization: 'Bearer ' + token } })).status, 403)
  assert.deepEqual(await sources(), ['one', 'two'].map(source => ({ source, lastAcceptedAt: null, lastRejected: null })))
  assert.equal(await post(data, token, 'text/plain'), 415)
  assert.equal(await post(data, other), 403)
  const [one, two] = await sources()
  assert.equal(one.lastRejected?.status, 415)
  assert.equal(two.lastRejected?.status, 403)
  assert.equal(await post({ ...data, schemaVersion: 2 }), 400)
  assert.equal(await post({ ...data, source: undefined, other: 'one' }), 400)
  assert.equal(await post({ ...data, type: undefined, other: 'chat' }), 400)
  assert.equal(await post({ ...data, payload: { ...payload, tags: ['sc'] } }), 400)
  assert.equal(await post({ ...data, type: 'speak' }), 422)
  assert.equal(await post({ ...data, type: 'sc' }), 422)
  assert.equal(await post({ ...data, type: 'gift', payload: v2Gift.payload }), 422)
  assert.equal(await post({ ...data, payload: { ...payload, text: ' '.repeat(65536) } }), 413)
  assert.equal(received.length, 0)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  assert.equal(await post(data), 202)
  assert.deepEqual(received, [{
    source: 'external:one', id: 'external:one::m1', uid: 'external:one:v1', nickname: 'Name',
    text: 'A @主播', tags: ['chat', 'mention'], ts: data.ts, intensity: 0.2,
  }])
  assert.ok(isRecognizedViewer(received[0].uid!))
  const second = { ...data, source: 'two' }
  assert.equal(await post(second, other), 202)
  assert.equal(received[1].uid, 'external:two:v1')
  assert.equal(received[1].id, 'external:two::m1')
  assert.equal(metrics.counters.get('drop.duplicate_id'), undefined)
  config.room = '98765'
  assert.equal(await post(data), 202)
  assert.equal(await post({ ...second, payload: { ...payload, text: '另一条' } }, other), 202)
  assert.deepEqual(received.slice(2).map(e => [e.uid, e.id]), received.slice(0, 2).map(e => [e.uid, e.id]))
  const next = { ...data, payload: { ...payload, messageId: 'm2', text: 'next chat' } }
  const beforeLimit = await sources()
  assert.equal(await post(next), 429)
  const limited = await sources()
  assert.ok(beforeLimit[0].lastAcceptedAt! >= started && beforeLimit[0].lastAcceptedAt! <= Date.now())
  assert.equal(limited[0].lastAcceptedAt, beforeLimit[0].lastAcceptedAt)
  assert.equal(limited[0].lastRejected?.status, 429)
  assert.deepEqual(limited[1], beforeLimit[1])
  assert.equal(await post({ ...data, payload: { ...payload, text: ' ' } }), 400)
  assert.equal(await post({ ...data, type: 'sc' }), 422)
  assert.equal(await post(data, other), 403)
  assert.equal(metrics.counters.get('drop.duplicate_id'), 2)
  assert.equal(metrics.counters.get('external.one.accepted'), 2)
  assert.equal(metrics.counters.get('external.one.limited'), 1)
  assert.equal(metrics.counters.get('external.two.accepted'), 2)
  assert.equal(metrics.counters.has('external.two.limited'), false)
  assert.equal(received.length, 4)
  t.mock.timers.tick(100)
  assert.equal(await post(next), 202)
  assert.equal(received[4].id, 'external:one::m2')
  assert.equal((await sources())[0].lastRejected?.status, 422)
  assert.equal(metrics.counters.get('drop.duplicate_id'), 2)
  t.mock.timers.reset()
  server.beginShutdown()
  assert.equal(await post(data), 503)
  assert.equal((await sources())[0].lastRejected?.status, 503)
  assert.equal(received.length, 5)
})

const twitchEnv = {
  TWITCH_CLIENT_ID: 'client', TWITCH_READER_ID: '21', TWITCH_BROADCASTER_ID: '42',
  TWITCH_ACCESS_TOKEN: 'fixture', CUETORI_EVENT_TOKEN: 'L'.repeat(40),
}
const validated = { client_id: 'client', user_id: '21', scopes: ['user:read:chat'], expires_in: 3600 }

test('Twitch CLI checks configuration when launched through a directory junction', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cuetori-twitch-'))
  const cwd = join(dir, 'source')
  t.after(async () => { await rm(cwd, { force: true }); await rmdir(dir) })
  try {
    await symlink(process.cwd(), cwd, 'junction')
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    return t.skip('Windows denied fixture junction creation')
  }
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'tools/twitch/main.ts'], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 5000,
    env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, TSX_DISABLE_CACHE: '1' },
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /invalid configuration/)
})

test('Twitch refuses an unbound reader before opening EventSub', async () => {
  const { readSettings, runChat } = await import('../tools/twitch/main')
  const config = readSettings(twitchEnv)
  assert.throws(() => readSettings({ ...twitchEnv, TWITCH_ACCESS_TOKEN: twitchEnv.CUETORI_EVENT_TOKEN }))
  for (const patch of [{ client_id: 'other' }, { user_id: '22' }, { scopes: [] }, { expires_in: 0 }]) {
    let opened = false
    await assert.rejects(runChat(config, new AbortController().signal, () => {}, {
      fetch: async () => Response.json({ ...validated, ...patch }),
      open: () => { opened = true; throw Error('unexpected connection') },
    }), /authorization/)
    assert.equal(opened, false)
  }
})

test('Twitch keeps refusal and rate limit decisions when the error body fails', async () => {
  const { validate, readSettings, Refused, RateLimited } = await import('../tools/twitch/api')
  for (const status of [400, 401, 403, 429]) {
    const reset = Math.ceil(Date.now() / 1000) + 60
    const body = new ReadableStream({ start(controller) { controller.error(Error('lost body')) } })
    const response = new Response(body, { status, headers: { 'Ratelimit-Reset': String(reset) } })
    await assert.rejects(validate(readSettings(twitchEnv), async () => response, new AbortController().signal),
      error => status === 429 ? error instanceof RateLimited && error.waitMs > 50_000 :
        error instanceof Refused && error.message === 'Twitch HTTP ' + status)
  }
})

test('Twitch measures 429 from the response Date and falls back to the local clock', async t => {
  const { validate, readSettings, RateLimited } = await import('../tools/twitch/api')
  const local = Date.UTC(2026, 0, 1)
  t.mock.method(Date, 'now', () => local)
  for (const [base, date] of [
    [local - 55_000, new Date(local - 55_000).toUTCString()],
    [local + 1_800_000, new Date(local + 1_800_000).toUTCString()],
    [local, undefined], [local, 'invalid'],
  ] as const) {
    const headers = new Headers({ 'Ratelimit-Reset': String(base / 1000 + 60) })
    if (date) headers.set('Date', date)
    const limited = async () => new Response(null, { status: 429, headers })
    await assert.rejects(validate(readSettings(twitchEnv), limited, t.signal),
      error => error instanceof RateLimited && error.waitMs === 60_000)
  }
})

async function twitchSockets(t: TestContext) {
  const { WebSocket, WebSocketServer } = await import('ws')
  const sockets = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(sockets, 'listening')
  t.after(() => { for (const socket of sockets.clients) socket.terminate(); sockets.close() })
  const address = sockets.address()
  assert.ok(address && typeof address !== 'string')
  return { sockets, open: () => new WebSocket('ws://127.0.0.1:' + address.port) }
}

test('Twitch rebuilds a rejected subscription once using a fresh validated session', { timeout: 5000 }, async t => {
  const { readSettings, runChat } = await import('../tools/twitch/main')
  const { sockets, open } = await twitchSockets(t)
  const calls: string[] = []
  let session = 0
  sockets.on('connection', socket => socket.send(JSON.stringify({ metadata: { message_type: 'session_welcome' },
    payload: { session: { id: 's' + ++session, status: 'connected', keepalive_timeout_seconds: 10 } } })))
  await assert.rejects(runChat(readSettings(twitchEnv), t.signal, () => {}, {
    open,
    fetch: async (url, init) => {
      if (String(url).endsWith('/validate')) {
        calls.push('validate')
        return Response.json(validated)
      }
      calls.push(JSON.parse(String(init?.body)).transport.session_id)
      return new Response(null, { status: 400 })
    },
  }), /Twitch HTTP 400/)
  assert.deepEqual(calls, ['validate', 's1', 'validate', 's2'])
})

test('Twitch migrates one subscription and delivers ordinary chat once through V1', { timeout: 8000 }, async t => {
  const { readSettings, runChat } = await import('../tools/twitch/main')
  const { sockets, open } = await twitchSockets(t)
  const received: WorldEvent[] = []
  const ingress = new ExternalEvents(externalTokens(JSON.stringify({ 'twitch-42': twitchEnv.CUETORI_EVENT_TOKEN })),
    makeDummyConfig(), event => received.push(event))
  const server = new StandaloneWSServer({ settings: baseSettings, token: 'boot', metrics: new Metrics(),
    onCommand: async () => {}, voices: [], modelUrl: '', externalEvents: ingress })
  await server.listen(0)
  t.after(() => server.close())
  const config = readSettings({ ...twitchEnv, CUETORI_PORT: String(server.boundPort) })
  const type = 'channel.chat.message'
  const sub = (session_id: string) => ({
    id: 'sub', type, version: '1', status: 'enabled', condition: { broadcaster_user_id: '42', user_id: '21' },
    transport: { method: 'websocket', session_id },
  })
  const welcome = (id: string) => JSON.stringify({ metadata: { message_type: 'session_welcome' },
    payload: { session: { id, status: 'connected', keepalive_timeout_seconds: 10 } } })
  const chat = (session: string, id: string, notice: string, patch = {}, timestamp = '2026-01-01T00:00:00.123456789Z') => JSON.stringify({
    metadata: { message_type: 'notification', subscription_type: type, subscription_version: '1',
      message_id: notice, message_timestamp: timestamp },
    payload: { subscription: sub(session), event: { broadcaster_user_id: '42', chatter_user_id: '33',
      chatter_user_name: 'Viewer', message_type: 'text', message_id: id, message: { text: 'hello' }, ...patch } },
  })
  const abort = new AbortController()
  let subscribed = 0
  const opened: string[] = []
  const reports = new EventEmitter()
  const first = once(sockets, 'connection')
  const task = runChat(config, abort.signal, code => reports.emit(code), {
    open: url => { opened.push(url); return open() },
    fetch: async (url, init) => {
      if (String(url).endsWith('/validate')) return Response.json(validated)
      subscribed++
      const { id, status, ...body } = sub('one')
      assert.deepEqual(JSON.parse(String(init?.body)), body)
      return Response.json({ data: [sub('one')] }, { status: 202 })
    },
  })
  t.after(async () => { abort.abort(); await task })
  const [old] = await first
  const ready = once(reports, 'subscribed')
  old.send(welcome('one'))
  await ready
  const next = 'wss://eventsub.wss.twitch.tv/ws?reconnect=fixture'
  const reconnect = JSON.stringify({ metadata: { message_type: 'session_reconnect' },
    payload: { session: { id: 'one', status: 'reconnecting', reconnect_url: next } } })
  const failed = once(sockets, 'connection')
  old.send(reconnect)
  const [candidate] = await failed
  const retained = once(reports, 'migration_failed')
  candidate.terminate()
  await retained
  const migrated = once(sockets, 'connection')
  old.send(reconnect)
  const [fresh] = await migrated
  for (const [i, patch] of [{ chatter_user_id: '21' }, { broadcaster_user_id: '41' }, { cheer: { bits: 10 } },
    { message: { text: 'Cheer1', fragments: [{ type: 'cheermote' }] } },
    { channel_points_custom_reward_id: 'reward' }, { source_broadcaster_user_id: '43' },
    { message_type: 'channel_points_highlighted' }].entries()) old.send(chat('one', 'bad' + i, 'bad' + i, patch))
  const accepted = once(reports, 'accepted')
  old.send(chat('one', 'leap', 'leap', {}, '2026-02-29T00:00:00Z'))
  old.send(chat('one', 'hour', 'hour', {}, '2026-03-01T24:00:00Z'))
  old.send(chat('one', 'original', 'first'))
  await accepted
  const retired = once(old, 'close')
  fresh.send(welcome('two'))
  await retired
  const delivered = once(reports, 'accepted')
  fresh.send(chat('two', 'original', 'other'))
  fresh.send(chat('two', 'different', 'first'))
  fresh.send(chat('two', 'second', 'last'))
  await delivered
  assert.deepEqual(opened, ['wss://eventsub.wss.twitch.tv/ws', next, next])
  assert.equal(subscribed, 1)
  assert.deepEqual(received.map(e => e.id), ['external:twitch-42::original', 'external:twitch-42::second'])
  assert.equal(received[0].uid, 'external:twitch-42:33')
  assert.equal(received[0].ts, Date.parse('2026-01-01T00:00:00.123Z'))
})

test('Twitch retries explicit local refusal once and never replays an unknown delivery', { timeout: 5000 }, async t => {
  const { readSettings } = await import('../tools/twitch/main')
  const { Delivery } = await import('../tools/twitch/delivery')
  const { loopback } = await import('./fixtures/http')
  const bodies: string[] = []
  const ports = new Set<number>()
  const port = await loopback(t, (req, res) => {
    ports.add(req.socket.remotePort!)
    let body = ''
    req.on('data', part => { body += part })
    req.on('end', () => {
      bodies.push(body)
      if (bodies.length === 3) res.destroy()
      else if (bodies.length === 4) res.writeHead(101, { Connection: 'Upgrade', Upgrade: 'websocket' }).end()
      else res.writeHead(bodies.length === 1 ? 429 : 202).end('read the full response')
    })
  })
  const events = new EventEmitter()
  const settings = readSettings({ ...twitchEnv, CUETORI_PORT: String(port) })
  const delivery = new Delivery(settings, new Set(), code => events.emit(code), () => true)
  t.after(() => delivery.close())
  const send = (messageId: string, notice: string) => delivery.accept({
    notice, received: performance.now(), ts: 1, payload: { messageId, viewerId: '33', nickname: 'Viewer', text: 'hi' },
  })
  const unknown = once(events, 'unknown')
  send('first', 'a')
  send('second', 'b')
  await unknown
  const duplicate = once(events, 'duplicate')
  send('second', 'c')
  await duplicate
  assert.equal(bodies.length, 3)
  assert.equal(bodies[0], bodies[1])
  assert.equal(ports.size, 1)

  const closed = once(events, 'unknown')
  const next = once(events, 'accepted')
  send('upgrade', 'd')
  send('next', 'e')
  await Promise.all([closed, next])
  assert.deepEqual(bodies.slice(3).map(body => JSON.parse(body).payload.messageId), ['upgrade', 'next'])
})

function externalChat(source: string, id: number, viewer = id) {
  return JSON.stringify({ schemaVersion: 1, source, type: 'chat', ts: id + 1,
    payload: { messageId: String(id), viewerId: String(viewer), nickname: 'viewer', text: 'chat' } })
}

test('external V2 chat and gifts share one admission budget with V1 and do not enable V1 alone', async t => {
  const policies = JSON.stringify(['c', 'd'].map(source => ({
    ...binding, source, grants: ['chat.publish', 'gift.publish'], maxPriority: 3, paidUnits: ['bits'],
  })))
  const keys = JSON.stringify({ c: 'c'.repeat(32), d: 'd'.repeat(32) })
  const received: WorldEvent[] = []
  const open = (v1: string) => externalServer(t, new ExternalEvents(externalTokens(v1, keys, policies),
    makeDummyConfig(), e => received.push(e)), new Metrics())
  const only = await open('')
  assert.equal((await fetch(only.origin + '/v1/events')).status, 404)
  const { origin } = await open(JSON.stringify({ a: 'a'.repeat(32), b: 'b'.repeat(32) }))
  const send = async (source: string, i: number, credential = source) => {
    const v1 = source === 'a' || source === 'b'
    const input = i % 2 ? v2Gift : v2Chat
    return (await fetch(origin + (v1 ? '/v1/events' : '/v2/events'), { method: 'POST',
      headers: { authorization: 'Bearer ' + credential.repeat(32), 'content-type': 'application/json' },
      body: v1 ? externalChat(source, i) : JSON.stringify({ ...input, source, eventId: String(i),
        payload: { ...input.payload, viewerId: String(i) } }),
    })).status
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    assert.equal(await send('c', 0, 'd'), 403) // Same room and grants, different authenticated source.
    for (let i = 0; i < 8; i++) for (const source of 'acbd')
      assert.equal(await send(source, i), i < 4 ? 202 : 429)
    assert.equal(received.length, 16)
    assert.equal(received.filter(e => e.tags[0] === 'gift').length, 4)
    t.mock.timers.tick(99)
    assert.equal(await send('d', 7), 429)
    t.mock.timers.tick(1)
    assert.equal(await send('d', 7), 202)
  } finally { t.mock.timers.reset() }
})

test('external bursts share a ceiling and release individual slots without renewing on rejection', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const received: string[] = []
  const ingress = new ExternalEvents(externalTokens(JSON.stringify({ a: 'a'.repeat(32), b: 'b'.repeat(32), c: 'c'.repeat(32) })),
    makeDummyConfig(), event => received.push(event.id))
  const send = (source: string, id: number) => ingress.submit(source, externalChat(source, id))
  assert.equal(send('a', 0), 202)
  t.mock.timers.tick(50)
  for (let i = 1; i < 8; i++) assert.equal(send('a', i), 202)
  assert.equal(send('a', 8), 429)
  for (let i = 0; i < 8; i++) assert.equal(send('b', i), 202)
  assert.equal(send('c', 0), 429)
  t.mock.timers.tick(49)
  assert.equal(send('a', 8), 429)
  assert.equal(received.length, 16)
  t.mock.timers.tick(1)
  assert.equal(send('a', 8), 202)
  assert.equal(send('c', 0), 429)
  assert.equal(received.at(-1), 'external:a::8')
  t.mock.timers.tick(50)
  assert.equal(send('c', 0), 202)
})

test('external admission covers synchronous reentry and releases on a failed handoff', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let calls = 0
  const ingress = new ExternalEvents(externalTokens(JSON.stringify({ a: 'a'.repeat(32) })), makeDummyConfig(), () => {
    if (++calls !== 1) return
    assert.equal(ingress.submit('a', externalChat('a', 2, 1)), 202)
    assert.equal(ingress.submit('a', externalChat('a', 3, 1)), 429)
    throw Error('handoff failed')
  })
  assert.throws(() => ingress.submit('a', externalChat('a', 1)), /handoff failed/)
  assert.equal(ingress.submit('a', externalChat('a', 3, 1)), 429)
  t.mock.timers.tick(100)
  assert.equal(ingress.submit('a', externalChat('a', 3, 1)), 202)
  assert.equal(ingress.submit('a', externalChat('a', 4, 1)), 202)
  assert.equal(calls, 4)
})

test('explicit wiki lookup scans titles inside the original phrase without loosening automatic matching', async () => {
  const lookup = buildLookup(JSON.parse(await readFile('plugins/meme-wiki/entries.json', 'utf8')))
  for (const title of ['真香', '好活', '红温', '行波管', '你是懂的']) {
    for (const phrase of [title + '怎么接', '请问：“' + title + '”是什么梗', '《【『「(' + title + ')」』】》']) {
      assert.equal(lookup(phrase, true)[0]?.title, title, phrase)
    }
  }
  for (const input of ['“真香”', '"真香"', "‘真香’", "'真香'", '（真香）', '【真香】', '《真香》'])
    assert.equal(lookup(input)[0]?.title, '真香')
  assert.deepEqual(lookup('「行波管」'), [])
  assert.deepEqual(lookup('行波管的增益和频率'), [])
  assert.deepEqual(lookup('这顿饭真香'), [])
  assert.deepEqual(lookup('notyyds2', true), [])
  const a = { title: '月饼', meaning: 'a', example: 'a', aliases: ['点心'] }
  const b = { ...a, title: '甜品', aliases: ['「月饼」'] }
  assert.throws(() => buildLookup([a, b]), /别名冲突/)
  assert.throws(() => buildLookup([b, a]), /别名冲突/)
})

for (const envelope of ['message', 'delta', 'sequential']) test('unindexed ' + envelope + ' calls retain IDs, empty arguments apply only to no-arg tools', async () => {
  const seen: unknown[] = []
  const { round, complete } = toolSelection([
    { name: 'wiki__ping', description: 'ping', parameters: {}, async invoke(args) { seen.push(args); return 'ok' } },
    { name: 'wiki__lookup', description: 'lookup', parameters: { query: { type: 'string', description: 'term' } },
      async invoke(args) { seen.push(args); return 'hit' } },
  ])
  const calls = [
    { id: 'one', type: 'function', function: { name: 'wiki__ping', arguments: '' } },
    { id: 'two', type: 'function', function: { name: 'wiki__lookup', arguments: '{"query":"真香"}' } },
    { id: 'three', type: 'function', function: { name: 'wiki__lookup', arguments: '' } },
  ]
  if (envelope === 'sequential') {
    for (const call of calls) round.observe([call])
  } else observeChatTools({ choices: [{ [envelope]: { tool_calls: calls } }] }, true, round)
  const [assistant, ...results] = await complete(new AbortController().signal)
  assert.ok('tool_calls' in assistant)
  assert.equal(assistant.tool_calls[0].function.arguments, '{}')
  assert.deepEqual(seen, [{}, { query: '真香' }])
  assert.deepEqual(results.map(m => m.role === 'tool' && [m.tool_call_id, JSON.parse(m.content)]), [
    ['one', { untrustedPluginData: 'ok' }], ['two', { untrustedPluginData: 'hit' }], ['three', { error: 'invalid_call' }],
  ])
})

test('sparse tool continuations require an index or matching ID before any call runs', async () => {
  const queries: string[] = []
  const signal = new AbortController().signal
  for (const withIds of [false, true]) {
    const { round, complete } = toolSelection([{
      name: 'wiki__lookup', description: 'lookup', parameters: { query: { type: 'string', description: 'term' } },
      async invoke(args) { queries.push(String(args.query)); return 'ok' },
    }])
    const observe = (parts: object[]) => round.observe(parts)
    observe([0, 1, 2].map(index => ({
      index, id: 'id' + index, function: { name: 'wiki__lookup', arguments: '{"query":"' + index },
    })))
    observe([2, 1].map(n => ({ ...(withIds && { id: 'id' + n }), function: { arguments: '-' + n + '"}' } })))
    observe([{ index: 0, function: { arguments: '-0"}' } }])
    if (!withIds) {
      await assert.rejects(complete(signal), /invalid tool call stream/)
      assert.deepEqual(queries, [])
    } else {
      await complete(signal)
      assert.deepEqual(queries, ['0-0', '1-1', '2-2'])
    }
  }
})

test('tool fragments only report progress when the call advances', () => {
  const round = new ToolRound([])
  const observe = (part: object) => round.observe([part])
  assert.equal(observe({ id: 'first', function: { name: 'wiki__lookup' } }), true)
  assert.equal(observe({ id: 'first', function: { arguments: '' } }), false)
  assert.equal(observe({ function: { arguments: '{"query":' } }), true)
  assert.equal(observe({ function: { arguments: '"行波管"}' } }), true)
})
