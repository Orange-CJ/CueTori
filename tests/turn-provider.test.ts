import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import childProcess, { ChildProcess, type SpawnOptions } from 'node:child_process'
import { mkdir, readFile, rmdir, stat, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { type ServerResponse } from 'node:http'
import { budgetMs, initial, timing } from '../contracts/index'
import { parseRetryAfterMs } from '../server/retryAfter'
import { Astra, astraOptions, astraProcess, gameRoute } from '../server/Astra'
import { loadAstraControl } from '../server/AstraControl'
import { WorkerProcess } from '../server/WorkerProcess'
import { fixtureDir } from './fixtures/workspace'
import { makeEvent } from './fixtures'
import { writeDelta, finishStream } from './fixtures/sse'
import { firstSentence, secondSentence, setupTurn } from './fixtures/turn'

test('a provider notification cannot replay a rate-limited interruption on a usable route', async t => {
  let now = 100_000, ready = false
  const turn = await setupTurn(t, (req, res) => { req.resume(); writeDelta(res, firstSentence); finishStream(res) }, {
    replyProvider: {
      firstClauseChars: 7, get ready() { return ready }, recover: () => Infinity, invalidate() {},
      async *stream() { yield { type: 'unavailable' } },
    },
  })
  t.mock.method(performance, 'now', () => now)
  const { coordinator, window } = turn
  const send = (uid: string, tag: 'chat' | 'sc') => {
    window.accept(makeEvent({ uid, text: uid, tags: [tag] }))
    window.flush()
  }
  send('first', 'chat')
  send('paid', 'sc')
  await coordinator.waitForActiveTurn()
  await coordinator.waitForActiveTurn()
  assert.equal(turn.deviceCalls.filter(call => call === 'cutoff').length, 1)
  now += 6000
  send('current', 'chat')
  now += 1850
  send('waiting', 'sc')
  assert.equal(turn.metrics.counters.get('priority.interrupt_rate_limited'), 1)
  now += 180
  coordinator.providerChanged()
  ready = true
  coordinator.providerChanged()
  await coordinator.waitForActiveTurn()
  await coordinator.waitForActiveTurn()
  assert.equal(turn.deviceCalls.filter(call => call === 'cutoff').length, 1)
  assert.deepEqual(turn.context.getMemorySnapshot().pairs.map(p => p.kind), ['sc', 'chat', 'sc'])
})

for (const phase of ['before text', 'after text', 'after tail', 'after done']) {
  test('only one fallback before provider output: ' + phase, async t => {
    let closed = false, resumed = false
    const requests: string[] = []
    const turn = await setupTurn(t, (req, res) => {
      assert.ok(closed)
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        const { messages, tools } = JSON.parse(body)
        assert.equal(tools, undefined)
        requests.push(JSON.parse(messages.at(-1).content).selected.text)
        writeDelta(res, firstSentence)
        finishStream(res)
      })
    }, {
      thinking: 'disabled',
      plugins: { references: async () => [], modelTools: () => assert.fail('unexpected tool grant') },
      replyProvider: {
        ready: true, firstClauseChars: 7, recover: () => Infinity, invalidate() {},
        async *stream(prompt, _selected, _signal, _progress, tail) {
          try {
            if (phase === 'before text') prompt.at(-1)!.content = 'replacement'
            if (phase === 'after text' || phase === 'after done') yield { type: 'text', delta: firstSentence }
            if (phase === 'after tail') tail('stop')
            if (phase === 'after done') yield { type: 'done', finishReason: 'stop' }
            else yield { type: 'unavailable' }
            resumed = true
          } finally { closed = true }
        },
      },
    })
    const result = await turn.start(makeEvent({ text: '原始问题' }))
    await turn.coordinator.waitForActiveTurn()
    assert.equal(closed, true)
    assert.equal(resumed, false)
    assert.equal(result.ok, phase === 'before text' || phase === 'after done')
    assert.deepEqual(requests, phase === 'before text' ? ['原始问题'] : [])
    assert.equal(turn.deviceCalls.filter(c => c === 'speak_done').length, 1)
  })
}

test('Astra routes chat, current game UI and changes separately', () => {
  assert.deepEqual(['午饭吃什么', '刚才说的暗号呢', '右上角有多少金币', 'ＮＰＣ 在哪', '画面有什么变化'].map(text => gameRoute(text)),
    [0, 0, 1, 1, 2])
  assert.deepEqual(['我在跑步机上看直播', '背包拉链坏了找店家换吗', '我家猫叫金币', '带薪摸鱼被抓了'].map(text => gameRoute(text)),
    [0, 0, 0, 0])
  assert.deepEqual(['这条鱼能卖多少钱', '这块地种什么最赚钱', '我又钓上来什么了', '背包里有啥', '刚刚那条鱼怎么跑了'].map(text => gameRoute(text)),
    [1, 1, 1, 1, 2])
})

test('SC routing and long-question thinking use the same body as the prompt', async t => {
  const seen: unknown[] = []
  const turn = await setupTurn(t, () => assert.fail('unexpected HTTP'), {
    thinking: 'disabled',
    replyProvider: {
      firstClauseChars: 7, ready: true, recover: () => Infinity, invalidate() {},
      async *stream(prompt, selected) {
        const { text, price } = JSON.parse(prompt.at(-1)!.content).selected
        seen.push([text, price, selected, gameRoute(selected!, ['30'])])
        yield { type: 'text', delta: firstSentence }
        yield { type: 'done', finishReason: 'stop' }
      },
    },
  })
  turn.coordinator.currentSettings.longQuestionLow = true
  const assemble = t.mock.method(turn.context, 'assemble')
  const bodies = ['为什么' + '啊'.repeat(67), '为什么' + '啊'.repeat(77)]
  for (const [i, text] of bodies.entries()) {
    await turn.start(makeEvent({ id: 'sc-' + i, uid: String(i + 1), tags: ['sc'],
      text: '醒目留言(¥30):' + text, paidMessage: { text, price: 30 } }))
    await turn.coordinator.waitForActiveTurn()
  }
  assert.deepEqual(assemble.mock.calls.map(call => call.arguments[2].thinking), ['disabled', 'low'])
  assert.deepEqual(seen, bodies.map(body => [body, 30, body, 0]))
})

test('Astra requires opt-in, an explicit model and literal game keywords', async t => {
  const env = { VTUBER_ASTRA_HOME: await fixtureDir(t), VTUBER_ASTRA_MODEL: 'fixture-vision',
    VTUBER_ASTRA_KEYWORDS: ' 星海，ＭＯＯＮ, a+b, ' }
  assert.equal(astraOptions(env), undefined)
  const opts = astraOptions({ ...env, VTUBER_ASTRA_ENABLED: '1' })!
  assert.equal(opts.model, 'fixture-vision')
  assert.equal(gameRoute('星海怎么样'), 0)
  assert.deepEqual(['星海怎么样', 'Moon', 'a+b', 'aaab', '画面里金币从多少变到多少'].map(s =>
    gameRoute(s, opts.keywords)), [1, 1, 1, 0, 2])
})

