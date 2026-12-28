import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OperatorStatus, WorldEvent } from '../contracts/index'
import { budgetMs, initial, replyLimits } from '../contracts/index'
import { Window, priority } from '../server/Window'
import { isChat, ViewerHistory } from '../server/ReplyCandidates'
import { allocateChat } from '../server/ChatAllocation'
import { observedWindow, waitingWindow } from './fixtures/turn'
import { TurnRuntime } from '../server/TurnRuntime'
import { PlaybackSession } from '../server/PlaybackSession'
import { Metrics } from '../server/Metrics'
import { WorkerProcess } from '../server/WorkerProcess'
import { ContextManager } from '../server/ContextManager'
import { DanmakuClient, Recorder, ReplayInput } from '../server/DanmakuClient'
import { normalizeRevocations, normalizeWorld } from '../server/input/bilibili'
import { baseSettings, makeDummyConfig, makeEvent } from './fixtures'

function windowClock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  return (ms: number) => { now += ms; t.mock.timers.tick(ms) }
}

test('Window deduplicates IDs, enforces priority ordering, and compresses duplicate viewers', () => {
  const metrics = new Metrics()
  const decisions: ReturnType<typeof Array.prototype.push>[] = []
  const picked: WorldEvent[] = []
  const win = observedWindow(
    metrics,
    d => {
      decisions.push(d.priority)
      picked.push(d.selected)
    },
    () => false
  )

  const dup = makeEvent({ id: 'same-id', text: '第一条' })
  win.accept(dup)
  win.accept(dup)
  assert.equal(metrics.counters.get('drop.duplicate_id'), 1)

  const gift = makeEvent({ uid: '2002', tags: ['gift'], text: '送出 礼物 ×1' })
  const guard = makeEvent({ uid: '3003', tags: ['guard'], text: '开通舰长 1 个月' })
  assert.ok(priority(guard) > priority(gift))
  win.accept(gift)
  win.accept(guard)
  win.flush()
  win.close()

  assert.equal(picked.length, 1)
  assert.equal(picked[0].id, guard.id)
})

test('a viewer changing their message or sending SC does not erase another viewer asking the same question', () => {
  for (const uid of ['a', 'b']) for (const paid of [false, true]) {
    const { window: win, queue } = waitingWindow()
    win.accept(makeEvent({ uid: 'host', id: 'mention', tags: ['mention'], text: '@主播 你好' }))
    for (const viewer of ['a', 'b'])
      win.accept(makeEvent({ uid: viewer, id: viewer, text: '小店几点打烊？' }))
    win.accept(makeEvent({ uid, id: 'next', tags: [paid ? 'sc' : 'chat'], text: '我先去吃饭啦' }))
    win.flush()
    const d = queue.head!
    const groups = d.candidates.groups().filter(group => !group.includes(d.selected))
    assert.ok(groups.every(group => group.length === 1))
    const result = [d.selected, ...groups.flat()]
    assert.equal(result[0].id, paid ? 'next' : 'mention')
    assert.deepEqual(result.map(row => row.id).sort(), [uid === 'a' ? 'b' : 'a', 'mention', 'next'])
    win.close()
  }
})

test('repeated questions retain one source per known viewer and discard counts every retained source', () => {
  const removed: string[] = []
  const win = observedWindow(new Metrics(), (d, queue) => {
    assert.equal(d.selected.id, 'mention')
    assert.ok(isChat(d))
    assert.deepEqual(d.candidates.groups().map(group => group.map(peer => peer.id)), [['mention'], ['preferred', 'peer']])
    queue.revoke(new Set(['preferred']), performance.now())
    assert.ok(queue.head && isChat(queue.head))
    assert.equal(queue.head.selected.id, 'mention')
    assert.deepEqual(queue.head.candidates.events.map(peer => peer.id), ['mention', 'peer'])
  }, () => false)
  win.onActivity(() => false, undefined, (e, reason) => {
    assert.equal(reason, 'cancelled')
    removed.push(e.id)
  })
  win.accept(makeEvent({ uid: 'host', id: 'mention', text: '@主播 你好', tags: ['mention'] }))
  win.accept(makeEvent({ uid: 'peer', id: 'peer', text: '几点打烊？' }))
  win.accept(makeEvent({ uid: 'repeat', id: 'preferred', text: '几点打烊？', tags: ['keyword'] }))
  for (let i = 0; i <= initial.windowSize; i++)
    win.accept(makeEvent({ uid: 'repeat', id: 'retry-' + i, text: '几点打烊？' }))
  win.flush()
  for (const uid of ['a', 'b']) win.accept(makeEvent({ uid, id: uid, text: '几点关门？' }))
  win.accept(makeEvent({ uid: 'b', id: 'b2', text: '几点关门？' }))
  win.discard()
  assert.deepEqual(removed.sort(), ['a', 'b2'])
})

test('only isolated idle messages use the short window, bursts retain the original deadline', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0
  const tick = (ms: number) => { now += ms; t.mock.timers.tick(ms) }
  t.mock.method(performance, 'now', () => now)
  let idle = true
  const picked: string[] = []
  const win = observedWindow(new Metrics(), d => picked.push(d.selected.id), () => false)
  win.onActivity(() => idle)
  win.accept(makeEvent({ id: 'single' }))
  tick(initial.idleWindowMs)
  win.accept(makeEvent({ id: 'paid', tags: ['sc'] }))
  tick(initial.idlePaidWindowMs)
  assert.deepEqual(picked, ['single', 'paid'])
  win.accept(makeEvent({ id: 'first', uid: '1' }))
  win.accept(makeEvent({ id: 'second', uid: '2', tags: ['guard'] }))
  tick(initial.idleWindowMs)
  tick(budgetMs.arrivalToDecision - initial.idleWindowMs - 1)
  assert.equal(picked.length, 2)
  tick(1)
  assert.equal(picked.at(-1), 'second')
  win.accept(makeEvent({ id: 'gift', tags: ['gift'] }))
  tick(budgetMs.arrivalToDecision - 1)
  assert.equal(picked.length, 3)
  tick(1)
  idle = false
  win.accept(makeEvent({ id: 'busy' }))
  tick(budgetMs.arrivalToDecision - 1)
  assert.equal(picked.at(-1), 'gift')
  win.close()
})

test('Window enforces short hard cooldown and soft-demotes recently replied viewers only under competition', t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const metrics = new Metrics()
  const picked: WorldEvent[] = []
  const win = observedWindow(
    metrics,
    d => picked.push(d.selected),
    () => false
  )

  const alice = makeEvent({ id: 'a1', uid: '1001', text: '第一句' })
  win.markReplied(alice)

  // Within 8s hard cooldown: ordinary chat dropped, higher-priority mention allowed
  now += initial.viewerCooldownMs - 100
  win.accept(makeEvent({ id: 'a2', uid: '1001', text: '太快了' }))
  win.flush()
  assert.equal(picked.length, 0)
  assert.equal(metrics.counters.get('drop.recent_viewer'), 1)

  const mention = makeEvent({ id: 'a3', uid: '1001', tags: ['mention'], text: '@主播 问个问题' })
  win.accept(mention)
  win.flush()
  assert.equal(picked.at(-1)?.id, mention.id)

  // After 8s cooldown, within 90s fairness window, no competition: Alice still gets replied to
  now += 500
  const solo = makeEvent({ id: 'a4', uid: '1001', text: '冷场时继续聊' })
  win.accept(solo)
  win.flush()
  assert.equal(picked.at(-1)?.id, solo.id)

  // With competition in the same window: fresh viewer Bob beats recently-replied Alice even when arriving second
  const aliceCompete = makeEvent({ id: 'a5', uid: '1001', text: '我又来了' })
  const bob = makeEvent({ id: 'b1', uid: '2002', text: '新人发言' })
  win.accept(aliceCompete)
  win.accept(bob)
  win.flush()
  assert.equal(picked.at(-1)?.id, bob.id)
  win.close()
})

test('TurnCoordinator drops queued same-viewer turn after markReplied and protects fresh pending from demoted viewer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 200_000
  t.mock.method(performance, 'now', () => now)
  const metrics = new Metrics()
  const runs: string[] = []
  let releaseFirst!: () => void
  const firstDone = new Promise<void>(resolve => { releaseFirst = resolve })
  const c = new TurnRuntime({
    initialSettings: baseSettings,
    initialStageState: {},
    config: makeDummyConfig(),
    shutdownSignal: new AbortController().signal,
    metrics,
    context: { isEventRevoked: () => false },
    observe() {},
  } as any)
  const win = new Window(metrics, c.schedule, () => false)
  const statuses: OperatorStatus[] = []
  c.attach({
    publish(event, audience) {
      if (event.type !== 'operator_status') return
      assert.equal(audience, 'operator')
      statuses.push(event)
    },
    updateSettings() {}, updateStageState() {},
  }, win)
  const internal = c as any
  internal.run = async (decision: any) => {
    runs.push(decision.selected.id)
    internal.active = { decision, started: now, abort: new AbortController(), playback: new PlaybackSession(decision.id, internal.deps.device) }
    try {
      if (decision.selected.id === 'a-first') {
        await firstDone
        win.markReplied(decision.selected)
      }
    } finally {
      internal.active = null
      internal.scheduleNextPending()
    }
  }

  // M2: Alice sends a second message while her first turn is still active; after markReplied it must be dropped.
  win.accept(makeEvent({ id: 'a-first', uid: '1001', text: '第一句' }))
  win.flush()
  assert.deepEqual(runs, ['a-first'])
  assert.equal(statuses.at(-1)?.current?.text, '第一句')
  win.accept(makeEvent({ id: 'a-second', uid: '1001', text: '播放中再发一句' }))
  win.flush()
  assert.equal(statuses.at(-1)?.waiting[0].text, '播放中再发一句')
  releaseFirst()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(runs, ['a-first'])
  assert.equal(metrics.counters.get('drop.recent_viewer'), 1)
  assert.equal(statuses.at(-1)?.busy, false)
  assert.equal(statuses.at(-1)?.waiting.length, 0)

  // A pin overrides the cooldown applied on dequeue, never the admission check.
  await c.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'pause' })
  const followup = makeEvent({ id: 'pinned', uid: '2004', text: '补充一句' })
  win.accept(followup)
  win.flush()
  const id = c.operatorStatus.waiting[0].id
  await c.handleCommand({ type: 'QUEUE_CONTROL', op: 'pin', id, requestId: 'pin' })
  win.markReplied(followup)
  await c.handleCommand({ type: 'QUEUE_CONTROL', op: 'resume', requestId: 'resume' })
  assert.deepEqual(runs, ['a-first', 'pinned'])

  // L1: After 8s cooldown (within 90s fairness window), demoted Alice (rank -1) must not overwrite fresh Bob (rank 0) in pending.
  now += initial.viewerCooldownMs + 500
  internal.mutedUntil = now + 500
  win.accept(makeEvent({ id: 'b-fresh', uid: '2002', text: '新观众排队' }))
  win.flush()
  win.accept(makeEvent({ id: 'a-demoted', uid: '1001', text: '旧观众再来' }))
  win.flush()
  assert.equal(internal.pending?.selected.id, 'b-fresh')
  assert.equal(metrics.counters.get('drop.pending_lower_priority'), 1)
  await c.handleCommand({ type: 'QUEUE_CONTROL', op: 'pause', requestId: 'hold' })
  await c.handleCommand({ type: 'QUEUE_CONTROL', op: 'pin', requestId: 'pin-expiring', id: c.operatorStatus.waiting[0].id })
  assert.equal(statuses.at(-1)?.waiting.length, 1)
  assert.equal(statuses.at(-1)?.waiting[0].pinned, true)
  now += replyLimits.chatMs
  t.mock.timers.tick(replyLimits.chatMs)
  assert.equal(statuses.at(-1)?.waiting.length, 0)
  c.close()
  win.close()
})

function webGift(id: string, uid: string, coins: object, giftName = '辣条') {
  return normalizeWorld({
    cmd: 'SEND_GIFT', data: { tid: id, uid, uname: '观众', giftName, num: 1, ...coins },
  }, 1, 'bilibili', '123', makeDummyConfig())!
}

