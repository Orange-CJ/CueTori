import assert from 'node:assert/strict'
import test from 'node:test'
import { Driver } from '../tools/vts-bridge/driver'
import { DEFAULT_MAPPING, parseMapping } from '../tools/vts-bridge/profile.mjs'

const mood = { valence: 0.5, arousal: 0.4 }
const control = { type: 'control', id: 'turn', ...mood, mood_baseline: mood, emotion_tag: 'happy',
  gaze_target: 'camera', half_life_ms: 1000 } as const

test('VTS mouth expiry follows playout, while cutoff cancels even buffered frames', t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const driver = new Driver(200)
  let seq = 0
  const send = (type: string, data = {}) => driver.receive({ type, seq: ++seq, t_server: now, id: 'turn', ...data })
  send('control', control)
  send('playback_start', { ts: 65 })
  send('envelope', { ts: 65, frames: [0.3], hopMs: 20 })
  now = 85
  send('speech_end', { ts: 85 })
  send('speak_done', { ok: true })
  now = 260
  assert.equal(driver.sample().params.MouthOpen, 0)
  now = 280
  assert.ok(driver.sample().params.MouthOpen > 0.5)
  now = 285
  assert.equal(driver.sample().params.MouthOpen, 0)
  send('control', control)
  send('playback_start', { ts: now })
  send('envelope', { ts: now, frames: [0.4], hopMs: 20 })
  send('BARGE_IN')
  now += 220
  assert.equal(driver.sample().emotion, 'neutral')
  assert.equal(driver.sample().params.MouthOpen, 0)
  assert.throws(() => send('tick', { seq: 100 }), /sequence/)
})

test('custom declarative mapping scales outputs and optional voiced corner lift clears on cutoff', t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const base = new Driver(15, DEFAULT_MAPPING)
  const tuned = new Driver(15, parseMapping({
    mouthOpenScale: 0.4,
    cheekPuff: 0.34,
    voicedCornerLift: true,
  }))
  for (const driver of [base, tuned]) {
    driver.receive({ ...control, emotion_tag: 'pout', seq: 1, t_server: 0 })
    driver.receive({ type: 'playback_start', id: 'turn', seq: 2, t_server: 0, ts: 0, emotion: 'pout' })
    driver.receive({ type: 'envelope', id: 'turn', seq: 3, t_server: 0, ts: 0, frames: [0.3], hopMs: 20 })
  }
  now = 32
  const a = base.sample().params, b = tuned.sample().params
  assert.ok(a.MouthOpen > 0.5)
  assert.ok(Math.abs(b.MouthOpen / 0.4 - a.MouthOpen) < 1e-6)
  assert.equal(a.CheekPuff, 0.85)
  assert.equal(b.CheekPuff, 0.34)
  assert.ok(b.MouthSmile > a.MouthSmile)
  tuned.receive({ type: 'BARGE_IN', id: 'turn', seq: 4, t_server: now })
  assert.equal(tuned.sample().cutoff, true)
})