test('Astra rejects relative, active, nested and configured homes before spawning', async t => {
  const active = await fixtureDir(t), other = await fixtureDir(t)
  const nested = join(active, 'child')
  await mkdir(nested)
  await writeFile(join(other, 'config.toml'), '')
  const previous = process.env.CODEX_HOME
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
  })
  process.env.CODEX_HOME = active
  const start = t.mock.method(WorkerProcess.prototype, 'start', () => { throw Error('unexpected spawn') })
  for (const home of ['.', active, nested, other, join(active, 'missing')]) {
    const metrics: string[] = []
    await new Astra({ home, model: 'fixture-vision', keywords: [] }, async () => null, key => metrics.push(key)).warm('host')
    assert.deepEqual(metrics, ['astra.unavailable'])
  }
  assert.equal(start.mock.callCount(), 0)
})

function useCliPath(t: TestContext, path: string) {
  const previous = process.env.PATH
  process.env.PATH = path
  t.after(() => {
    if (previous === undefined) delete process.env.PATH
    else process.env.PATH = previous
  })
}

test('Astra finds the native Windows npm binary without executing the shim and prefers a direct exe', async t => {
  const home = await fixtureDir(t), npm = await fixtureDir(t, 'npm path '), native = await fixtureDir(t)
  useCliPath(t, ['.', '"' + npm + '"', native].join(delimiter))
  const scope = join(npm, 'node_modules', '@openai')
  const pkg = 'codex-win32-' + process.arch
  const target = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc'
  await writeFile(join(npm, 'codex.cmd'), 'not a launcher')
  for (const root of [join(scope, pkg), join(scope, 'codex', 'node_modules', '@openai', pkg)]) {
    const bin = join(root, 'vendor', target, 'bin')
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, 'codex.exe'), '')
    assert.equal(astraProcess(home).executable, join(bin, 'codex.exe'))
  }
  await writeFile(join(native, 'codex.exe'), '')
  assert.equal(astraProcess(home).executable, join(native, 'codex.exe'))
})

test('Astra browser login isolates credentials, serializes attempts and never starts a model', async t => {
  const runtime = await fixtureDir(t), local = await fixtureDir(t)
  const signal = new AbortController()
  const publish = t.mock.fn()
  const launch = t.mock.method(childProcess, 'spawn', () => new ChildProcess())
  const home = join(local, 'vtuber-astra')
  const env = { LOCALAPPDATA: local }
  const control = await loadAstraControl(runtime, true, env, { signal: signal.signal, publish })
  const login = () => control.control({ action: 'login', requestId: 'auth', revision: 0 }, undefined, '', false)
  useCliPath(t, local)
  await writeFile(join(local, 'codex.cmd'), 'never execute this shim')
  assert.equal((await login()).ok, false)
  assert.equal(launch.mock.callCount(), 0)
  await assert.rejects(stat(home), { code: 'ENOENT' })
  const cli = join(local, 'codex.exe')
  await writeFile(cli, '')
  assert.equal(control.status().login, 'missing')
  assert.equal((await login()).ok, true)
  assert.equal(control.status().login, 'waiting')
  assert.equal((await login()).ok, false)
  assert.equal(launch.mock.callCount(), 1)
  const first = launch.mock.calls[0]
  const [exe, args, options] = first.arguments as unknown as [string, string[], SpawnOptions]
  assert.equal(exe, cli)
  assert.equal(args.at(-1), 'login')
  assert.ok(args.includes('cli_auth_credentials_store="file"'))
  assert.equal(options.env?.CODEX_HOME, home)
  assert.equal(options.env?.OPENAI_API_KEY, undefined)
  assert.equal(options.stdio, 'ignore')
  assert.equal(options.signal, signal.signal)
  assert.equal(options.timeout, 240000)
  first.result!.emit('close', 1)
  assert.equal(control.status().login, 'failed')
  assert.equal((await login()).ok, true)
  const failed = launch.mock.calls[1].result!
  failed.emit('error', new Error('ENOENT'))
  assert.equal(control.status().login, 'failed')
  assert.equal(publish.mock.callCount(), 2)
  assert.equal((await login()).ok, true)
  failed.emit('close', -1)
  assert.equal(control.status().login, 'waiting')
  assert.equal(publish.mock.callCount(), 2)
  await writeFile(join(home, 'auth.json'), '{}')
  launch.mock.calls[2].result!.emit('close', 0)
  assert.equal(publish.mock.callCount(), 3)
  assert.equal(control.status().login, 'success')
  assert.equal(control.status().enabled, false)
  assert.equal(control.config, undefined)
  assert.equal((await loadAstraControl(runtime, true, env)).status().login, 'stored')
  signal.abort()
  assert.equal((await login()).ok, false)
})

test('Astra preferences fail closed on corrupt data and serialize direct saves without leaking startup warnings', async t => {
  const runtime = await fixtureDir(t), home = await fixtureDir(t)
  const path = join(runtime, 'astra.json')
  const env = { VTUBER_ASTRA_ENABLED: '1', VTUBER_ASTRA_MODEL: 'fixture', VTUBER_ASTRA_HOME: home }
  await writeFile(path, '{')
  const control = await loadAstraControl(runtime, true, env)
  assert.equal(control.config, undefined)
  assert.match(control.status().issue, /astra.json/)
  const save = { action: 'save', requestId: 'save', revision: 0, enabled: true, model: 'one' } as const
  const warn = t.mock.method(console, 'warn', () => {})
  await writeFile(join(home, 'config.toml'), '')
  assert.equal((await control.control(save, undefined, '', false)).ok, false)
  assert.equal(warn.mock.callCount(), 0)
  const valid = { ...env, VTUBER_ASTRA_HOME: await fixtureDir(t) }
  const other = await loadAstraControl(runtime, true, valid)
  const results = await Promise.all([other.control(save, undefined, '', false),
    other.control({ ...save, model: 'two' }, undefined, '', false)])
  assert.deepEqual(results.map(r => r.ok), [true, false])
  assert.equal(other.status().revision, 1)
  assert.equal(other.status().issue, '')
  assert.equal(other.config, undefined)
  assert.equal((await other.control(save, undefined, '', false)).ok, false)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { enabled: true, model: 'one' })
  assert.equal((await loadAstraControl(runtime, true, valid)).config?.model, 'one')
})

test('Astra failed save releases the writer without advancing the revision', async t => {
  const runtime = await fixtureDir(t)
  const control = await loadAstraControl(runtime, true, {})
  const path = join(runtime, 'astra.json')
  await mkdir(path)
  const save = () => control.control({ action: 'save', requestId: 'off', revision: 0, enabled: false, model: '' },
    undefined, '', false)
  await assert.rejects(save())
  assert.equal(control.status().revision, 0)
  await rmdir(path)
  assert.equal((await save()).ok, true)
  assert.equal(control.status().revision, 1)
})