test('Web gift dedup preserves different products and paid status without a transaction ID', () => {
  const gold = { coin_type: 'gold', total_coin: 100, timestamp: 1, giftId: 1 }
  const paid = webGift('', '1', gold)
  const metrics = new Metrics()
  const { window, queue } = waitingWindow(metrics)
  window.accept(webGift('', '1', { ...gold, coin_type: 'silver' }))
  window.accept(paid)
  window.accept(webGift('', '1', { ...gold, giftId: 2 }))
  window.accept(webGift('', '1', { ...gold, giftId: undefined }))
  window.accept(webGift('', '1', { ...gold, tid: undefined }))
  window.flush()
  assert.equal(metrics.counters.get('drop.duplicate_id'), 1)
  assert.equal(queue.count, 3)
  assert.equal(queue.head?.selected.id, paid.id)
  window.close()
  assert.equal(webGift('tx', '1', { ...gold, id: 'other' }).id, 'bilibili:123:tx')
  for (const tid of ['', '  ']) {
    assert.equal(webGift(tid, '1', { ...gold, id: 'a' }).id, 'bilibili:123:a')
    assert.equal(webGift(tid, '1', { ...gold, id: 'b' }).id, 'bilibili:123:b')
  }
})

test('paid gifts merge by source, room, viewer and product, independent of display text', () => {
  const coin = { coin_type: 'gold', total_coin: 100 }
  const product = { ...coin, giftId: '9007199254740993' }
  const first = webGift('a', '1', product)
  const second = webGift('b', '1', product, '新名称')
  const combine = (a: WorldEvent, b: WorldEvent) => {
    const inputs = observedWindow(new Metrics(), () => {}, () => false).inputs
    inputs.accept(a, true, 0)
    inputs.accept(b, true, 0)
    return inputs.combine(a, b)
  }
  assert.equal(combine(first, { ...second, text: 'custom' })?.gift?.count, 2)
  assert.equal(combine(first, webGift('c', '1', { ...coin, gift_id: '9007199254740992' })), null)
  assert.equal(combine(first, webGift('d', '1', coin)), null)
  assert.equal(combine(first, { ...second, source: 'other' }), null)
  assert.equal(combine(first, { ...second, gift: { ...second.gift!, room: '456' } }), null)
  assert.equal(combine(first, { ...second, uid: '2' }), null)
  assert.equal(combine(first, { ...second, tags: ['free_gift'] }), null)
  assert.equal(combine(webGift('e', '1', coin), webGift('f', '1', coin))?.gift?.count, 2)
})

test('an expired filter result does not interrupt idle speech or trigger a filler', async t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const metrics = new Metrics()
  const win = new Window(metrics, () => assert.fail('expired'), () => assert.fail('filler'), undefined, async e => e)
  win.onActivity(() => assert.fail('viewer activity'))
  win.accept(makeEvent())
  now += replyLimits.chatMs
  await Promise.resolve()
  assert.equal(metrics.counters.get('drop.pending_expired'), 1)
  assert.equal(win.hasCandidates, false)
  win.close()
})

test('in-flight paid IDs are protected before filter dispatch and released on removal', async t => {
  const metrics = new Metrics()
  const gift = webGift('G', '1', { coin_type: 'gold', total_coin: 100 })
  const evict = () => win.revoke(Array.from({ length: initial.dedupLimit }, (_, i) => 'other-' + i))
  let calls = 0
  const win = new Window(metrics, () => assert.fail('filtered'), () => false, undefined, async () => {
    calls++
    return null
  })
  t.after(() => win.close())
  win.accept(gift)
  evict()
  win.accept(gift)
  assert.equal(calls, 1)
  await Promise.resolve()
  evict()
  win.accept(gift)
  assert.equal(calls, 2)
})

test('only positive gold gifts receive paid priority and settlement on either input', () => {
  const bridgeGift = (coins: object) => normalizeWorld({
    kind: 'gift', id: 'g', open_id: 'viewer', nickname: '观众', giftName: '小心心', count: 1, ...coins,
  }, 1, 'blivechat-open', '123', makeDummyConfig())!
  const { queue } = waitingWindow()
  for (const gift of [
    webGift('silver', '1', { coin_type: 'silver', total_coin: 100 }),
    webGift('unknown', '1', { total_coin: 100 }),
    webGift('missing', '1', { coin_type: 'gold' }),
    webGift('keyword', '1', {}, '@主播请问'),
    bridgeGift({ totalFreeCoin: 100, totalCoin: 0 }), bridgeGift({}),
    ...[0, -1, Infinity, '100', true].flatMap(amount => [
      webGift('bad', '1', { coin_type: 'gold', total_coin: amount }), bridgeGift({ totalCoin: amount }),
    ]),
  ]) {
    assert.equal(priority(gift), 0)
    queue.settle({ selected: gift, peers: [] }, 'replied')
  }
  assert.deepEqual(queue.snapshot(null, false).recentPaid, [])
  for (const gift of [
    webGift('gold', '1', { coin_type: 'gold', total_coin: 100 }), bridgeGift({ totalCoin: 100, totalFreeCoin: 0 }),
  ]) {
    assert.equal(priority(gift), 3)
    queue.settle({ selected: gift, peers: [] }, 'replied')
  }
  assert.deepEqual(queue.snapshot(null, false).recentPaid.map(item => item.kind), ['gift', 'gift'])
})

test('free gift bursts cannot displace questions within a window or across queued windows', () => {
  const { queue, window: win } = waitingWindow()
  const free = (i: number, uid = String(i + 100)) =>
    webGift('free-' + i, uid, { coin_type: 'silver', total_coin: 100 }, '小心心' + i)
  const question = makeEvent({ uid: '42', text: '明天几点开播？' })
  win.accept(free(0))
  win.accept(question)
  win.accept(free(1, '42'))
  win.flush()
  assert.equal(queue.head?.selected.id, question.id)
  for (let i = 2; i < replyLimits.pending + 5; i++) {
    win.accept(free(i, i === 2 ? '42' : undefined))
    win.flush()
  }
  assert.equal(queue.head?.selected.id, question.id)
  assert.equal(queue.count, replyLimits.chats)
  const waiting = queue.snapshot(null, false).waiting
  assert.equal(waiting[0].kind, 'chat')
  assert.ok(waiting.slice(1).every(item => item.kind === 'gift'))
  queue.clear('operator')
  assert.deepEqual(queue.snapshot(null, false).recentPaid, [])
  win.close()
})

test('free gifts expire as chat and never count towards a paid combo from the same viewer', t => {
  t.mock.method(performance, 'now', () => 10)
  const { queue, window } = waitingWindow()
  const free = webGift('free', '42', { coin_type: 'silver', total_coin: 100 })
  const paid = webGift('paid', '42', { coin_type: 'gold', total_coin: 100 })
  const enqueue = (selected: WorldEvent) => {
    window.accept(selected)
    window.flush()
  }
  enqueue(free)
  assert.equal(queue.head?.selected, free)
  assert.equal(queue.nextExpiry, 10 + replyLimits.chatMs)
  enqueue(paid)
  assert.equal(queue.head?.selected, paid)
  enqueue(webGift('next', '42', { coin_type: 'silver', total_coin: 100 }))
  queue.refresh(10 + replyLimits.chatMs)
  assert.equal(queue.count, 1)
  assert.equal(queue.head?.selected.text, '送出 辣条 ×1')
  assert.equal(queue.nextExpiry, 10 + replyLimits.paidMs)
  queue.clear('operator')
  assert.deepEqual(queue.snapshot(null, false).recentPaid.map(item => item.outcome), ['cancelled'])
})

test('gift combos retain their FIFO position and take the latest peer window and expiry', t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const { queue, window } = waitingWindow()
  const gift = (id: string, uid: string, arrived: number) => {
    now = arrived
    window.accept(makeEvent({ id, uid, ts: arrived, tags: ['gift'], text: '送出 玫瑰 ×1' }))
    window.accept(makeEvent({ id: 'peer-' + id }))
    now++
    window.flush()
    return queue.snapshot(null, false).waiting.at(-1)!.id
  }
  const first = gift('first', 'a', 100)
  const second = gift('second', 'b', 200)
  gift('combo', 'a', 300)
  assert.deepEqual(queue.snapshot(null, false).waiting.map(row => row.id), [first, second])
  assert.ok(queue.head && !isChat(queue.head))
  assert.equal(queue.head?.selected.text, '送出 玫瑰 ×2')
  assert.equal(queue.head?.arrived, 300)
  assert.equal(queue.head?.decidedAt, 301)
  assert.equal(queue.head.candidates.groups()[0][0].id, 'peer-combo')
  queue.refresh(200 + replyLimits.paidMs)
  assert.equal(queue.count, 1)
  assert.equal(queue.head?.id, first)
  queue.refresh(300 + replyLimits.paidMs)
  assert.equal(queue.count, 0)

  // Retrying a taken gift can merge it into a later combo after a same-window peer.
  const original = queue.find(gift('old', 'a', 400))!
  const peer = queue.find(gift('peer', 'b', 400))!
  assert.ok(!isChat(original))
  const launched = queue.next(queue.refresh(now), 0)!
  assert.equal(launched.selected, original.selected)
  const newer = gift('new', 'a', 500)
  queue.requeue(launched, queue.refresh(now))
  assert.equal(queue.head?.selected.id, 'new')
  assert.equal(queue.head?.selected.text, '送出 玫瑰 ×2')
  queue.pin(peer, true)
  assert.equal(queue.head?.id, peer.id)
  queue.pin(peer, false)
  assert.equal(queue.head?.id, newer)
  queue.refresh(500 + replyLimits.chatMs - 1)
  assert.equal(queue.head.candidates.groups()[0][0].id, 'peer-new')
  queue.refresh(500 + replyLimits.chatMs)
  assert.equal(queue.head.candidates.events.length, 0)
  queue.refresh(400 + replyLimits.paidMs)
  assert.equal(queue.count, 1)
  assert.equal(queue.head?.id, newer)
  queue.refresh(500 + replyLimits.paidMs)
  assert.equal(queue.count, 0)
})

test('only the first split gift replaces a waiting peer group', t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const metrics = new Metrics()
  const { queue, window } = waitingWindow(metrics)
  t.after(() => window.close())
  const pack = (count: number, peer: string) => {
    window.accept(makeEvent({ uid: peer, text: peer }))
    for (let i = 0; i < count; i++)
      window.accept(makeEvent({ id: peer + i, uid: 'G', tags: ['gift'], text: '送出 玫瑰 ×1' }))
    window.flush()
    now += 500
  }
  pack(40, 'A')
  const selection = queue.refresh(now)
  const active = queue.next(selection, 0)!
  pack(40, 'B')
  queue.requeue(active, queue.refresh(now))
  pack(28, 'C')
  const waiting = queue.snapshot(null, false).waiting
  assert.deepEqual(waiting.map(row => [row.text, queue.find(row.id)?.candidates.events.map(e => e.uid)]),
    [['送出 玫瑰 ×64', ['C']], ['送出 玫瑰 ×44', ['B']]])
  assert.equal(metrics.counters.get('queue.discarded_inputs'), 1)
  queue.refresh(100_500 + replyLimits.chatMs)
  assert.equal(queue.find(waiting[1].id)?.candidates.events.length, 0)
})

for (const paid of [false, true]) test('a failed promotion leaves existing peers in place, paid=' + paid, t => {
  const metrics = new Metrics()
  const { queue, window } = waitingWindow(metrics)
  t.after(() => window.close())
  const limit = paid ? replyLimits.pending : replyLimits.chats
  for (let i = 0; i < limit; i++) {
    window.accept(makeEvent({ id: 'main' + i, uid: 'u' + i, text: 'q' + i, tags: [paid ? 'sc' : 'keyword'] }))
    if (!i) window.accept(makeEvent({ id: 'peer', uid: 'X', text: 'same' }))
    window.flush()
  }
  const id = queue.snapshot(null, false).waiting.find(row => row.text === 'q0')!.id
  if (paid) window.accept(makeEvent({ uid: 'G', tags: ['gift'], text: '送出 玫瑰 ×1' }))
  window.accept(makeEvent({ uid: paid ? 'X' : 'Y', text: paid ? 'updated' : 'same' }))
  window.flush()
  assert.equal(queue.count, limit)
  const voters = queue.find(id)!.candidates.events
  assert.ok(voters.some(event => event.id === 'peer'))
  assert.equal(voters.some(event => event.uid === 'Y'), !paid)
  const chats = metrics.traces.list('recent').filter(row => row.kind === 'chat')
  assert.equal(chats.filter(row => row.outcome === 'pending_lower_priority').length, Number(paid))
})