async function setupAstra(t: TestContext, rotationMs = 0, onFrames?: () => void) {
  const home = await fixtureDir(t)
  const bin = await fixtureDir(t)
  useCliPath(t, bin)
  await writeFile(join(bin, 'codex.exe'), '')
  const start = t.mock.method(WorkerProcess.prototype, 'start', () => {})
  const close = t.mock.method(WorkerProcess.prototype, 'close')
  let now = 0, threads = 0
  const state = { scene: 'farm', fail: false, holdUnsubscribe: '', warmup: 'normal' as 'normal' | 'interleave' | 'limit' }
  let resumeUnsubscribe: (() => Promise<void>) | undefined
  let resumeWarmup: (() => Promise<void>) | undefined
  const calls: [string, number, number][] = [], metrics: string[] = []
  t.mock.method(WorkerProcess.prototype, 'send', async function (this: WorkerProcess, msg: {
    id: number; method: string; params: { model: string; threadId: string; input: { text: string }[] }
  }) {
    const { id, method, params } = msg
    const reply = (result: object) => this['onLine']({ id, result })
    if (method === 'initialized') return
    if (method === 'account/read') return reply({ account: { type: 'chatgpt' } })
    if (method === 'thread/start') {
      assert.equal(params.model, 'fixture-vision')
      now += rotationMs
      return reply({ model: params.model, thread: { id: String(++threads) } })
    }
    if (method === 'thread/unsubscribe') {
      if (params.threadId === '2') now += rotationMs
      if (params.threadId === state.holdUnsubscribe) {
        resumeUnsubscribe = () => reply({})
        return
      }
    }
    if (method !== 'turn/start') return reply({})
    assert.equal(params.model, 'fixture-vision')
    if (state.fail) return this['onLine']({ id, error: { message: 'transport failure' } })
    const { threadId, input } = params
    const live = input[0].text.startsWith('{')
    if (live) calls.push([threadId, input.length - 1, JSON.parse(input[0].text).frames])
    else assert.equal(input.length, 1)
    const turn = { id: String(id), status: 'completed' }
    const finish = async () => {
      if (live) {
        const item = { type: 'agentMessage', id: 'body' }
        await this['onLine']({ method: 'item/started', params: { threadId, item: { ...item, id: 'note', phase: 'commentary' } } })
        await this['onLine']({ method: 'item/agentMessage/delta', params: { threadId, itemId: 'note', delta: 'ignored' } })
        await this['onLine']({ method: 'item/started', params: { threadId, item } })
        await this['onLine']({ method: 'item/agentMessage/delta', params: { threadId, itemId: 'body', delta: 'o' } })
      }
      await this['onLine']({ method: 'item/completed', params: { threadId, item: { type: 'agentMessage', text: live ? 'ok' : 'warm' } } })
      await this['onLine']({ method: 'thread/tokenUsage/updated', params: {
        threadId, tokenUsage: { last: { inputTokens: 800, cachedInputTokens: 320, outputTokens: 3 } },
      } })
      await this['onLine']({ method: 'turn/completed', params: { threadId, turn } })
    }
    if (!live && state.warmup === 'limit') return this['onLine']({ id, error: { message: 'usageLimitExceeded' } })
    if (!live && state.warmup === 'interleave') {
      resumeWarmup = async () => {
        await reply({ turn })
        await finish()
      }
      return
    }
    await reply({ turn })
    // Reply to the newer RPC first, then stream the spare while both thread routes are active.
    if (live && resumeWarmup) {
      await resumeWarmup()
      resumeWarmup = undefined
    }
    await finish()
  })
  const changes: string[] = []
  const ready = { notify: () => {} }
  const astra = new Astra({ home, model: 'fixture-vision', keywords: [] }, async () => {
    onFrames?.()
    const captured = now - 350
    return { scene: state.scene, images: ['jpeg'], valid: () => now - captured < 750 }
  }, key => metrics.push(key), next => {
    changes.push(next)
    if (next === 'ready') ready.notify()
  })
  t.after(() => astra.close())
  await astra.warm('host')
  const turn = async (persona = 'host', expected = state.fail ? 'unavailable' : 'ok') => {
    const stream = astra.stream([{ role: 'system', content: persona }], '画面', new AbortController().signal,
      () => {}, () => {}, () => true)
    let text = ''
    for await (const event of stream) if (event.type === 'text') {
      if (!text && expected === 'ok') assert.equal(event.delta, 'o')
      text += event.delta
    } else if (event.type === 'unavailable') {
      assert.equal(text, '')
      text = 'unavailable'
    } else if (event.type === 'done') {
      assert.equal(event.usage?.prompt_cache_hit_tokens, 320)
      assert.equal(event.usage?.prompt_cache_miss_tokens, 480)
    }
    assert.equal(text, expected)
  }
  return { astra, state, turn, start, close, calls, metrics, changes, home, ready,
    resumeWarmup: async () => {
      state.warmup = 'normal'
      const resume = resumeWarmup!
      resumeWarmup = undefined
      await resume()
    },
    get resumeUnsubscribe() { return resumeUnsubscribe } }
}

for (const cancel of [false, true]) test('Astra reports only a written live turn, cancel=' + cancel, async t => {
  const controller = new AbortController()
  const { astra, calls } = await setupAstra(t, 0, () => { if (cancel) controller.abort() })
  const flushed: number[] = []
  const stream = astra.stream([{ role: 'system', content: 'host' }], '画面', controller.signal,
    e => { if (e.type === 'request_flushed') flushed.push(calls.length) }, () => {}, () => true)
  for await (const _ of stream) {}
  assert.deepEqual(flushed, cancel ? [] : [1])
  assert.equal(calls.length, cancel ? 0 : 1)
})

test('without an HTTP key, paid replies wait for the provider and resume exactly once', async t => {
  let ready = false, declines = 0
  const recover = t.mock.fn(() => Infinity)
  const { coordinator, window, context, metrics, start } = await setupTurn(t, () => assert.fail('unexpected HTTP'), {
    replyProvider: {
      firstClauseChars: 7, get ready() { return ready }, recover, invalidate() {},
      async *stream(_prompt, selected) {
        assert.ok(ready)
        // Bound the mock so a regression cannot starve the test runner's timers.
        if (selected === '仅备用' && ++declines <= 2) return yield { type: 'unavailable' }
        yield { type: 'text', delta: firstSentence }
        yield { type: 'done', finishReason: 'stop' }
      },
    },
  })
  delete process.env.DEEPSEEK_API_KEY
  window.accept(makeEvent({ id: 'first', tags: ['sc'] }))
  window.flush()
  assert.equal(coordinator.pendingCount, 1)
  assert.equal(coordinator.operatorStatus.busy, false)
  assert.equal(coordinator.operatorStatus.cooldownMs, 0)
  assert.equal(coordinator.llmState, 'no_key')
  assert.equal(recover.mock.callCount(), 1)

  ready = true
  coordinator.providerChanged()
  await coordinator.waitForActiveTurn()
  assert.equal(coordinator.llmState, 'idle')
  assert.equal(coordinator.pendingCount, 0)
  assert.equal(metrics.faults.has('llm_http'), false)
  await start(makeEvent({ id: 'declined', uid: '2003', text: '仅备用', tags: ['sc'] }))
  await coordinator.waitForActiveTurn()
  assert.equal(declines, 1)
  assert.equal(metrics.counters.get('llm.error.fallback_unavailable'), 1)
  assert.equal(coordinator.pendingCount, 0)
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'pause', op: 'pause' })
  window.accept(makeEvent({ id: 'second', uid: '2002', text: '另一条留言', tags: ['sc'] }))
  window.flush()
  const id = coordinator.operatorStatus.waiting[0].id
  await coordinator.handleCommand({ type: 'QUEUE_CONTROL', requestId: 'reply', op: 'reply', id })
  await coordinator.waitForActiveTurn()
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), ['first', 'second'])
  assert.deepEqual(coordinator.operatorStatus.recentPaid.map(row => row.outcome), ['replied', 'failed', 'replied'])
})

for (const status of [401, 403, 429]) test('Astra resumes paid replies after fallback HTTP ' + status, async t => {
  const fixture = await setupAstra(t)
  fixture.state.warmup = 'interleave'
  assert.equal(fixture.astra.reload('host'), true)
  let requests = 0
  const { coordinator, start, window, context, notices } = await setupTurn(t, (req, res) => {
    requests++
    req.resume()
    res.writeHead(status, { 'Retry-After': '60' })
    res.end('{}')
  }, { replyProvider: fixture.astra })
  fixture.ready.notify = () => coordinator.providerChanged()
  const paid = (id: string) => makeEvent({ id, uid: id, tags: ['sc'], text: '留言' + id })
  assert.equal((await start(paid('101'))).ok, false)
  assert.equal(fixture.astra.state, 'warming')
  window.accept(paid('102'))
  window.flush()
  assert.equal(coordinator.pendingCount, 2)
  assert.equal(coordinator.operatorStatus.recentPaid.length, 0)
  const resumed = once(notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  await fixture.resumeWarmup()
  assert.equal((await resumed)[0].ok, true)
  await coordinator.waitForActiveTurn()
  assert.equal((await start(paid('103'))).ok, true)
  assert.equal(coordinator.operatorStatus.cooldownMs, 0)
  assert.equal(coordinator.pendingCount, 0)
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), ['101', '102', '103'])
  assert.deepEqual(coordinator.operatorStatus.recentPaid.map(p => p.outcome), ['replied', 'replied', 'replied'])
  assert.equal(fixture.calls.length, 3)
  fixture.state.fail = true
  assert.equal((await start(paid('104'))).ok, false)
  assert.equal(coordinator.pendingCount, 1)
  assert.equal(requests, 1)
})

test('Astra recovery never replays an accepted paid reply after a fallback tail error', async t => {
  const fixture = await setupAstra(t)
  fixture.state.warmup = 'interleave'
  assert.equal(fixture.astra.reload('host'), true)
  let tail!: ServerResponse
  const { coordinator, start, notices, submissions } = await setupTurn(t, (req, res) => {
    req.resume()
    tail = res
    res.write('data: {"choices":[{"delta":{"content":"已播完。"},"finish_reason":"stop"}]}\n\n')
  }, { replyProvider: fixture.astra })
  fixture.ready.notify = () => coordinator.providerChanged()
  const ended = once(notices, 'end', { signal: AbortSignal.timeout(2000) })
  const first = start(makeEvent({ tags: ['sc'] }))
  await ended
  tail.end('data: {"status":401,"error":{"code":401}}\n\ndata: [DONE]\n\n')
  assert.equal((await first).ok, false)
  await fixture.resumeWarmup()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fixture.astra.state, 'ready')
  assert.equal(coordinator.pendingCount, 0)
  assert.equal(fixture.calls.length, 0)
  assert.equal(submissions.length, 1)
})

test('Astra reports cold start and reload outcomes without any chat and rejects busy or quota reloads', async t => {
  const { astra, home, state, changes, start } = await setupAstra(t)
  const control = await loadAstraControl(await fixtureDir(t), true, {
    VTUBER_ASTRA_ENABLED: '1', VTUBER_ASTRA_MODEL: 'fixture-vision', VTUBER_ASTRA_HOME: home,
  })
  const reload = (busy = false) => control.control({ action: 'reload', requestId: 'reload', revision: 0 }, astra, 'host', busy)
  assert.deepEqual(changes, ['warming', 'ready'])
  assert.equal((await reload(true)).ok, false)
  state.fail = true
  assert.equal((await reload()).ok, true)
  assert.equal((await reload()).ok, false)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(changes.slice(-2), ['warming', 'fallback'])
  state.fail = false
  assert.equal((await reload()).ok, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(changes.slice(-2), ['warming', 'ready'])
  state.warmup = 'limit'
  assert.equal((await reload()).ok, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(changes.slice(-2), ['warming', 'quota'])
  assert.equal(control.status(astra).state, 'quota')
  assert.equal((await reload()).ok, false)
  assert.equal(start.mock.callCount(), 4)
  await astra.close()
  assert.equal(changes.at(-1), 'off')
})

test('Astra replaces an idle disconnected worker while the current request uses HTTP', async t => {
  const { astra, start, ready, turn, metrics, close } = await setupAstra(t)
  const old = start.mock.calls[0].this as WorkerProcess
  old['onExit']('idle disconnect')
  assert.equal(astra.state, 'fallback')
  const warmed = new Promise<void>(resolve => { ready.notify = resolve })
  await turn('host', 'unavailable')
  assert.equal(metrics.includes('astra.unavailable'), false)
  await warmed
  assert.equal(start.mock.callCount(), 2)
  assert.equal(close.mock.callCount(), 1)
  old['onExit']('late exit')
  assert.equal(astra.ready, true)
  await turn()
})

test('a disconnect does not bypass Astra quota', async t => {
  const { astra, start, turn } = await setupAstra(t)
  const old = start.mock.calls[0].this as WorkerProcess
  await old['onLine']({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 100 } } } })
  old['onExit']('idle disconnect')
  await turn('host', 'unavailable')
  assert.equal(astra.state, 'quota')
  assert.equal(start.mock.callCount(), 1)
})

test('Astra cancellation retains account quota until reset across worker retirement', async t => {
  const { astra, start, ready, turn } = await setupAstra(t)
  const old = start.mock.calls[0].this as WorkerProcess
  const abort = new AbortController()
  const stream = astra.stream([{ role: 'system', content: 'host' }], 'hi', abort.signal, () => {}, () => {}, () => true)
  assert.equal((await stream.next()).value?.type, 'text')
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const resetsAt = Math.ceil(now / 1000) + 3600
  await old['onLine']({ method: 'account/rateLimits/updated',
    params: { rateLimits: { primary: { usedPercent: 100, resetsAt } } } })
  abort.abort()
  await stream.return(undefined)
  assert.equal(astra.state, 'quota')
  assert.equal(astra.reload('host'), false)
  const wait = resetsAt * 1000 - now
  const earliest = performance.now() + wait
  const wake = astra.recover('host')
  assert.ok(wake >= earliest && wake <= performance.now() + wait)
  await turn('host', 'unavailable')
  assert.equal(start.mock.callCount(), 1)
  now = resetsAt * 1000
  const warmed = new Promise<void>(resolve => { ready.notify = resolve })
  astra.recover('host')
  await warmed
  assert.equal(start.mock.callCount(), 2)
  await turn()
})