for (const order of ['chat-first', 'gift-first', 'transferred']) test('a free gift cannot admit a demoted viewer: ' + order, t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const metrics = new Metrics()
  const { queue, window } = waitingWindow(metrics)
  t.after(() => window.close())
  const free = webGift('free', '100', { coin_type: 'silver', total_coin: 100 })
  const recent = makeEvent({ uid: 'R', text: order === 'transferred' ? free.text : 'repeat' })
  window.markReplied(recent)
  now += initial.viewerCooldownMs + 1
  window.accept(makeEvent({ uid: 'A', text: 'fresh' }))
  if (order === 'transferred') window.accept(recent)
  window.flush()
  if (order === 'chat-first') window.accept(recent)
  window.accept(free)
  if (order === 'gift-first') window.accept(recent)
  window.flush()
  for (const id of ['A', free.uid]) {
    const selection = queue.refresh(now)
    assert.equal(queue.next(selection)?.selected.uid, id)
  }
  assert.equal(metrics.counters.get('queue.discarded_inputs') ?? 0, order === 'transferred' ? 0 : 1)
})

test('fallback votes cannot expand one batch beyond the question limit', t => {
  const { window, queue } = waitingWindow()
  t.after(() => window.close())
  for (let i = 0; i < initial.windowSize * 3; i++) {
    window.accept(makeEvent({ uid: 'u' + i, text: 'P' + i }))
    window.accept(makeEvent({ uid: 'u' + i, text: 'Q' }))
  }
  window.flush()
  for (const row of queue.snapshot(null, false).waiting)
    assert.ok(queue.find(row.id)!.candidates.groups().length <= initial.windowSize)
})

test('blocked ninth votes cannot compress the sole eligible speaker', t => {
  const metrics = new Metrics()
  const { window, queue } = waitingWindow(metrics)
  t.after(() => window.close())
  for (let i = 0; i < initial.windowSize; i++)
    window.accept(makeEvent({ uid: 'u' + i, text: '@host', tags: ['mention'] }))
  window.flush()
  const valid = makeEvent({ uid: 'valid', text: 'Q' })
  window.accept(valid)
  for (let i = 0; i < initial.windowSize; i++) window.accept(makeEvent({ uid: 'u' + i, text: 'Q' }))
  window.flush()
  assert.ok(queue.snapshot(null, false).waiting.some(row => queue.find(row.id)?.selected === valid))
  assert.equal(metrics.counters.get('queue.discarded_inputs') ?? 0, 0)
})

test('a defeated chat cannot revive its covered same-window free gift', t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const { window, queue } = waitingWindow()
  t.after(() => window.close())
  const old = webGift('old', '101', { coin_type: 'silver' })
  window.markReplied(old)
  now += 10_000
  window.accept(makeEvent({ uid: 'A', text: '@host', tags: ['mention'] }))
  window.flush()
  window.accept(old)
  window.accept(webGift('new', '102', { coin_type: 'silver' }))
  window.accept(makeEvent({ uid: old.uid, text: 'unrelated' }))
  window.flush()
  window.accept(makeEvent({ uid: '102', tags: ['sc'] }))
  window.flush()
  const rows = queue.snapshot(null, false).waiting.map(row => queue.find(row.id)!)
  assert.deepEqual(rows.map(row => row.selected.uid), ['102', 'A'])
  assert.ok(!rows.some(row => row.candidates.has(old)))
})

for (const role of ['gift', 'incumbent', 'uncontested']) test('eligibility before the eighth same-text vote, ' + role, t => {
  const metrics = new Metrics()
  const { queue, window } = waitingWindow(metrics)
  t.after(() => window.close())
  const leader = makeEvent({ uid: 'U', text: 'T', tags: role === 'incumbent' ? ['chat'] : ['free_gift'] })
  const recent = (e: WorldEvent) => window.viewers.markReplied(e, performance.now() - 10_000)
  if (role === 'incumbent') recent(leader)
  window.accept(leader)
  window.flush()
  const original = queue.head!.id
  if (role !== 'uncontested') {
    window.accept(makeEvent({ uid: 'K', text: '@host', tags: ['mention'] }))
    window.flush()
  }
  for (const uid of 'ABCDEFGH') {
    const event = makeEvent({ uid, text: 'T' })
    recent(event)
    window.accept(event)
  }
  window.flush()
  if (role === 'uncontested') {
    assert.equal(queue.head!.selected.uid, 'H')
    assert.equal(queue.head!.candidates.events.length, 8)
  } else {
    assert.deepEqual(queue.find(original)?.candidates.events, [leader])
    assert.equal(metrics.counters.get('queue.discarded_inputs') ?? 0, 0)
  }
})

for (const support of ['soft', 'normal', 'squeezed']) test('only surviving old sources sustain a separate seat: ' + support, t => {
  t.mock.method(performance, 'now', () => 100_000)
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  const prior = makeEvent({ uid: 'S', text: 'Q' })
  if (support === 'soft') window.viewers.markReplied(prior, 90_000)
  window.accept(prior)
  window.accept(makeEvent({ uid: 'A', text: 'Q' }))
  window.flush()
  window.accept(makeEvent({ uid: 'A', text: 'P', tags: ['mention'] }))
  if (support === 'squeezed') {
    for (let i = 0; i < 8; i++) window.accept(makeEvent({ uid: String(i), text: 'Q' }))
  } else window.accept(makeEvent({ uid: 'B', text: 'Q', tags: ['free_gift'] }))
  window.flush()
  const expected = support === 'normal' ? ['A', 'S'] : ['A']
  assert.deepEqual(queue.snapshot(null, false).waiting.map(r => queue.find(r.id)!.selected.uid), expected)
  if (expected.length === 1) assert.ok(queue.head!.candidates.events.some(e => e.text === 'Q'))
})

test('an ineligible same-text reserve cannot prevent the incumbent from reusing a seat', t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  const k = makeEvent({ uid: 'K', text: 'K' })
  window.viewers.markReplied(k, now - initial.dedupMs + 1_000)
  window.accept(k); window.flush()
  for (const uid of ['S', 'A']) {
    const e = makeEvent({ uid, text: 'Q' })
    window.viewers.markReplied(e, now - 10_000)
    window.accept(e)
  }
  window.flush()
  now += 1_200
  window.accept(makeEvent({ uid: 'A', text: 'P' })); window.flush()
  assert.deepEqual(queue.snapshot(null, false).waiting.map(r => r.text), ['K', 'P'])
})

test('a failed update cannot reserve seats for ineligible voters on a different topic', t => {
  for (const extra of [false, true]) {
    const { queue, window } = waitingWindow()
    t.after(() => window.close())
    const ask = (uid: string, text: string, tags: WorldEvent['tags'] = ['chat']) =>
      window.accept(makeEvent({ uid, text, tags }))
    for (const uid of 'ABCDEFGH') {
      window.viewers.markReplied(makeEvent({ uid }), performance.now() - 10_000)
      ask(uid, 'T')
    }
    window.flush()
    ask('R', 'W', ['free_gift'])
    window.flush()
    ask('U', 'X', ['free_gift'])
    window.flush()
    ask('K', '@K', ['mention'])
    ask('R', 'T', ['free_gift'])
    ask('U', 'other')
    if (extra) ask('U', '@Y', ['mention'])
    for (const uid of 'abcdefgh') ask(uid, '@Y', ['mention'])
    window.flush()
    const events = queue.snapshot(null, false).waiting.flatMap(row => queue.find(row.id)!.candidates.events)
    assert.deepEqual(events.filter(e => e.text === 'T').map(e => e.uid), ['H', 'R'])
  }
})

test('new votes from an evicted seat compete with all other followers in their own order', t => {
  const tick = windowClock(t)
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  for (const uid of ['K', 'L']) {
    window.accept(makeEvent({ uid, text: '@' + uid, tags: ['mention'] }))
    window.flush()
  }
  for (const uid of 'AB') window.accept(makeEvent({ uid, text: uid }))
  window.flush()
  for (const text of 'BA123456') {
    const e = makeEvent({ uid: 'new' + text, text })
    window.viewers.markReplied(e, performance.now() - 10_000)
    window.accept(e)
  }
  assert.ok(window.hasCandidates)
  window.accept(makeEvent({ uid: 'Z', text: '@Z', tags: ['mention'] }))
  tick(49)
  assert.equal(window.hasCandidates, true)
  tick(1)
  assert.equal(window.hasCandidates, false)
  const groups = queue.head!.candidates.groups()
  assert.deepEqual(groups.map(([event]) => event.text), ['@Z', ...'BA12345'])
  assert.equal(groups.flat().length, 8)
})

test('a vote sent to the evicted slot cannot replace a surviving peer', t => {
  const metrics = new Metrics()
  const { window, queue } = waitingWindow(metrics)
  t.after(() => window.close())
  const old = makeEvent({ uid: 'A', text: 'W' })
  window.accept(makeEvent({ uid: 'B', text: 'Q' }))
  window.flush()
  for (const uid of 'KLZ') {
    window.accept(makeEvent({ uid, id: uid, text: '@' + uid, tags: ['mention'] }))
    if (uid === 'K') window.accept(old)
    if (uid === 'Z') window.accept(makeEvent({ uid: 'A', text: 'Q' }))
    window.flush()
  }
  queue.revoke(new Set(['K']), performance.now())
  assert.ok(queue.snapshot(null, false).waiting.some(row => queue.find(row.id)?.selected === old))
  assert.equal(metrics.counters.get('queue.discarded_inputs'), 1)
})

test('a failed re-election cannot remove a vote from a different waiting group', t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const metrics = new Metrics()
  const { window, queue } = waitingWindow(metrics)
  t.after(() => window.close())
  const old = makeEvent({ uid: 'R', text: 'P' })
  window.markReplied(old)
  now += 10_000
  window.accept(makeEvent({ uid: 'K', text: '@one', tags: ['mention'] }))
  window.accept(old)
  window.flush()
  window.accept(makeEvent({ uid: 'S', text: 'Q' }))
  window.flush()
  window.accept(makeEvent({ uid: 'Z', text: '@two', tags: ['mention'] }))
  window.accept(makeEvent({ uid: 'S', text: '@one', tags: ['mention'] }))
  window.accept(makeEvent({ uid: 'R', text: 'Q' }))
  window.flush()
  assert.ok(queue.snapshot(null, false).waiting.some(row => queue.find(row.id)?.candidates.has(old)))
  assert.equal(metrics.counters.get('queue.discarded_inputs'), 1)
})

for (const paid of [false, true]) test('a compressed alternative cannot mask the last rejected source, paid=' + paid, t => {
  const metrics = new Metrics()
  const { window, queue } = waitingWindow(metrics)
  t.after(() => window.close())
  window.accept(makeEvent({ uid: 'X', text: '@host', tags: ['mention'] }))
  window.flush()
  if (paid) window.accept(makeEvent({ uid: 'S', tags: ['sc'] }))
  window.accept(makeEvent({ uid: 'X', text: 'Q' }))
  window.accept(makeEvent({ uid: 'Y', text: 'Q' }))
  window.accept(makeEvent({ uid: 'Y', text: 'Z', tags: ['keyword'] }))
  window.flush()
  assert.equal(queue.count, 2)
  assert.equal(metrics.counters.get('queue.discarded_inputs'), 1)
})

for (const loss of ['skip', 'expiry', 'overflow', 'update'])
test('a question survives with its SC peer on ' + loss, t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const metrics = new Metrics()
  const { window, queue } = waitingWindow(metrics)
  t.after(() => window.close())
  window.accept(makeEvent({ uid: 'B', text: 'Q' }))
  window.flush()
  const original = queue.head!
  now += 500
  const peer = makeEvent({ uid: 'A', text: 'Q' })
  window.accept(makeEvent({ uid: 'S', tags: ['sc'] }))
  window.accept(peer)
  window.flush()
  const sc = queue.head!
  if (loss === 'skip') queue.advance(window.viewers.at(now), false, { op: 'skip', id: original.id })
  else if (loss === 'expiry') queue.refresh(now += replyLimits.chatMs - 500)
  else for (const uid of loss === 'update' ? 'B' : 'XYZ') {
    window.accept(makeEvent({ uid, text: '@' + uid, tags: ['mention'] }))
    window.flush()
  }
  assert.equal(queue.find(original.id), undefined)
  assert.ok(sc.candidates.has(peer))
  if (loss === 'skip') assert.equal(metrics.counters.get('drop.operator'), 1)
  if (loss === 'expiry') assert.equal(metrics.counters.get('drop.pending_expired'), 1)
  if (loss === 'overflow') assert.equal(metrics.counters.get('drop.pending_replaced'), 1)
  assert.equal(metrics.counters.get('queue.discarded_inputs') ?? 0, 0)
  queue.refresh(now + replyLimits.chatMs)
  assert.equal(metrics.counters.get('queue.discarded_inputs'), loss === 'update' ? 2 : loss === 'overflow' ? 4 : 1)
})