for (const phase of ['frames', 'playback', 'unrelated']) {
  test('Astra implicit sources after shared history eviction: ' + phase, async t => {
    let onFrames: (() => void) | undefined
    const { astra, calls } = await setupAstra(t, 0, () => onFrames?.())
    const { coordinator, context, notices, start } = await setupTurn(t, () => assert.fail('unexpected HTTP'), {
      replyProvider: astra,
    })
    const ask = (id: string) => start(makeEvent({ id, uid: id, tags: ['sc'], text: '看看画面' + id }))
    await ask('old')
    await coordinator.waitForActiveTurn()
    for (let i = 0; i < initial.contextTurns; i++)
      context.commit({ id: String(i), eventId: String(i), ask: '其他问题', said: '回答', ending: 'done' })
    const revoke = () => coordinator.revokeEvents([phase === 'unrelated' ? 'other' : 'old'])
    if (phase === 'frames') onFrames = revoke
    else notices.once('end', revoke)
    const result = await ask('new')
    await coordinator.waitForActiveTurn()
    assert.equal(calls.length, 2)
    assert.equal(calls[0][0] !== calls[1][0], phase === 'frames')
    assert.equal(result.cancelled, phase === 'playback')
    assert.equal(context.getMemorySnapshot().pairs.some(p => p.eventId === 'new'), phase !== 'playback')
  })
}

test('Astra shutdown during rotation cannot start a fallback request', async t => {
  const fixture = await setupAstra(t)
  await fixture.turn()
  fixture.state.scene = 'new'
  fixture.state.holdUnsubscribe = '2'
  const pending = fixture.turn('host', '')
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(fixture.resumeUnsubscribe)
  await fixture.astra.close()
  await pending
  assert.equal(fixture.calls.length, 1)
})

test('Astra drops a frame expiring during lane rotation without losing either lane or tripping cooldown', async t => {
  const { state, turn, start, close, calls, metrics } = await setupAstra(t, 400)
  await turn()
  await new Promise(resolve => setImmediate(resolve))
  state.scene = 'mine'
  await turn()
  await turn()
  assert.deepEqual(calls, [['2', 1, 1], ['1', 0, 0], ['3', 1, 1]])
  assert.deepEqual(metrics.filter(key => key.startsWith('astra.frames.')), ['astra.frames.1', 'astra.frames.0', 'astra.frames.1'])
  // The discarded image did not consume one of the ten turns on thread 3.
  for (let i = 0; i < 9; i++) await turn()
  await turn()
  await new Promise(resolve => setImmediate(resolve))
  state.scene = 'beach'
  await turn()
  assert.deepEqual(calls.slice(-3), [['3', 1, 1], ['4', 1, 1], ['5', 1, 1]])
  assert.equal(metrics.filter(k => k === 'astra.scene.warm').length, 3)
  assert.ok(!metrics.includes('astra.scene.cold'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(close.mock.callCount(), 0)
  state.fail = true
  await turn()
  await turn()
  assert.equal(metrics.at(-1), 'astra.unavailable')
  assert.equal(close.mock.callCount(), 1)
  assert.equal(start.mock.callCount(), 1)
})

test('Astra cannot reclaim a spare while a persona change is unsubscribing it', async t => {
  const fixture = await setupAstra(t)
  const { state, turn, calls, metrics } = fixture
  await turn()
  await new Promise(resolve => setImmediate(resolve))
  state.holdUnsubscribe = '3'
  await turn('guest')
  assert.ok(fixture.resumeUnsubscribe)
  await turn('host')
  await fixture.resumeUnsubscribe()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls.map(([id]) => id), ['2', '4', '5'])
  assert.equal(metrics.filter(k => k === 'astra.scene.cold').length, 2)
})

test('Astra routes a delayed warmup separately and reuses it only after completion', async t => {
  const { state, turn, calls, metrics } = await setupAstra(t)
  state.warmup = 'interleave'
  await turn()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(!metrics.includes('astra.spare.ready'))
  state.warmup = 'normal'
  await turn()
  assert.ok(metrics.includes('astra.spare.ready'))
  state.scene = 'mine'
  await turn()
  assert.deepEqual(calls.map(([id]) => id), ['2', '2', '3'])
  assert.ok(metrics.includes('astra.scene.warm'))
})

test('Astra backs off on a background warmup limit without losing the finished reply', async t => {
  const { state, turn, start, calls, metrics, changes } = await setupAstra(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  state.warmup = 'limit'
  await turn()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(metrics.at(-1), 'astra.spare.failed')
  assert.equal(changes.at(-1), 'quota')
  now += 299_999
  await turn('host', 'unavailable')
  await turn('host', 'unavailable')
  assert.equal(metrics.at(-1), 'astra.quota')
  assert.equal(calls.length, 1)
  assert.equal(start.mock.callCount(), 1)
})

for (const status of [401, 403, 429, '401', '429']) {
  test(`M21 stream HTTP status overrides business code for turn policy ${typeof status} ${status}`, async t => {
    const turn = await setupTurn(t, (request, response) => {
      request.resume()
      const raw = { status, error: { code: 'provider_code', message: 'failure' } }
      response.end('data: ' + JSON.stringify(raw) + '\n\n')
    })
    await turn.start()
    assert.equal(turn.metrics.counters.get('llm.error.provider_code'), 1)
    assert.equal(turn.metrics.counters.has('llm.error.llm_cut'), false)
    const state = turn.coordinator as any
    assert.equal(state.llmAuthBlocked, Number(status) !== 429)
    assert.equal(state.mutedUntil > performance.now(), Number(status) === 429)
    assert.equal(turn.coordinator.operatorStatus.llm, Number(status) === 429 ? 'cooldown' : 'auth_failed')
    assert.equal(turn.coordinator.operatorStatus.failures, 1)
  })
}

for (const content of ['', firstSentence]) test('final content survives a failed request observer: ' + content.length, async t => {
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) +
      '\n\ndata: {"error":{"code":429}}\n\ndata: [DONE]\n\n')
  })
  const errors = t.mock.method(console, 'error', () => {})
  turn.metrics.traces.requestObserver = () => event => {
    if (event.type === 'content_finished') throw new Error('observer failed')
  }
  const result = await turn.start(makeEvent({ tags: ['sc'] }))
  await turn.coordinator.waitForActiveTurn()
  assert.equal(result.ok, false)
  assert.equal(turn.coordinator.llmState, 'cooldown')
  assert.equal(turn.coordinator.pendingCount, 0)
  assert.deepEqual(turn.coordinator.operatorStatus.recentPaid.map(p => p.outcome), ['failed'])
  assert.deepEqual(turn.sentences.map(s => s.text), content ? [content] : [])
  assert.ok(errors.mock.calls.some(call => call.arguments.join(' ').includes('observer failed')))
})

test('a stalled usage tail cannot turn a completed reply into a cut stream', async t => {
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    writeDelta(response, '这句话已经说完。')
    response.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
  })
  const ended = once(turn.notices, 'end', { signal: AbortSignal.timeout(1500) })
  const done = turn.start(makeEvent(), timing.llmAbortMs + 2000)
  await ended
  assert.deepEqual(turn.deviceCalls, ['submit', 'end'])
  assert.equal((await done).ok, true)
  assert.equal(turn.metrics.faults.has('llm_cut'), false)
  assert.deepEqual(turn.deviceCalls, ['submit', 'end', 'speak_done'])
})

for (const status of [401, 429]) test('SSE error after finish still applies turn policy ' + status, async t => {
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    response.write('data: {"choices":[{"delta":{"content":"已经说完。"},"finish_reason":"stop"}]}\n\n')
    setTimeout(() => response.end('data: ' + JSON.stringify({ status, error: { code: status } }) + '\n\ndata: [DONE]\n\n'), 450)
  })
  const done = await turn.start(makeEvent({ tags: ['sc'] }))
  assert.equal(done.ok, false)
  assert.equal(turn.coordinator.llmState, status === 401 ? 'auth_failed' : 'cooldown')
  assert.equal(turn.coordinator.pendingCount, 0)
  assert.equal(turn.context.getMemorySnapshot().pairs[0].ending, 'truncated')
  assert.deepEqual(turn.context.exportState().profiles, {})
  assert.deepEqual(turn.deviceCalls, ['submit', 'end', 'speak_done'])
  assert.equal(turn.sentences.map(s => s.text).join(''), '已经说完。')
})

for (const delay of [80, 520]) for (const order of ['A', 'AB', 'BA', 'AB same', 'BA same', 'BAC same'])
test('auto reply rechecks viewer cooldown after SSE tail at ' + delay + ' ms: ' + order, async t => {
  let response!: ServerResponse
  const prompts: { otherViewers: { nickname: string }[] }[] = []
  const turn = await setupTurn(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    prompts.push(JSON.parse(JSON.parse(body).messages.at(-1).content))
    if (prompts.length === 1) {
      response = res
      res.write('data: {"choices":[{"delta":{"content":"已播完。"},"finish_reason":"stop"}]}\n\n')
    } else {
      writeDelta(res, secondSentence)
      finishStream(res)
    }
  })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const tick = (ms: number) => { now += ms; t.mock.timers.tick(ms) }
  const ended = once(turn.notices, 'end', { signal: AbortSignal.timeout(1500) })
  const first = turn.start(makeEvent({ id: 'first' }))
  await ended
  await new Promise<void>(resolve => setImmediate(resolve))
  const { traces } = turn.metrics
  const ids = new Map<string, string>()
  for (const viewer of order.split(' ')[0]) {
    tick(1) // Keep the trace timestamp distinct from the first turn.
    turn.window.accept(makeEvent({
      id: viewer, uid: viewer === 'A' ? '1001' : viewer, nickname: viewer,
      text: viewer === 'A' || (viewer === 'B' && order.endsWith('same')) ? '还有一个问题？' : '另一件事',
    }))
    ids.set(viewer, traces.list('recent')[0].traceId)
  }
  tick(delay - (ids.size - 1))
  const remaining = Math.max(0, budgetMs.arrivalToDecision - delay)
  assert.equal(turn.window.hasCandidates, remaining > 0)
  assert.equal(turn.coordinator.pendingCount, remaining > 0 ? 0 : 1)
  response.end('data: [DONE]\n\n')
  assert.ok((await first).ok)
  if (remaining) tick(remaining)
  await turn.coordinator.waitForActiveTurn()
  assert.equal(turn.coordinator.pendingCount, 0)
  assert.equal(turn.coordinator.operatorStatus.busy, false)
  const a = traces.read(ids.get('A')!)!
  assert.equal(a.attempts, 0)
  assert.ok(a.outcome)
  if (ids.has('B')) {
    assert.equal(prompts.length, 2)
    const same = order.endsWith('same')
    assert.deepEqual(prompts[1].otherViewers.map(e => e.nickname), ids.has('C') ? ['C'] : same ? [] : ['A'])
    const idle = turn.context.assemble(makeEvent(), [], turn.coordinator.currentSettings, { proactiveTopic: '暖场' })
    assert.deepEqual(JSON.parse(idle.at(-1)!.content).unselectedQuestions,
      same ? undefined : [{ text: '还有一个问题？', occurrences: 1 }])
    const pairs = turn.context.getMemorySnapshot().pairs
    assert.deepEqual(pairs.map(p => p.eventId), ['first', 'B'])
    assert.equal(pairs[1].nickname, 'B')
    const b = traces.read(ids.get('B')!)!
    assert.equal(b.outcome, 'replied')
    assert.equal(b.attempts, 1)
    assert.equal(a.steps.some(s => s.code === 'selected'), false)
    assert.equal(traces.read(pairs[1].id)?.traceId, b.traceId)
    for (const code of ['selected', 'started', 'request', 'committed']) assert.ok(b.steps.some(s => s.code === code))
    return
  }
  assert.equal(prompts.length, 1)
  assert.equal(turn.metrics.counters.get('drop.recent_viewer'), 1)
  assert.equal(turn.metrics.counters.get('queue.discarded_inputs'), 1)
  tick(initial.viewerCooldownMs - remaining)
  assert.ok((await turn.start(makeEvent({ id: 'third', text: '冷却结束了' }))).ok)
  assert.equal(prompts.length, 2)
})

for (const tail of [80, 520]) for (const { backlog, order, recent, delay, answers } of [
  { backlog: '', order: 'CAB', recent: 'BC', delay: 0, answers: 'C' },
  { backlog: '', order: 'AB', recent: '', delay: 9000, answers: 'B' },
  { backlog: 'X', order: 'AB', recent: 'B', delay: 520, answers: 'X' },
  { backlog: 'XYZ', order: 'A', recent: '', delay: 520, answers: 'ZYX' },
])
test('soft ranking uses original topic order after an SSE tail: ' + tail + ', waiting=' + backlog + ', order=' + order, async t => {
  let response: ServerResponse | undefined
  const { coordinator, start, window, context, notices } = await setupTurn(t, (req, res) => {
    req.resume()
    if (!response) {
      response = res
      res.write('data: {"choices":[{"delta":{"content":"已播完。"},"finish_reason":"stop"}]}\n\n')
    } else {
      writeDelta(res, secondSentence); finishStream(res)
    }
  })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const tick = (ms: number) => { now += ms; t.mock.timers.tick(ms) }
  for (const uid of recent) window.markReplied(makeEvent({ uid }))
  tick(30_000)
  const ended = once(notices, 'end', { signal: AbortSignal.timeout(1500) })
  const first = start(makeEvent({ id: 'first', uid: 'A' }))
  await ended
  await new Promise<void>(resolve => setImmediate(resolve))
  if (delay) await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  for (const uid of backlog) {
    tick(1)
    window.accept(makeEvent({ id: uid, uid, text: uid }))
    tick(budgetMs.arrivalToDecision)
  }
  for (const uid of order) {
    tick(1)
    window.accept(makeEvent({ id: uid, uid, text: !delay && uid === 'B' ? 'A' : uid }))
  }
  tick(tail)
  response!.end('data: [DONE]\n\n')
  await first
  if (delay) {
    tick(delay - tail)
    await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'r' })
  } else if (tail < budgetMs.arrivalToDecision) tick(budgetMs.arrivalToDecision - tail)
  for (const _ of answers) await coordinator.waitForActiveTurn()
  assert.equal(coordinator.operatorStatus.busy, false)
  assert.deepEqual(context.getMemorySnapshot().pairs.map(p => p.eventId), ['first', ...answers])
})