for (const loss of ['before', 'revoke', 'sc', 'expiry', 'both revoked'])
test('a demoted peer must qualify again after losing the ordinary speaker: ' + loss, t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const { window, queue } = waitingWindow()
  t.after(() => window.close())
  const free = webGift('f', '102', { coin_type: 'silver' })
  const recent = makeEvent({ uid: 'R', text: 'unrelated' })
  const main = makeEvent({ uid: 'S', id: 's', text: free.text })
  window.markReplied(recent)
  now += 10_000
  if (loss === 'expiry') {
    window.accept(makeEvent({ uid: 'J', text: '@first', tags: ['mention'] }))
    window.accept(main)
    window.flush()
    now += 500
  }
  window.accept(makeEvent({ uid: 'K', id: 'k', text: '@host', tags: ['mention'] }))
  window.flush()
  if (loss !== 'expiry') window.accept(main)
  window.accept(free)
  window.accept(recent)
  if (loss === 'before') window.revoke(['s'])
  window.flush()
  if (loss === 'revoke') queue.revoke(new Set(['s']), now)
  if (loss === 'both revoked') queue.revoke(new Set(['s', 'k']), now)
  if (loss === 'sc') {
    window.accept(makeEvent({ uid: 'S', tags: ['sc'] }))
    window.flush()
  }
  if (loss === 'expiry') now += replyLimits.chatMs - 500
  const leads: WorldEvent[] = []
  while (queue.count) {
    const next = queue.next(queue.refresh(now))
    if (next) leads.push(next.selected)
  }
  // With no competing speaker left, soft demotion alone cannot suppress the reply.
  assert.equal(leads.at(-1), loss === 'both revoked' ? recent : free)
  assert.equal(leads.includes(recent), loss === 'both revoked')
})

for (const order of ['AB', 'BA']) test('ownership follows the new question regardless of its speaker: ' + order, t => {
  const metrics = new Metrics()
  const { window, queue } = waitingWindow(metrics)
  t.after(() => window.close())
  window.accept(makeEvent({ uid: 'B', text: 'Q' }))
  window.flush()
  for (const uid of order) window.accept(makeEvent({ uid, text: '@host', tags: ['mention'] }))
  const peer = makeEvent({ uid: 'C', text: 'Q' })
  window.accept(peer)
  window.flush()
  assert.equal(queue.count, 1)
  assert.equal(queue.head?.selected.uid, order.at(-1))
  assert.ok(queue.head?.candidates.has(peer))
  assert.equal(metrics.counters.get('queue.discarded_inputs') ?? 0, 0)
})

for (const pin of [false, true]) test('a rejected repeat does not count a surviving question as lost, pin=' + pin, t => {
  const metrics = new Metrics()
  const { window, queue } = waitingWindow(metrics)
  t.after(() => window.close())
  const repeat = webGift('f', '100', { coin_type: 'silver' })
  if (!pin) window.accept(makeEvent({ uid: 'K', text: '@host', tags: ['mention'] }))
  for (let i = 0; i < initial.windowSize; i++) window.accept(makeEvent({ uid: 'u' + i, text: repeat.text }))
  window.flush()
  if (pin) queue.pin(queue.head!, true)
  const before = queue.snapshot(null, false).waiting[0]
  window.accept(pin ? makeEvent({ uid: queue.head!.selected.uid, text: repeat.text }) : repeat)
  window.flush()
  assert.equal(queue.head?.id, before.id)
  assert.equal(metrics.traces.list('recent').filter(row => row.outcome === (pin ? 'pending_lower_priority' : 'compressed')).length, 1)
  assert.equal(metrics.counters.get('queue.discarded_inputs') ?? 0, 0)
})

for (const move of [false, true]) test('a promoted peer does not consume a different question, move=' + move, t => {
  const { window, queue } = waitingWindow()
  t.after(() => window.close())
  window.accept(makeEvent({ uid: 'A', text: '@host', tags: ['mention'] }))
  window.accept(makeEvent({ uid: 'Y', text: 'promoted', tags: ['keyword'] }))
  window.flush()
  window.accept(makeEvent({ uid: 'B', text: 'Q' }))
  window.flush()
  const original = queue.snapshot(null, false).waiting[1]
  if (move) window.accept(makeEvent({ uid: 'B', text: 'side' }))
  window.accept(makeEvent({ uid: 'C', text: 'Q' }))
  window.accept(makeEvent({ uid: 'Z', text: 'promoted' }))
  window.flush()
  const waiting = queue.snapshot(null, false).waiting
  assert.deepEqual(waiting.map(row => queue.find(row.id)!.selected.uid), move ? ['A', 'Y'] : ['A', 'Y', 'B'])
  // A move to a different peer question does not allow C to recreate an independent Q.
  assert.equal(waiting.some(row => row.id === original.id), !move)
  const target = queue.find(waiting[move ? 1 : 2].id)!
  assert.deepEqual(target.candidates.groups().map(g => g.map(e => e.uid)), move
    ? [['Y', 'Z'], ['B'], ['C']] : [['B', 'C']])
})

for (const source of ['same window', 'matching gift', 'matching demoted peer'])
test('transferred primary determines peer admission: ' + source, t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const { window, queue } = waitingWindow()
  t.after(() => window.close())
  const free = webGift('f', '100', { coin_type: 'silver' })
  const indirect = source === 'matching demoted peer'
  const ordinary = makeEvent({ uid: 'S', text: indirect ? 'side' : free.text })
  const recent = makeEvent({ uid: 'R', text: 'side' })
  window.markReplied(recent)
  now += 10_000
  window.accept(makeEvent({ uid: 'K', text: '@host', tags: ['mention'] }))
  if (source === 'same window') window.flush()
  window.accept(ordinary)
  if (source !== 'same window') window.flush()
  window.accept(free)
  window.accept(recent)
  window.flush()
  const [first, second] = queue.snapshot(null, false).waiting
  assert.equal(queue.find(second.id)?.selected, indirect ? free : ordinary)
  assert.equal(queue.find(second.id)?.candidates.has(recent), !indirect)
  assert.equal(queue.find(first.id)?.candidates.has(ordinary), indirect)
})

for (const reverse of [false, true]) test('a rejected demoted update cannot block an older transfer, reverse=' + reverse, t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const metrics = new Metrics()
  const { window, queue } = waitingWindow(metrics)
  t.after(() => window.close())
  const old = webGift('old', '101', { coin_type: 'silver' })
  const free = webGift('f', '102', { coin_type: 'silver' })
  const update = makeEvent({ uid: old.uid, text: 'side' })
  window.markReplied(old)
  now += 10_000
  window.accept(makeEvent({ uid: 'X', text: 'other' }))
  window.accept(old)
  window.flush()
  for (const event of reverse ? [update, free] : [free, update]) window.accept(event)
  window.flush()
  assert.equal(metrics.counters.get('queue.discarded_inputs'), 1)
  window.accept(makeEvent({ uid: free.uid, tags: ['sc'] }))
  window.flush()
  assert.ok(queue.snapshot(null, false).waiting.some(row => queue.find(row.id)?.selected === old))
})

for (const across of [false, true]) for (const size of [7, 8])
test(`capacity rejection preserves the viewer's previous message, across=${across}, size=${size}`, t => {
  const { window, queue } = waitingWindow()
  t.after(() => window.close())
  const old = webGift('old', '101', { coin_type: 'silver' }, '玫瑰')
  const update = webGift('new', '101', { coin_type: 'silver' })
  window.accept(makeEvent({ uid: 'X', text: '@host', tags: ['mention'] }))
  window.accept(old)
  if (across) window.flush()
  for (let i = 0; i < size; i++) window.accept(makeEvent({ uid: 'u' + i, text: update.text }))
  if (across) window.flush()
  window.accept(update)
  window.flush()
  const kept = queue.snapshot(null, false).waiting.flatMap(row => queue.find(row.id)!.candidates.events)
  assert.equal(kept.includes(old), size === 8)
  assert.equal(kept.includes(update), size === 7)
})

for (const first of ['ordinary', 'pinned', 'keyword']) for (const other of [false, true])
test(`full question keeps the newest eligible eight without extending expiry, first=${first}, other=${other}`, t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const metrics = new Metrics()
  const { window, queue } = waitingWindow(metrics)
  t.after(() => window.close())
  const oldest = makeEvent({ uid: 'u0', text: 'Q', tags: [first === 'keyword' ? 'keyword' : 'chat'] })
  window.accept(oldest)
  if (first === 'pinned') {
    window.flush()
    queue.pin(queue.head!, true)
  }
  for (let i = 1; i < initial.windowSize; i++) window.accept(makeEvent({ uid: 'u' + i, text: 'Q' }))
  window.flush()
  now += 10_000
  const fresh = makeEvent({ uid: 'D', text: 'Q' })
  window.accept(fresh)
  if (other) window.accept(makeEvent({ uid: 'K', text: '@host', tags: ['mention'] }))
  window.flush()
  const old = queue.snapshot(null, false).waiting.find(row => row.text === 'Q')!
  const kept = queue.find(old.id)!.candidates.events
  assert.equal(kept.length, initial.windowSize)
  assert.ok(kept.includes(fresh))
  assert.equal(kept.includes(oldest), first !== 'ordinary')
  assert.equal(kept.some(event => event.uid === 'u1'), first === 'ordinary')
  assert.equal(old.pinned, first === 'pinned')
  now += 5_000
  queue.refresh(now)
  const next = queue.snapshot(null, false).waiting.find(row => row.text === 'Q')!
  assert.equal(queue.find(next.id)?.selected, fresh)
  assert.equal(next.remainingMs, 10_000)
  assert.equal(next.pinned, false)
  assert.equal(metrics.counters.get('queue.discarded_inputs') ?? 0, 0)
})

for (const extra of [false, true]) test('two reserves can change speakers in the same window, extra=' + extra, t => {
  const metrics = new Metrics()
  const { queue, window } = waitingWindow(metrics)
  t.after(() => window.close())
  window.accept(makeEvent({ uid: 'A', text: 'first', tags: ['mention'] }))
  window.flush()
  window.accept(makeEvent({ uid: 'B', text: 'second', tags: ['keyword'] }))
  window.flush()
  window.accept(makeEvent({ uid: 'B', text: 'first', tags: ['keyword'] }))
  window.accept(makeEvent({ uid: 'C', text: 'second' }))
  if (extra) window.accept(webGift('free', '100', { coin_type: 'silver', total_coin: 100 }))
  window.flush()
  const waiting = queue.snapshot(null, false).waiting
  assert.deepEqual(waiting.map(row => queue.find(row.id)?.candidates.events.map(e => e.uid)),
    extra ? [['A', 'B'], ['C'], ['100']] : [['A', 'B'], ['C']])
  queue.refresh(performance.now())
  assert.deepEqual(queue.snapshot(null, false).waiting.map(row => row.id), waiting.map(row => row.id))
  assert.equal(metrics.counters.get('queue.discarded_inputs') ?? 0, 0)
})

for (const sibling of ['different', 'same', 'paid', 'paid-repeat']) test('partial rejection counts lost questions: ' + sibling, t => {
  const metrics = new Metrics()
  const { queue, window } = waitingWindow(metrics)
  t.after(() => window.close())
  window.accept(makeEvent({ uid: 'B', text: 'original', tags: ['mention'] }))
  window.flush()
  window.accept(makeEvent({ uid: 'B', text: sibling === 'paid-repeat' ? 'original' : 'update' }))
  window.accept(makeEvent({ uid: 'C', text: sibling === 'same' ? 'update' : 'new', tags: [sibling.startsWith('paid') ? 'sc' : 'chat'] }))
  window.flush()
  assert.equal(queue.count, 2)
  assert.equal(metrics.traces.list('recent').filter(row => row.outcome === 'pending_lower_priority').length, 1)
  assert.equal(metrics.counters.get('queue.discarded_inputs') ?? 0, sibling === 'same' || sibling === 'paid-repeat' ? 0 : 1)
})