for (const tail of ['done', '401', '429', 'idle', 'idle resume']) test('priority waits for the SSE tail after playback ends: ' + tail, async t => {
  let response!: ServerResponse
  let requests = 0
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    if (++requests > 1) {
      writeDelta(res, secondSentence)
      finishStream(res)
      return
    }
    response = res
    res.write('data: {"choices":[{"delta":{"content":"已播完。"},"finish_reason":"stop"}]}\n\n')
  })
  const ended = once(turn.notices, 'end', { signal: AbortSignal.timeout(1500) })
  const settled = once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(3000) })
  const proactive = tail === 'idle' || tail === 'idle resume'
  if (proactive) {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    turn.coordinator.currentSettings.idleTalkEnabled = true
    turn.coordinator.currentSettings.idleTalkIntervalSec = 30
    turn.coordinator.resetIdleTimer()
    t.mock.timers.tick(30_000)
  } else {
    turn.window.accept(makeEvent({ uid: '1001' }))
    turn.window.flush()
  }
  await ended
  await new Promise<void>(resolve => setImmediate(resolve))
  if (tail === 'idle resume') await turn.coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'p' })
  turn.window.accept(makeEvent({ id: 'next', tags: proactive ? ['chat'] : ['sc'], uid: '2002' }))
  turn.window.flush()
  if (tail === 'idle resume') {
    await turn.coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'r' })
    assert.equal(turn.coordinator.pendingCount, 1)
    assert.equal(requests, 1)
  }
  const success = tail === 'done' || proactive
  const error = success ? '' : 'data: ' + JSON.stringify({ status: Number(tail), error: { code: tail } }) + '\n\n'
  response.end(error + 'data: [DONE]\n\n')
  const [first] = await settled
  assert.equal(first.cancelled, false)
  assert.equal(first.ok, success)
  assert.equal(turn.events.some(e => e.type === 'BARGE_IN'), false)
  assert.equal(turn.deviceCalls.includes('cutoff'), false)
  assert.equal(turn.context.getMemorySnapshot().pairs[0].ending, success ? 'done' : 'truncated')
  if (success) {
    await turn.coordinator.waitForActiveTurn()
    assert.equal(requests, 2)
    assert.equal(turn.context.getMemorySnapshot().pairs[1].eventId, 'next')
    if (!proactive) {
      assert.equal(turn.context.exportState().profiles['1001'].hitCount, 1)
      assert.ok(turn.window.isCoolingDown('1001', performance.now()))
    }
  } else {
    assert.equal(requests, 1)
    assert.equal(turn.coordinator.llmState, tail === '401' ? 'auth_failed' : 'cooldown')
    assert.equal(turn.coordinator.pendingCount, tail === '401' ? 0 : 1)
  }
})

for (const late of [false, true]) test('auth failure never cuts off speech that took over a filler, late=' + late, async t => {
  let response!: ServerResponse
  const calls: string[] = []
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    response = res
    res.write('data: {"choices":[{"delta":{"content":"已播完。"},"finish_reason":"stop"}]}\n\n')
    if (!late) failAuth()
  }, {
    device: {
      ready: true, pid: 1, filler() { calls.push('filler'); return true },
      async submit() { calls.push('submit') },
      async end() { calls.push('end'); if (late) setImmediate(failAuth) },
      async cutoff() { calls.push('cutoff') },
    },
  })
  function failAuth() { response.end('data: {"status":401,"error":{"code":401}}\n\ndata: [DONE]\n\n') }
  const result = await turn.start(makeEvent({ tags: ['sc'] }))
  assert.equal(result.ok, false)
  assert.equal(turn.coordinator.llmState, 'auth_failed')
  assert.deepEqual(calls, ['filler', 'submit', 'end'])
  assert.equal(turn.context.getMemorySnapshot().pairs[0].said, '已播完。')
  assert.equal(turn.coordinator.operatorStatus.recentPaid[0].outcome, 'failed')
})

test('an interrupt during the SSE tail cancels settlement even after device end', async t => {
  const turn = await setupTurn(t, (req, res) => {
    req.resume()
    res.write('data: {"choices":[{"delta":{"content":"已播完。"},"finish_reason":"stop"}]}\n\n')
  })
  const ended = once(turn.notices, 'end', { signal: AbortSignal.timeout(1500) })
  const completion = turn.start()
  await ended
  await new Promise<void>(resolve => setImmediate(resolve))
  turn.coordinator.interrupt('operator')
  const done = await completion
  assert.equal(done.cancelled, true)
  assert.equal(done.ok, false)
  assert.deepEqual(turn.events.flatMap(e => e.type === 'BARGE_IN' ? [e.id] : []), [done.id])
  assert.deepEqual(turn.deviceCalls, ['submit', 'end', 'speak_done'])
  assert.equal(turn.context.getMemorySnapshot().pairs[0].ending, 'interrupted')
  assert.equal(turn.context.getMemorySnapshot().pairs[0].said, '已播完。')
})

for (const status of [429, 503]) test(`TurnCoordinator ${status} honors Retry-After and mutes the next turn`, async t => {
  let requests = 0
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    requests++
    response.writeHead(status, { 'Retry-After': '60' }).end()
  })
  const first = await turn.start()
  const before = turn.events.length
  void turn.start(makeEvent({ uid: '2002' }), 100).catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(requests, 1)
  const updates = turn.events.slice(before)
  assert.deepEqual(updates.map(e => e.type), ['operator_status'])
  assert.ok(updates[0].type === 'operator_status' && updates[0].llm === 'cooldown')
  assert.equal(updates[0].waiting.length, 1)
  assert.equal(updates[0].busy, false)
  for (const done of [first]) {
    assert.equal(done.ok, false)
    assert.equal(done.cancelled, false)
    assert.equal(done.firstAudioMs, null)
  }
  assert.equal(turn.metrics.counters.get(`llm.error.${status}`), 1)
  assert.ok(turn.metrics.faults.has('llm_http'))
  assert.deepEqual(turn.deviceCalls, ['speak_done'])
  assert.deepEqual(turn.context.exportState().profiles, {})
})