for (const count of [7, 8]) for (const reversed of [false, true])
test(`a second full question can restore a previous speaker, T=${count}, reversed=${reversed}`, t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  const ask = (uid: string, text: string) => makeEvent({ uid, text, tags: [text === 'T' ? 'mention' : 'chat'] })
  const peer = ask('R', 'Q')
  window.markReplied(peer)
  now += 10_000
  window.accept(ask('P', 'W'))
  window.flush()
  queue.pin(queue.head!, true)
  window.accept(ask('S', 'Q'))
  window.accept(makeEvent({ uid: 'G', text: 'Q', tags: ['free_gift'] }))
  window.flush()
  const prior = queue.snapshot(null, false).waiting[1].id
  window.accept(peer)
  for (const uid of reversed ? 'ZS' : 'SZ') window.accept(ask(uid, 'W'))
  window.accept(ask('Z', 'T'))
  for (const uid of 'abcdef') window.accept(ask(uid, 'W'))
  for (let i = 0; i < count; i++) window.accept(ask(String(i), 'T'))
  window.flush()
  const restored = count === 8 && !reversed
  const ids = queue.snapshot(null, false).waiting.map(row => row.id)
  assert.equal(ids.includes(prior), restored)
  const members = ids.map(id => queue.find(id)!.candidates.events.map(e => e.uid).sort().join(''))
  assert.equal(members[0], (restored ? 'PZ' : 'PS') + 'abcdef')
  assert.equal(members[2], restored ? 'GRS' : 'G')
  queue.refresh(now)
  assert.deepEqual(queue.snapshot(null, false).waiting.map(row => row.id), ids)
})

test('a discarded overflow trial neither selects a peer nor closes a mixed window', t => {
  const tick = windowClock(t)
  const metrics = new Metrics()
  const { queue, window } = waitingWindow(metrics)
  t.after(() => window.close())
  const finish = t.mock.method(metrics.traces, 'finish')
  const sc = (uid: string) => makeEvent({ uid, tags: ['sc'], text: uid })
  for (const uid of 'ABCDE') window.accept(sc(uid))
  window.flush()
  const accepted = sc('F')
  const rejected = sc('G')
  window.accept(accepted)
  window.accept(rejected)
  for (const uid of 'ijklmn') window.accept(makeEvent({ uid, text: uid }))
  assert.equal(queue.count, 5)
  assert.equal(finish.mock.callCount(), 0)
  window.accept(makeEvent({ uid: 'o', text: 'o' }))
  tick(49)
  assert.equal(window.hasCandidates, true)
  tick(1)
  assert.equal(window.hasCandidates, false)
  const id = queue.snapshot(null, false).waiting.at(-1)!.id
  assert.equal(queue.find(id)!.selected, accepted)
  assert.equal(queue.find(id)!.candidates.groups().length, 7)
  assert.deepEqual(finish.mock.calls.map(c => c.arguments.slice(0, 2)), [[rejected, 'overflow']])
})

test('only a surviving exchange can prevent an earlier question from winning', t => {
  for (const extra of ['none', 'first', 'last', 'intact']) {
    const { queue, window } = waitingWindow()
    t.after(() => window.close())
    for (const uid of 'EFGH') window.accept(makeEvent({ uid, tags: ['sc'] }))
    window.flush()
    window.accept(makeEvent({ uid: 'A', text: 'A' }))
    window.accept(makeEvent({ uid: 'D', text: 'P' }))
    window.flush()
    window.accept(makeEvent({ uid: 'B', text: 'B' }))
    window.flush()
    const other = makeEvent({ uid: 'C', text: 'C' })
    if (extra === 'first' || extra === 'intact') window.accept(other)
    window.accept(makeEvent({ uid: 'A', text: 'B' }))
    window.accept(makeEvent({ uid: 'B', text: 'A' }))
    if (extra !== 'intact') window.accept(makeEvent({ uid: 'D', text: 'D' }))
    if (extra === 'last') window.accept(other)
    window.flush()
    const chats = queue.snapshot(null, false).waiting.slice(4)
    // The two new representatives beat C on recency. D displaces one
    // of them, so the whole window must compete again in question order.
    // On a broken exchange D:P is the independent successor on A's seat.
    // D cannot abandon a confirmed lead just to follow the winner.
    const groups = chats.map(row => queue.find(row.id)!.candidates.events.map(e => e.uid + ':' + e.text))
    assert.deepEqual(groups, extra === 'intact' ? [['B:A', 'D:P'], ['A:B']] :
      extra === 'first' ? [['C:C', 'A:B', 'B:A'], ['D:P']] :
      extra === 'last' ? [['A:B', 'B:A', 'C:C'], ['D:P']] : [['A:B', 'B:A'], ['D:P']])
  }
})

test('a temporarily missing peer gets its new owner after all transfers resolve', t => {
  for (const alternate of [false, true]) {
    const { queue, window } = waitingWindow()
    t.after(() => window.close())
    const ask = (uid: string, text: string) => window.accept(makeEvent({ uid, text }))
    ask('A', 'P')
    window.flush()
    queue.pin(queue.head!, true)
    ask('B', 'Q')
    ask('X', 'T')
    window.flush()
    ask('C', 'S')
    window.flush()
    window.viewers.markReplied(makeEvent({ uid: 'B' }), performance.now() - 10_000)
    window.accept(makeEvent({ uid: 'E', text: '@host', tags: ['mention'] }))
    ask('D', 'S')
    ask('B', 'P')
    if (alternate) ask('R', 'Q')
    ask('R', 'T')
    window.flush()
    const rows = queue.snapshot(null, false).waiting
    assert.deepEqual(rows.map(r => r.text), ['P', '@host', 'T'])
    assert.deepEqual(queue.find(rows[2].id)!.candidates.events.map(e => e.uid), ['R', 'X'])
  }
})

test('a promoted reserve cannot also sponsor a second independent position', t => {
  for (const alternate of [false, true]) {
    const { queue, window } = waitingWindow()
    t.after(() => window.close())
    const ask = (uid: string, text: string) => window.accept(makeEvent({ uid, text }))
    ask('A', 'P')
    window.flush()
    ask('B', 'Q')
    ask('X', 'T')
    window.flush()
    ask('C', 'S')
    window.flush()
    for (const uid of 'AC') window.viewers.markReplied(makeEvent({ uid }), performance.now() - 10_000)
    ask('X', 'P')
    ask('C', 'Q')
    ask('C', 'T')
    ask('A', 'P')
    ask('B', 'T')
    if (alternate) ask('A', 'Q')
    ask('A', 'S')
    window.flush()
    assert.equal(queue.count, 1)
    assert.equal(queue.head!.selected.uid, 'X')
    assert.deepEqual(queue.head!.candidates.groups().map(group => group.map(e => e.uid + e.text)),
      [['XP'], ['BT', 'CT'], ['AS']])
  }
})

for (const repeat of [false, true]) test('direct peer transfers do not reopen a rejected topic, repeat=' + repeat, t => {
  const tick = windowClock(t)
  const metrics = new Metrics()
  const { queue, window } = waitingWindow(metrics)
  t.after(() => window.close())
  const ask = (uid: string, text: string) =>
    window.accept(makeEvent({ uid, text, tags: [text.startsWith('@') ? 'mention' : 'chat'] }))
  ask('N', 'other')
  window.flush()
  ask('A', '@Q')
  // v0 can open the first replacement alone. Each next pair has
  // a direct creator after the preceding group has moved.
  for (let i = 0; i < 10; i++) ask('v' + i, 'old' + Math.ceil(i / 2))
  ask('E', 'P')
  assert.equal(window.hasCandidates, false)
  ask('Z', '@Q')
  ask('Y', '@W')
  if (repeat) ask('E', 'P') // displaced by the eight newer P votes either way
  for (const uid of 'abcdefgh') ask(uid, 'P')
  for (let i = 0; i < 9; i++) ask('v' + i, 'new' + Math.floor(i / 2))
  assert.equal(window.hasCandidates, true)
  ask('v9', 'new4')
  tick(399)
  assert.equal(window.hasCandidates, true)
  tick(1)
  assert.equal(window.hasCandidates, false)
  assert.equal(queue.count, 2)
  assert.equal(queue.head!.selected.uid, 'Z')
  const groups = queue.head!.candidates.groups()
  assert.deepEqual(groups.map(g => g[0].text), ['@Q', 'P', 'new0', 'new1', 'new2', 'new3', 'new4'])
  assert.deepEqual(groups.slice(2).map(g => g.map(e => e.uid)),
    Array.from({ length: 5 }, (_, i) => ['v' + (2 * i + 1), 'v' + (2 * i)]))
  assert.equal(metrics.counters.get('queue.discarded_inputs'), 7)
  assert.deepEqual(groups.find(g => g[0].text === 'P')!.map(e => e.uid).sort(), [...'abcdefgh'])
})

for (const early of [false, true])
test('a transfer to another existing primary releases the former peer slot, early=' + early, t => {
  const metrics = new Metrics()
  const { queue, window } = waitingWindow(metrics)
  t.after(() => window.close())
  const ask = (uid: string, text: string) => window.accept(makeEvent({ uid, text, tags: [text === '@P' ? 'mention' : 'chat'] }))
  ask('A', '@P')
  for (const uid of 'p123456') ask(uid, 'old' + uid)
  ask('B', 'Q')
  window.flush()
  ask('C', 'R')
  window.flush()
  ask('p', 'R')
  if (early) ask('Y', 'new')
  ask('p', 'Q')
  ask('Z', '@P')
  ask('B', '@P')
  if (!early) ask('Y', 'new')
  window.flush()
  const rows = queue.snapshot(null, false).waiting.map(r => queue.find(r.id)!)
  assert.deepEqual(rows.map(r => r.selected.uid), ['B', 'p', 'C'])
  assert.deepEqual(rows[0].candidates.groups().map(g => g[0].uid), ['B', ...'123456', 'Y'])
  assert.deepEqual(rows[1].candidates.events.map(e => e.text), ['Q'])
  assert.deepEqual(rows[2].candidates.events.map(e => e.uid), ['C'])
  assert.equal(metrics.counters.get('queue.discarded_inputs'), 1)
})

test('overflow and weaker duplicates do not repeat a full-buffer preview', t => {
  const metrics = new Metrics()
  const { queue, window } = waitingWindow(metrics)
  t.after(() => window.close())
  t.mock.method(performance, 'now', () => 100_000)
  window.accept(makeEvent({ uid: 'A', text: '@Q', tags: ['mention'] }))
  for (let i = 0; i < 7; i++) window.accept(makeEvent({ uid: 'peer' + i, text: 'p' + i }))
  const plans = t.mock.method(queue, 'prepare')
  window.accept(makeEvent({ uid: 'Z', text: '@Q', tags: ['mention'] }))
  for (let i = 0; i < initial.dedupLimit - 2; i++)
    window.accept(makeEvent({ uid: 'u' + (i >> 1), text: 'topic' + (i % 6) }))
  assert.equal(plans.mock.callCount(), 0)
  window.accept(makeEvent({ uid: 'last', text: 'last' }))
  assert.equal(plans.mock.callCount(), 1)
  window.accept(makeEvent({ uid: 'Z', text: '@Q', tags: ['chat'] }))
  for (let i = 0; i < 23; i++) window.accept(makeEvent({ uid: 'over' + i, text: 'extra' }))
  assert.equal(metrics.counters.get('drop.window_overflow'), 23)
  assert.equal(plans.mock.callCount(), 1)
  assert.equal(queue.head!.selected.uid, 'A')
  window.flush()
  assert.equal(plans.mock.callCount(), 2)
  assert.equal(queue.head!.selected.uid, 'Z')
})


for (const sameBatch of [false, true]) test('only fixed votes in this batch can rule out the first choice, sameBatch=' + sameBatch, t => {
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  const text = (name: string) => '送出 ' + name + ' ×1'
  const send = (uid: string, name: string) => window.accept(makeEvent({ uid, text: text(name), tags: ['free_gift'] }))
  for (let i = 0; i < 8; i++) window.accept(makeEvent({ uid: 'u' + i, text: text('Q') }))
  // Seven peers close the first window. Otherwise the eight fixed chat
  // sources can prove B's final Q is full before B commits to it.
  for (const uid of sameBatch ? 'BCDEFG' : 'BCDEFGH') send(uid, uid)
  assert.equal(window.hasCandidates, sameBatch)
  window.accept(makeEvent({ uid: 'Z', text: text('Q') }))
  send('B', 'C')
  send('B', 'Q')
  send('Y', 'Y')
  window.flush()
  const events = queue.head!.candidates.events
  assert.deepEqual(events.filter(e => e.uid === 'B').map(e => e.text), [text(sameBatch ? 'C' : 'B')])
  assert.equal(events.some(e => e.uid === 'Y'), sameBatch)
})

for (const pinned of [false, true]) test('a demoted helper needs a valid destination, pinned=' + pinned, t => {
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  const ask = (uid: string, text: string) => window.accept(makeEvent({ uid, text }))
  for (const uid of 'BD') window.viewers.markReplied(makeEvent({ uid }), performance.now() - 10_000)
  ask('D', 'd')
  window.flush()
  if (pinned) queue.pin(queue.head!, true)
  const repeat = (uid: string) => window.accept(makeEvent({ uid, text: '@Q', tags: ['mention'] }))
  repeat('A')
  for (const uid of 'BCXEFGH') ask(uid, uid)
  // With a pin B:d cannot follow D, so B keeps the old B:B, not B:C.
  // Otherwise B:draft directly replaces the old peer, not B:d.
  if (pinned) ask('B', 'C')
  else ask('M', 'd')
  ask('B', 'd')
  if (!pinned) ask('B', 'draft')
  repeat('Z')
  ask('Y', 'W')
  window.flush()
  const waiting = queue.snapshot(null, false).waiting.map(row => queue.find(row.id)!)
  assert.equal(waiting.length, 2)
  const main = waiting.find(row => row.selected.uid === 'Z')!
  assert.equal(main.candidates.groups().length, 8)
  assert.ok(!main.candidates.events.some(e => e.uid === 'Y'))
  assert.deepEqual(waiting.flatMap(row => row.candidates.events.filter(e => e.uid === 'B').map(e => e.text)),
    [pinned ? 'B' : 'draft'])
  assert.equal(waiting.find(row => row !== main)!.selected.uid, pinned ? 'D' : 'M')
})

test('unpinning wakes the pending window once despite a weak duplicate', t => {
  const tick = windowClock(t)
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  window.accept(makeEvent({ uid: 'A', text: 'old' }))
  window.flush()
  queue.pin(queue.head!, true)
  const plans = t.mock.method(queue, 'prepare')
  const input = { uid: 'A', text: '@host' }
  window.accept(makeEvent({ ...input, tags: ['mention'] }))
  for (const uid of 'BCDEFGH') window.accept(makeEvent({ uid, text: uid }))
  window.accept(makeEvent(input))
  assert.equal(plans.mock.callCount(), 1)
  assert.equal(window.hasCandidates, true)
  queue.pin(queue.head!, false)
  window.changed()
  window.accept(makeEvent(input))
  tick(49)
  assert.equal(plans.mock.callCount(), 1)
  tick(1)
  assert.deepEqual(plans.mock.calls.map(call => call.result!.effective), [7, 8])
  assert.equal(window.hasCandidates, false)
})

test('a displaced peer cannot lend its timestamp to the final topic order', t => {
  for (const n of [7, 8]) {
    const { queue, window } = waitingWindow()
    t.after(() => window.close())
    const repeat = (uid: string) => window.accept(makeEvent({ uid, text: '@Q', tags: ['mention'] }))
    repeat('A')
    window.accept(makeEvent({ uid: 'old', text: 'F' }))
    window.flush()
    repeat('Z')
    window.accept(makeEvent({ uid: 'new', text: 'N' }))
    for (let i = 0; i < n; i++) window.accept(makeEvent({ uid: 'f' + i, text: 'F' }))
    window.flush()
    const topics = () => queue.head!.candidates.groups().map(([e]) => e.text)
    const expected = n === 7 ? ['@Q', 'F', 'N'] : ['@Q', 'N', 'F']
    assert.deepEqual(topics(), expected)
    queue.refresh(performance.now())
    assert.deepEqual(topics(), expected)
  }
})

for (const alternate of [false, true]) test('a demoted speaker can reuse only a vacant seat, alternate=' + alternate, t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  const ask = (uid: string, text: string) => window.accept(makeEvent({ uid, text }))
  window.viewers.markReplied(makeEvent({ uid: 'R' }), now - 10_000)
  window.viewers.markReplied(makeEvent({ uid: 'P' }), now - 89_500)
  ask('R', 'Q')
  if (alternate) ask('P', 'X')
  window.flush()
  const prior = queue.head!.id
  now += 600
  ask('Z', 'normal')
  window.flush()
  ask('R', 'W')
  window.flush()
  const rows = queue.snapshot(null, false).waiting
  assert.deepEqual(rows.map(row => row.text), ['normal', alternate ? 'Q' : 'W'])
  assert.equal(rows[1].id === prior, alternate)
  if (alternate) assert.deepEqual(queue.find(prior)!.candidates.events.map(e => e.uid), ['R', 'P'])
})

test('only incumbent updates branch when a full question excludes a draft', () => {
  for (let n = 3; n <= 8; n++) for (let d = 1; d <= 3; d++) {
    const order = new Map<WorldEvent, number>()
    const ask = (uid: string, text: string) => {
      const event = makeEvent({ uid, text })
      order.set(event, order.size)
      return event
    }
    const people = [...'ABCDEFGH'.slice(0, n)]
    const old = people.map(uid => ask(uid, 'Q'))
    const prior = ask('V', 'P')
    const drafts = people.flatMap(uid => [...'abc'.slice(0, d)].map(text => ask(uid, text)))
    const excluded = ask('V', 'Q')
    const full = [...'12345678'].map(uid => ask(uid, 'Q'))
    for (const extra of [[], [excluded]]) {
      const result = allocateChat({
        slots: [{ selected: old.at(-1)!, events: old }, { selected: prior, events: [prior] }],
        selection: new ViewerHistory().at(0), capacity: replyLimits.chats, order: e => order.get(e)!,
        incoming: [...drafts, ...extra, ...full],
      })
      const newest = drafts.filter((_, i) => i % d === d - 1).reverse()
      assert.deepEqual(result.seats.map(s => s.groups), [[newest, full.toReversed()], [[prior]]])
      // Only the last Q speaker has a live update. No exchange is possible.
      assert.ok(result.projections <= 4)
    }
  }
})

test('a pinned chat cannot prove a separate paid peer group is full', t => {
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  window.accept(makeEvent({ uid: 'pin', text: 'Q' }))
  window.flush()
  queue.pin(queue.head!, true)
  window.accept(makeEvent({ uid: 'S', tags: ['sc'] }))
  window.accept(makeEvent({ uid: 'A', text: 'draft' }))
  for (const uid of 'ABCDEFGH') window.accept(makeEvent({ uid, text: 'Q' }))
  window.flush()
  assert.deepEqual(queue.head!.candidates.groups().map(g => g.map(e => e.uid)), [[...'HGFEDCBA']])
  assert.equal(queue.snapshot(null, false).waiting[1].text, 'Q')
})

for (const { reason, batches, expected } of [
  { reason: 'demoted destination', batches: [[['P', 'R']], [['A', 'Q']], [['C', 'X'], ['A', 'R'], ['B', 'Q']]], expected: 'BAC' },
  { reason: 'departing reserve', batches: [[['B', 'Q'], ['A', 'Q']], [['D', 'W']], [['B', 'X'], ['A', 'W'], ['E', 'Q']]], expected: 'EBD' },
]) test('a move to a surviving seat permits a same-topic replacement: ' + reason, t => {
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  window.viewers.markReplied(makeEvent({ uid: 'P' }), performance.now() - 10_000)
  for (const batch of batches) {
    for (const [uid, text] of batch) window.accept(makeEvent({ uid, nickname: uid, text }))
    window.flush()
  }
  assert.deepEqual(queue.snapshot(null, false).waiting.map(row => row.nickname), [...expected])
})

test('a reserve cannot displace its successor and then lose the last seat', t => {
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  const ask = (uid: string, text: string, tags: WorldEvent['tags'] = ['chat']) =>
    window.accept(makeEvent({ uid, nickname: uid, text, tags }))
  ask('P', 'Z')
  window.flush()
  queue.pin(queue.head!, true)
  ask('B', 'Q')
  ask('A', 'Q')
  window.flush()
  ask('D', 'W', ['mention'])
  window.flush()
  ask('B', 'X')
  ask('A', 'W')
  ask('E', 'Q')
  window.flush()
  assert.deepEqual(queue.snapshot(null, false).waiting.map(r => r.nickname), ['P', 'D', 'B'])
})

test('the last departure refills a topic before releasing its slot', t => {
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  for (const [uid, text] of [['A', 'Q'], ['D', 'X']]) {
    window.accept(makeEvent({ uid, text: 'P', tags: ['mention'] }))
    for (const who of '12345678') window.accept(makeEvent({ uid: who, text, tags: ['keyword'] }))
    if (text === 'X') window.accept(makeEvent({ uid: 'V', text: 'Q' }))
    window.flush()
  }
  assert.deepEqual(queue.head!.candidates.groups().map(g => g[0].text), ['P', 'X', 'Q'])
})

for (const early of [false, true]) test('a vacancy keeps the same eight eligible sources, early=' + early, t => {
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  const first = makeEvent({ uid: '1', text: 'Q', tags: ['free_gift'] })
  window.accept(makeEvent({ uid: 'A', text: 'P' }))
  window.accept(makeEvent({ uid: 'U', text: 'Q' }))
  if (early) window.accept(first)
  window.flush()
  if (!early) window.accept(first)
  window.accept(makeEvent({ uid: 'D', text: 'P' }))
  window.accept(makeEvent({ uid: 'U', text: 'X' }))
  for (const uid of '2345678') window.accept(makeEvent({ uid, text: 'Q' }))
  window.flush()
  const group = queue.head!.candidates.groups().find(g => g[0].text === 'Q')
  assert.deepEqual(group?.map(e => e.uid), [...'87654321'])
})

test('a direct transfer frees a place for the original supporter of a full question', t => {
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  for (const uid of 'A1234567') window.accept(makeEvent({ uid, text: 'Q' }))
  window.flush()
  window.accept(makeEvent({ uid: 'Z', text: 'Q' }))
  window.accept(makeEvent({ uid: '1', text: 'X' }))
  window.flush()
  assert.deepEqual(queue.head!.candidates.groups().map(g => g.map(e => e.uid)), [[...'Z765432A'], ['1']])
})

for (const refresh of [false, true]) test('expiry and resume preserve a cooling successor, refresh=' + refresh, t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  window.accept(makeEvent({ uid: 'A', text: 'Q', tags: ['mention'] }))
  window.flush()
  const prior = queue.head!.id
  now += 6_900
  const reserve = makeEvent({ uid: 'C', text: 'Q' })
  window.accept(reserve)
  window.flush()
  now += 100
  window.accept(makeEvent({ uid: 'B', text: 'flower', tags: ['free_gift'] }))
  window.flush()
  now += 50
  window.markReplied(reserve)
  now = 100_000 + replyLimits.chatMs
  if (refresh) queue.refresh(now)
  assert.equal(queue.next(window.viewers.at(now))!.selected.uid, 'B')
  assert.equal(queue.head!.selected, reserve)
  assert.notEqual(queue.head!.id, prior)
  assert.equal(queue.next(window.viewers.at(now + 100))!.selected, reserve)
})