test('TurnCoordinator retries the unplayed SC before the pending gift after real HTTP 429 cooldown', async t => {
  let requests = 0
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    if (++requests === 1) {
      turn.window.accept(makeEvent({ id: 'gift', uid: '2002', tags: ['gift'] }))
      turn.window.flush()
      response.writeHead(429, { 'Retry-After': '1' })
      response.end('rate limited')
    } else {
      writeDelta(response, firstSentence)
      finishStream(response)
    }
  })
  const first = await turn.start(makeEvent({ id: 'sc', tags: ['sc'] }))
  assert.equal(first.ok, false)
  assert.equal(first.firstAudioMs, null)
  const { waiting, recentPaid } = turn.coordinator.operatorStatus
  assert.deepEqual(waiting.map(row => row.kind), ['sc', 'gift'])
  assert.notEqual(waiting[0].id, first.id)
  assert.equal(recentPaid.length, 0)
  const [retry] = await once(turn.notices, 'speak_done', { signal: AbortSignal.timeout(2500) })
  assert.equal(retry.id, waiting[0].id)
  assert.equal(retry.ok, true)
  await turn.coordinator.waitForActiveTurn()
  assert.deepEqual(turn.context.getMemorySnapshot().pairs.map(p => p.eventId), ['sc', 'gift'])
  assert.equal(turn.coordinator.operatorStatus.failures, 0)
  assert.ok(turn.coordinator.operatorStatus.lastReplyAt)
  assert.deepEqual(turn.coordinator.operatorStatus.recentPaid.map(row => row.outcome), ['replied', 'replied'])
  assert.equal(requests, 3)
})

for (const prefix of ['你好', '[emotion:happy]', ' \n ']) {
  test('HTTP 429 checks final caption delivery before retrying paid input: ' + JSON.stringify(prefix), async t => {
    const turn = await setupTurn(t, (req, res) => {
      req.resume()
      writeDelta(res, prefix)
      res.end('data: {"status":429,"error":{"code":429}}\n\n')
    }, { async *synthesize() {}, blockedWords: ['你好呀'] })
    const done = await turn.start(makeEvent({ tags: ['guard'] }))
    const visible = prefix === '你好'
    assert.equal(done.captionOnly, visible ? true : undefined)
    assert.equal(turn.coordinator.pendingCount, visible ? 0 : 1)
    assert.equal(turn.context.getMemorySnapshot().pairs[0]?.delivery, visible ? 'caption_only' : undefined)
  })
}

test('TurnCoordinator 401/403 blocks subsequent LLM requests and filler triggers', async t => {
  let requests = 0
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    requests++
    response.writeHead(401).end('unauthorized')
  })
  const first = await turn.start()
  assert.equal(first.ok, false)
  assert.equal(turn.metrics.counters.get('llm.error.401'), 1)
  assert.ok(turn.metrics.faults.has('llm_http'))

  assert.equal(turn.coordinator.canTriggerFiller('blocked-turn'), false)
  void turn.start(makeEvent({ uid: '2003' }), 100).catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(requests, 1)
  assert.equal(turn.metrics.counters.get('drop.llm_auth'), 1)
})

test('TurnCoordinator 429 clamps Retry-After=0 to at least 1000ms backoff', async t => {
  let requests = 0
  const turn = await setupTurn(t, (request, response) => {
    request.resume()
    requests++
    response.writeHead(429, { 'Retry-After': '0' }).end()
  })
  const first = await turn.start()
  assert.equal(first.ok, false)
  void turn.start(makeEvent({ uid: '2004' }), 100).catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(requests, 1)
})

test('TurnCoordinator 403 blocks subsequent turns and cuts off active filler', async t => {
  let requests = 0
  const deviceCalls: string[] = []
  const turn = await setupTurn(
    t,
    (request, response) => {
      request.resume()
      requests++
      setTimeout(() => {
        if (!response.writableEnded) response.writeHead(403).end('forbidden')
      }, timing.llmFillerMs + 120)
    },
    {
      device: {
        ready: true,
        pid: 0,
        filler: () => {
          deviceCalls.push('filler')
          return true
        },
        submit: async () => {
          deviceCalls.push('submit')
        },
        end: async () => {
          deviceCalls.push('end')
        },
        cutoff: async () => {
          deviceCalls.push('cutoff')
        },
      },
    }
  )
  const first = await turn.start(makeEvent({ uid: '4030' }), timing.llmFillerMs + 1500)
  assert.equal(first.ok, false)
  assert.equal(first.cancelled, false)
  assert.equal(turn.metrics.counters.get('llm.error.403'), 1)
  assert.ok(deviceCalls.includes('filler'))
  assert.ok(deviceCalls.includes('cutoff'))

  void turn.start(makeEvent({ uid: '4031' }), 100).catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(requests, 1)
  assert.equal(turn.metrics.counters.get('drop.llm_auth'), 1)
})

test('parseRetryAfterMs handles integers, huge integers, malformed tokens, and strict HTTP-Dates', () => {
  const now = Date.UTC(2026, 10, 25, 8, 0, 0)
  assert.equal(parseRetryAfterMs('0', now), 1000)
  assert.equal(parseRetryAfterMs('60', now), 60_000)
  assert.equal(parseRetryAfterMs('9'.repeat(320), now), 3_600_000)
  assert.equal(parseRetryAfterMs('2oops', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('1.5', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('Sun, 31 Feb 2026 08:05:00 GMT', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('Thu, 25 Nov 2026 08:05:00 GMT', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('Thursday, 25-Nov-26 08:05:00 GMT', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('Thu Nov 25 08:05:00 2026', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('Wed, 25 Nov 2026 08:05:60 GMT', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('2026-11-25T08:05:00Z', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs(new Date(now + 300_000).toUTCString(), now), 300_000)
  assert.equal(parseRetryAfterMs('Wednesday, 25-Nov-26 08:05:00 GMT', now), 300_000)
  assert.equal(parseRetryAfterMs('Wed Nov 25 08:05:00 2026', now), 300_000)
  const now2070 = Date.UTC(2070, 0, 1, 0, 0, 0)
  assert.equal(parseRetryAfterMs('Wednesday, 01-Jan-70 00:05:00 GMT', now2070), 300_000)
  assert.equal(parseRetryAfterMs('Thursday, 25-Nov-76 08:00:01 GMT', now), 1000)
  assert.equal(parseRetryAfterMs('Wednesday, 25-Nov-76 08:00:01 GMT', now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('Wednesday, 25-Nov-76 08:00:00 GMT', now), 3_600_000)
  const beforeDec30 = Date.UTC(2016, 11, 30, 23, 55, 0)
  assert.equal(parseRetryAfterMs('Fri, 30 Dec 2016 23:59:60 GMT', beforeDec30), timing.llmRateLimitBackoffMs)
  const beforeDec31 = Date.UTC(2016, 11, 31, 23, 55, 0)
  assert.equal(parseRetryAfterMs('Sat, 31 Dec 2016 23:59:60 GMT', beforeDec31), 300_000)
  const beforeLeap = Date.UTC(2026, 11, 31, 23, 55, 0)
  assert.equal(parseRetryAfterMs('Thu, 31 Dec 2026 23:59:60 GMT', beforeLeap), 300_000)
  assert.equal(parseRetryAfterMs(new Date(now - 60_000).toUTCString(), now), 1000)
  assert.equal(parseRetryAfterMs(undefined, now), timing.llmRateLimitBackoffMs)
  assert.equal(parseRetryAfterMs('none', now), timing.llmRateLimitBackoffMs)
})