test('losing the last opening does not revive a covered question', t => {
  const last = (...drafts: string[]) => {
    const { queue, window } = waitingWindow()
    t.after(() => window.close())
    const repeat = (uid: string) => window.accept(makeEvent({ uid, text: '@main', tags: ['mention'] }))
    repeat('A')
    for (const uid of 'BCDEFG') window.accept(makeEvent({ uid, text: uid }))
    window.flush()
    repeat('H')
    for (const [uid, text] of drafts) window.accept(makeEvent({ uid, text }))
    window.flush()
    assert.equal(queue.count, 1)
    return queue.head!.candidates.groups().at(-1)!.map(e => e.uid + e.text)
  }
  assert.deepEqual(last('MX', 'TY', 'MZ'), ['TY'])
  assert.deepEqual(last('MX', 'TY'), ['MX'])
  assert.deepEqual(last('MX', 'MZ'), ['MZ'])
  assert.deepEqual(last('TY', 'MZ'), ['TY'])
  assert.deepEqual(last('UW', 'RW'), ['RW', 'UW'])
  assert.deepEqual(last('UW', 'RW', 'RQ'), ['UW'])
  assert.deepEqual(last('UW', 'RW', 'Ub'), ['RW'])
  assert.deepEqual(last('UW', 'RW', 'RQ', 'Ub'), ['RQ'])
  assert.deepEqual(last('MX', 'NW', 'TY', 'MW'), ['MW', 'NW'])
  assert.deepEqual(last('MX', 'NW', 'TY', 'MW', 'NZ'), ['TY'])
  for (const extra of [[], ['NX']])
    assert.deepEqual(last('TZ', 'MK', 'TY', ...extra, 'NZ', 'MZ'), ['TY'])
})

test('a defeated incumbent keeps the original input, never its intermediate drafts', t => {
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  const ask = (uid: string, text: string) => window.accept(makeEvent({ uid, text }))
  const original = makeEvent({ uid: 'B', text: 'a' })
  window.accept(original)
  for (const uid of '123456') ask(uid, uid)
  window.flush()
  ask('H', 'a')
  ask('B', 'a')
  ask('B', 'Z')
  ask('N', 'W')
  ask('B', 'L')
  window.flush()
  assert.equal(queue.count, 1)
  assert.equal(queue.head!.selected.uid, 'H')
  assert.deepEqual(queue.head!.candidates.events.filter(e => e.uid === 'B'), [original])
  assert.equal(queue.head!.candidates.groups().at(-1)![0].uid, 'N')
  queue.revoke(new Set([queue.head!.selected.id]), performance.now())
  assert.equal(queue.head!.selected, original)
})

for (const first of ['chat', 'gift']) test('same-text free gift retains its own eligibility, first=' + first, t => {
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  window.accept(makeEvent({ uid: 'P', tags: ['mention'], text: '@host' }))
  window.flush()
  const chat = makeEvent({ uid: 'A', text: '送出 花 ×1' })
  const gift = makeEvent({ uid: 'A', text: chat.text, tags: ['free_gift'] })
  window.viewers.markReplied(chat, performance.now() - 10_000)
  for (const e of first === 'chat' ? [chat, gift] : [gift, chat]) window.accept(e)
  window.flush()
  const rows = queue.snapshot(null, false).waiting
  assert.equal(rows.length, 2)
  assert.deepEqual(queue.find(rows[1].id)!.candidates.events, [gift])
})

test('an ordinary follower takes the last opening in topic order, even against a newer vote', t => {
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  const repeat = (uid: string) => window.accept(makeEvent({ uid, text: '@Q', tags: ['mention'] }))
  repeat('A')
  for (const uid of 'BCDEFG') window.accept(makeEvent({ uid, text: uid }))
  window.flush()
  repeat('H')
  window.accept(makeEvent({ uid: 'V', text: 'X' }))
  window.accept(makeEvent({ uid: 'R', text: 'Y' }))
  window.flush()
  assert.equal(queue.count, 1)
  assert.deepEqual(queue.head!.candidates.groups().map(g => g[0].uid), [...'HBCDEFGV'])
})

for (const extra of [false, true]) test('a refused vote cannot strand the fallback’s followers, extra=' + extra, t => {
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  const now = 100_000
  t.mock.method(performance, 'now', () => now)
  const ids = new Set<string>()
  const ask = (uid: string, text: string) => {
    const event = makeEvent({ uid, text })
    if (uid !== 'S') ids.add(event.id)
    window.accept(event)
  }
  for (const uid of 'RS') window.viewers.markReplied(makeEvent({ uid }), now - 10_000)
  ask('R', 'Y')
  window.flush()
  ask('K', 'Q')
  window.flush()
  queue.pin(queue.head!, true)
  ask('N', 'X')
  ask('S', 'X')
  if (extra) ask('N', 'Q')
  ask('R', 'X')
  for (const uid of '1234567') ask(uid, 'Q')
  window.flush()
  queue.revoke(ids, now)
  assert.equal(queue.count, 1)
  assert.equal(queue.head!.selected.uid, 'S')
})

for (const age of [89_999, 90_000]) test('peer eligibility uses the admitted speakers at age ' + age, t => {
  let now = 120_000
  t.mock.method(performance, 'now', () => now)
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  for (const uid of 'ABCT') window.viewers.markReplied(makeEvent({ uid }), now - (uid === 'B' ? age - 800 : 10_000))
  for (const [uid, text] of [['A', 'Q'], ['B', 'X'], ['C', 'Y']]) window.accept(makeEvent({ uid, text }))
  now += 400
  window.flush()
  window.accept(makeEvent({ uid: 'T', text: 'X' }))
  now += 400
  window.flush()
  const held = () => queue.snapshot(null, false).waiting.map(row => queue.find(row.id)!.candidates.events.map(e => e.uid))
  const before = held()
  assert.equal(before.flat().includes('C'), age < 90_000)
  queue.refresh(now)
  assert.deepEqual(held(), before)
})

test('a split gift displaced later in the batch does not close the window', t => {
  const tick = windowClock(t)
  const metrics = new Metrics()
  const { queue, window } = waitingWindow(metrics)
  t.after(() => window.close())
  const gift = (uid: string) => window.accept(makeEvent({ uid, tags: ['gift'], text: '送出 花 ×1' }))
  for (const uid of '1234') window.accept(makeEvent({ uid, tags: ['sc'] }))
  window.flush()
  for (let i = 0; i < 63; i++) gift('A')
  window.flush()
  gift('A')
  gift('B')
  gift('A')
  for (const uid of 'CDEFG') window.accept(makeEvent({ uid, text: uid }))
  assert.equal(window.hasCandidates, true)
  window.accept(makeEvent({ uid: 'H', text: 'H' }))
  tick(49)
  assert.equal(window.hasCandidates, true)
  tick(1)
  assert.equal(window.hasCandidates, false)
  assert.equal(queue.count, 6)
  assert.equal(metrics.counters.get('queue.discarded_inputs'), 1)
})

test('a gift-only extension and retry keep the peer’s original topic boundary', t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  const gift = () => window.accept(makeEvent({ uid: 'G', tags: ['gift'], text: '送出 花 ×1' }))
  gift()
  window.accept(makeEvent({ uid: 'B', text: 'old' }))
  window.flush()
  now += 500
  gift()
  window.flush()
  const launch = (since: number) => {
    const selection = queue.refresh(now)
    return queue.next(selection, since)!
  }
  const active = launch(0)
  assert.deepEqual(active.peers.flat().map(e => e.uid), ['B'])
  queue.requeue(active, queue.refresh(now))
  assert.equal(queue.head!.candidates.events[0].uid, 'B')
  assert.deepEqual(launch(100_001).peers, [])
})

test('drafts and repeats do not trigger a speculative early close', t => {
  const { queue, window } = waitingWindow()
  t.after(() => window.close())
  const plans = t.mock.method(queue, 'prepare')
  for (let i = 0; i < 7; i++) window.accept(makeEvent({ uid: 'A', text: 'draft' + i }))
  for (let i = 0; i < 93; i++) window.accept(makeEvent({ uid: 'u' + i, text: 'Q' }))
  assert.equal(plans.mock.callCount(), 0)
  window.flush()
  assert.equal(plans.mock.callCount(), 1)
  assert.equal(queue.count, 1)
  assert.deepEqual(queue.head!.candidates.groups().map(g => g[0].text), ['draft6', 'Q'])
})

test('retrying a paid reply preserves peer arrival times and cannot displace newer questions', t => {
  let now = 100_000
  t.mock.method(performance, 'now', () => now)
  const metrics = new Metrics()
  const { queue, window } = waitingWindow(metrics)
  window.accept(makeEvent({ uid: 'B', text: 'first?', id: 'first' }))
  now += 100
  window.accept(makeEvent({ uid: 'C', text: 'old?', id: 'old' }))
  window.accept(makeEvent({ uid: 'D', text: 'another?', id: 'another' }))
  window.accept(makeEvent({ uid: 'A', tags: ['sc'], id: 'sc' }))
  window.flush()
  const selection = queue.refresh(now)
  const active = queue.next(selection, 0)!
  now += 500
  window.accept(makeEvent({ uid: 'C', text: 'new?', id: 'new' }))
  window.flush()
  now += 500
  window.accept(makeEvent({ uid: 'D', text: 'updated', tags: ['sc'], id: 'updated' }))
  window.flush()
  queue.requeue(active, queue.refresh(now))
  assert.equal(queue.head?.selected.id, 'sc')
  assert.deepEqual(queue.head?.candidates.events.map(e => e.id), ['first'])
  const next = queue.refresh(100_000 + replyLimits.chatMs)
  assert.deepEqual(queue.next(next, 0)!.peers, [])
  assert.deepEqual(queue.snapshot(null, false).waiting.map(row => row.text), ['updated', 'new?'])
  const outcomes = metrics.traces.list('recent').filter(row => row.kind === 'chat' && row.outcome).map(row => row.outcome)
  assert.deepEqual(outcomes.sort(), ['pending_expired', 'pending_lower_priority', 'pending_lower_priority'])
})

test('TurnCoordinator rate limits preemption without changing gift and guard reply priority', async t => {
  let now = 200_000
  t.mock.method(performance, 'now', () => now)
  const metrics = new Metrics()
  const cutoffs: string[] = []
  const coordinator = new TurnRuntime({
    initialSettings: baseSettings,
    initialStageState: {},
    config: makeDummyConfig(),
    shutdownSignal: new AbortController().signal,
    metrics,
    context: { isEventRevoked: () => false },
    observe() {},
    device: { async cutoff(id: string) { cutoffs.push(id) } },
  } as any)
  const window = new Window(metrics, coordinator.schedule, () => false)
  const statuses: OperatorStatus[] = []
  coordinator.attach({
    publish(event) { if (event.type === 'operator_status') statuses.push(event) },
    updateSettings() {}, updateStageState() {},
  }, window)
  t.after(() => { coordinator.close(); window.close() })
  const internal = coordinator as any
  const runs: string[] = []
  internal.run = async (decision: { selected: WorldEvent }) => { runs.push(decision.selected.id) }

  const active = (id: string) => {
    internal.active = { decision: { id, priority: 0, selected: makeEvent({ id }) }, started: now,
      abort: new AbortController(), modelAbort: new AbortController(), playback: new PlaybackSession(id, internal.deps.device) }
  }
  const schedule = (id: string, uid: string, tag: WorldEvent['tags'][number]) => {
    const event = makeEvent({ id, uid, tags: [tag], text: id })
    window.accept(event)
    window.flush()
  }

  active('first')
  schedule('mention', '1001', 'mention')
  schedule('guard-upgrade', '1001', 'guard')
  assert.deepEqual(cutoffs, ['first'])
  assert.equal(internal.pending.selected.id, 'guard-upgrade')

  internal.queue.clear('operator')
  now += 1000
  active('second')
  schedule('keyword', '1003', 'keyword')
  schedule('gift', '1002', 'gift')
  assert.deepEqual(cutoffs, ['first'])
  assert.equal(internal.pending.selected.id, 'gift')
  internal.active = null
  internal.scheduleNextPending()
  assert.deepEqual(runs, ['gift'])

  now += 8000
  active('third')
  schedule('guard', '1001', 'guard')
  assert.deepEqual(cutoffs, ['first'])
  assert.equal(internal.pending.selected.id, 'guard')
  internal.active = null
  internal.scheduleNextPending()
  assert.deepEqual(runs, ['gift', 'guard'])

  active('fourth')
  schedule('fresh-mention', '1002', 'mention')
  assert.deepEqual(cutoffs, ['first', 'fourth'])
  assert.equal(metrics.counters.get('priority.interrupt_rate_limited'), 3)
  internal.active = null
  assert.deepEqual(coordinator.operatorStatus.waiting.map(item => item.text), ['fresh-mention', 'keyword'])
  now += 15_000
  internal.scheduleNextPending()
  assert.deepEqual(runs, ['gift', 'guard'])
  assert.equal(metrics.counters.get('drop.pending_expired'), 2)
  assert.equal(coordinator.pendingCount, 0)

  // M24: a lower-ranked gift must not spend its UID's quota for a rate-limited SC.
  active('fifth')
  schedule('old-sc', '1002', 'sc')
  schedule('new-gift', '1004', 'gift')
  assert.equal(internal.pending.selected.id, 'old-sc')
  assert.deepEqual(cutoffs, ['first', 'fourth'])
  assert.equal(internal.viewerPriorityInterrupts.has('1004'), false)

  internal.queue.clear('operator')
  internal.mutedUntil = now + 30000
  schedule('during-backoff', '1005', 'sc')
  assert.equal(internal.pending.selected.id, 'during-backoff')
  assert.deepEqual(cutoffs, ['first', 'fourth'])
  assert.equal(internal.viewerPriorityInterrupts.has('1005'), false)
  assert.equal(statuses.at(-1)?.current?.id, 'fifth')
  await coordinator.handleCommand({ type: 'BARGE_IN', requestId: 'cut', scope: 'current' })
  assert.equal(statuses.at(-1)?.current, null)
  assert.equal(statuses.at(-1)?.busy, true)
  assert.equal(statuses.at(-1)?.waiting[0].id, internal.pending.id)
  assert.equal(statuses.at(-1)?.waiting[0].text, 'during-backoff')
})

test('Web SC creation and deletion share one business key and retain the token and digest fallbacks', () => {
  const cfg = makeDummyConfig({ room: '777' })
  const create = (id: unknown, token?: string) => normalizeWorld({
    cmd: 'SUPER_CHAT_MESSAGE:1', data: { id, token, uid: 33, uname: 'viewer', message: 'hello' },
  }, 1, 'bilibili', cfg.room, cfg)!.id
  const revoke = (id: unknown) => normalizeRevocations({
    cmd: 'SUPER_CHAT_MESSAGE_DELETE:1', data: { ids: [id] },
  }, 'bilibili', cfg.room)
  for (const id of [9981, ' 9981 ', ' 00123 ', 'a_b.c:d-1', 'x'.repeat(160), '9007199254740993123']) {
    const expected = 'bilibili:777:sc:' + String(id).trim()
    assert.equal(create(id, 'token'), expected)
    assert.deepEqual(revoke(id), [expected])
  }
  const digest = create(undefined)
  assert.match(digest, /^bilibili:777:[a-f0-9]{64}$/u)
  for (const id of [undefined, null, '', '  ', 'x'.repeat(161), 'a/b', '1 2', NaN, Infinity, {}, false]) {
    assert.equal(create(id, 'token'), 'bilibili:777:token')
    assert.equal(create(id), digest)
    assert.deepEqual(revoke(id), [])
  }
})

test('Web SC recording and replay revoke only the matching room, source and exact 19-digit key', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-sc-replay-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'sc.jsonl')
  const id = '9007199254740993123'
  const next = '9007199254740993124'
  const sc = (key: string) => ({ cmd: 'SUPER_CHAT_MESSAGE', data: { id: key, uname: 'viewer', message: 'hello' } })
  const del = { cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: [id] } }
  const recorder = new Recorder(path, new Metrics())
  recorder.record(sc(` ${id} `), 1, 'bilibili', '777')
  recorder.record(sc(next), 2, 'bilibili', '777')
  recorder.record(sc(id), 3, 'bilibili', '888')
  recorder.record({ kind: 'sc', id, open_id: 'viewer', nickname: 'viewer', text: 'hello' }, 4, 'blivechat-open', '777')
  recorder.record(del, 5, 'bilibili', '777')
  await recorder.close()

  const cfg = makeDummyConfig({ room: '888' })
  const options = { enabled: false, ttlDays: 30, persistHistory: true }
  const context = new ContextManager(async () => '', undefined, options)
  const replay = new ReplayInput(path, 100, cfg, ids => context.revoke(new Set(ids)))
  for await (const event of replay.events(new AbortController().signal)) {
    context.commit({ id: String(event.ts), eventId: event.id, ask: event.text, said: 'reply', ending: 'done' })
  }
  const restored = new ContextManager(async () => '', undefined, options)
  restored.importState(JSON.parse(JSON.stringify(context.exportState())))
  const state = restored.exportState()
  assert.deepEqual(state.revokedEventIds, [`bilibili:777:sc:${id}`])
  assert.deepEqual(state.history?.map(row => row.eventId), [
    `bilibili:777:sc:${next}`, `bilibili:888:sc:${id}`, `blivechat-open:777:${id}`,
  ])
})

for (const source of ['bilibili', 'blivechat-open']) {
  test('Recorder reserves FIFO space for valid SC deletions under backpressure from ' + source, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vtuber-sc-reserve-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, 'events.jsonl')
    const metrics = new Metrics()
    const recorder = new Recorder(path, metrics)
    const record = (raw: object) => recorder.record(raw, Date.now(), source, '777')
    const web = source === 'bilibili'
    const sc = web
      ? { cmd: 'SUPER_CHAT_MESSAGE', data: { id: '0', uname: 'viewer', message: 'hello' } }
      : { kind: 'sc', id: '0', open_id: 'viewer', nickname: 'viewer', text: 'hello' }
    const chat = (id: string) => record(web
      ? { cmd: 'DANMU_MSG', info: [[0, 0, 0, 0, 0, id], 'hello', [123, 'viewer']] }
      : { kind: 'chat', id, open_id: 'viewer', nickname: 'viewer', text: 'hello' })
    const revoke = (id: string) => record(web
      ? { cmd: 'SUPER_CHAT_MESSAGE_DELETE:1', data: { ids: [id] } }
      : { kind: 'sc_del', ids: [id] })

    // Keep the first SC in the real file stream while subsequent rows queue in Recorder.
    const stream = recorder['stream']
    stream.cork()
    record({ ...sc, padding: 'x'.repeat(stream.writableHighWaterMark) })
    for (let i = 0; i < 1024; i++) chat('chat-' + i)
    chat('overflow')
    revoke('invalid/id')
    revoke('0')
    chat('inside-reserve')
    for (let i = 1; i < 64; i++) revoke(String(i))
    const beforeOverflow = metrics.counters.get('recording.dropped')
    revoke('64')
    stream.uncork()
    await recorder.close()

    const seen: string[] = []
    const replay = new ReplayInput(path, 1000, makeDummyConfig(), ids => seen.push(...ids.map(id => '-' + id)))
    for await (const event of replay.events(new AbortController().signal)) seen.push(event.id)
    const prefix = source + ':777:'
    const scPrefix = prefix + (web ? 'sc:' : '')
    assert.equal(beforeOverflow, 3)
    assert.equal(metrics.counters.get('recording.dropped'), 4)
    assert.ok(metrics.faults.has('recording_io'))
    assert.deepEqual(seen, [
      scPrefix + '0',
      ...Array.from({ length: 1024 }, (_, i) => prefix + 'chat-' + i),
      ...Array.from({ length: 64 }, (_, i) => '-' + scPrefix + i),
    ])
  })
}

test('Web worker exit drains queued SCs in order and a trailing heartbeat cannot restore online status', async t => {
  const starts = t.mock.method(WorkerProcess.prototype, 'start')
  const metrics = new Metrics()
  const script = `
    for (let id = 1; id <= 68; id++) {
      if (id === 68) console.log(JSON.stringify({ type: 'heartbeatReply' }))
      console.log(JSON.stringify({ type: 'raw', ts: id,
        raw: { cmd: 'SUPER_CHAT_MESSAGE', data: { id, uname: 'viewer', message: 'hello' } } }))
    }
  `
  const client = new DanmakuClient(makeDummyConfig(), metrics, null, ['-e', script], 10)
  const ids: string[] = []
  for await (const event of client.events(AbortSignal.timeout(5000))) {
    if (!ids.length) {
      // Suspend consumption until exit. The 64-slot channel cannot admit all the frames yet.
      const { child } = starts.mock.calls[0]!.this as WorkerProcess
      if (child.exitCode === null) await once(child, 'exit')
    }
    ids.push(event.id)
    if (ids.length === 68) break
  }
  assert.equal(starts.mock.callCount(), 1)
  assert.deepEqual(ids, Array.from({ length: 68 }, (_, i) => 'bilibili:12345:sc:' + (i + 1)))
  assert.equal(metrics.counters.get('bili.heartbeatReply'), 1)
  assert.ok(metrics.faults.has('bili_down'))
})

test('Web input drains SC deletions emitted on stdin EOF before returning', async () => {
  const revoked: string[] = []
  const metrics = new Metrics()
  const script = `
    process.stdin.resume()
    for (const count of [37, 2, -1, 'bad', Number.MAX_SAFE_INTEGER]) console.log(JSON.stringify({ type: 'dropped', count }))
    process.stdin.once('end', () => console.log(JSON.stringify({
      type: 'raw', ts: 2, raw: { cmd: 'SUPER_CHAT_MESSAGE_DELETE', data: { ids: ['12'] } }
    })))
    console.log(JSON.stringify({ type: 'raw', ts: 1, raw: { cmd: 'DANMU_MSG', info: [[], '开场', [123, '观众']] } }))
  `
  const client = new DanmakuClient(makeDummyConfig(), metrics, null, ['-e', script], 30, ids => revoked.push(...ids))
  const ac = new AbortController()
  const events = client.events(ac.signal)
  assert.equal((await events.next()).value.text, '开场')
  ac.abort()
  assert.equal((await events.next()).done, true)
  assert.deepEqual(revoked, ['bilibili:12345:sc:12'])
  assert.equal(metrics.counters.get('bili.dropped'), 39)
  assert.equal(metrics.counters.get('input.invalid'), 3)
})

test('DanmakuClient automatically restarts worker after unexpected exit and resumes events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vtuber-bili-restart-'))
  const counterFile = join(dir, 'runs.txt')
  const scriptPath = join(dir, 'fake-bili.mjs')
  await writeFile(
    scriptPath,
    [
      "import { readFileSync, writeFileSync } from 'node:fs'",
      `const file = ${JSON.stringify(counterFile)}`,
      'let run = 0',
      'try { run = Number(readFileSync(file, "utf8")) || 0 } catch {}',
      'run++',
      'writeFileSync(file, String(run), "utf8")',
      "console.log(JSON.stringify({ type: 'heartbeatReply', ts: Date.now() }))",
      "console.log(JSON.stringify({ type: 'raw', ts: Date.now(), source: 'bilibili', raw: { cmd: 'DANMU_MSG', info: [[0,0,0,0, Date.now(), `msg-${run}`], `弹幕消息${run}`, [100 + run, `观众${run}`]] } }))",
      'if (run === 1) process.exit(1)',
      'await new Promise(r => setTimeout(r, 5000))',
    ].join('\n'),
    'utf8'
  )

  const metrics = new Metrics()
  const client = new DanmakuClient(makeDummyConfig({ python: process.execPath }), metrics, null, [scriptPath], 30)
  const ac = new AbortController()
  const received: string[] = []
  try {
    for await (const ev of client.events(ac.signal)) {
      received.push(ev.text)
      if (received.length >= 2) {
        ac.abort()
        break
      }
    }
    assert.deepEqual(received, ['弹幕消息1', '弹幕消息2'])
  } finally {
    ac.abort()
    await rm(dir, { recursive: true, force: true })
  }
})

test('B09 original GUARD_BUY fixture preserves the same tiers on Web and BliveChat', () => {
  const config = makeDummyConfig()
  const guard = (level?: number) => normalizeWorld({
    cmd: 'GUARD_BUY', data: { uid: 123, username: 'fixture', num: 2, guard_level: level, gift_name: '总督' },
  }, 1, 'bilibili', config.room, config)
  for (const [level, name] of [[1, '总督'], [2, '提督'], [3, '舰长']] as const) {
    const bridge = normalizeWorld({ kind: 'guard', id: 'fixture', open_id: 'fixture', nickname: 'fixture', level }, 1, 'blivechat-open', config.room, config)
    assert.equal(guard(level)!.text, `开通${name} 2 个月`)
    assert.equal(bridge!.text, `开通${name}`)
    assert.deepEqual(bridge!.tags, guard(level)!.tags)
  }
  assert.equal(guard()!.text, '开通大航海 2 个月')
})
