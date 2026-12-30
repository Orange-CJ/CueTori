// Standalone process. Never import this module into the live server or a browser stage.
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { isVtsStatus, type VtsStatus } from '../../contracts/index'
import { vtsReleaseUnconfirmed } from '../../contracts/shutdown.mjs'
import { DEFAULT_MAPPING, checkVtsProfile, expressionMap, matchesVtsModel, readProfile } from './profile.mjs'
import { bridgeSocketOptions, checkResponseModel, Vts, VtsApiError, VtsModelChangedError, VtsTimeoutError } from './api'
import { Driver, neutralPose } from './driver'

const { values: opts } = parseArgs({ options: {
  'runtime-dir': { type: 'string' }, 'vts-port': { type: 'string' },
  'stage-port': { type: 'string', default: '8787' },
  'buffer-ms': { type: 'string' }, managed: { type: 'boolean' },
  'token-file': { type: 'string' }, model: { type: 'string' },
  expressions: { type: 'string' }, pair: { type: 'boolean' }, trace: { type: 'boolean' },
  check: { type: 'boolean' }, 'check-id': { type: 'boolean' },
} })
// IPC may already have disappeared while Node was loading the module graph.
const managed = opts.managed === true
const shutdown = new AbortController()
let holdRequested = false
let resuming = false
let wake: (() => void) | undefined
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => shutdown.abort())
if (managed || process.send) {
  process.on('message', message => {
    if (message === 'stop') shutdown.abort()
    else if (managed && message === 'prepare') holdRequested = true
    else if (managed && message === 'resume') wake?.()
  })
  process.once('disconnect', () => shutdown.abort())
  if (!process.connected) shutdown.abort()
}
if (managed && (!opts['runtime-dir'] || opts.pair)) throw Error('Managed bridge requires a runtime directory and cannot pair')

if (opts['check-id'] && !opts.check) throw Error('--check-id requires --check')
if (opts.check && (!opts['runtime-dir'] || opts.pair || managed))
  throw Error('Preflight requires --runtime-dir and cannot pair or drive the stage')

function integer(raw: string, min: number, max: number) {
  if (!/^\d+$/.test(raw) || +raw < min || +raw > max) throw Error('Invalid numeric option')
  return +raw
}
const stagePort = integer(opts['stage-port'], 1, 65535)
const runtimeDir = opts['runtime-dir'] ?? (opts.pair && !opts['token-file'] ? 'runtime' : undefined)
// Pairing may run before vts.json exists, allowing --runtime-dir with --vts-port.
const forbiddenWithRuntime = opts.pair
  ? [opts.model, opts['token-file'], opts['buffer-ms'], opts.expressions]
  : [opts.model, opts['token-file'], opts['buffer-ms'], opts['vts-port'], opts.expressions]
if (runtimeDir !== undefined && forbiddenWithRuntime.some(value => value !== undefined)) {
  throw Error('Use either --runtime-dir or individual VTS options')
}
let profile: Awaited<ReturnType<typeof readProfile>> | null = null
let requiredModelId: string | undefined
if (runtimeDir !== undefined && (!opts.pair || opts['vts-port'] === undefined)) {
  try {
    profile = opts.check ? await checkVtsProfile(runtimeDir, stagePort) : await readProfile(runtimeDir)
    if (opts['check-id']) requiredModelId = await readFile(join(runtimeDir, 'preview-model-id'), 'utf8')
  } catch (error) {
    if (opts.check) {
      const code = (error as NodeJS.ErrnoException).code
      console.log(code ?? 'profile')
      throw Error('VTS preflight failed')
    }
    if (!opts.pair || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}
const vtsPort = opts['vts-port'] !== undefined
  ? integer(opts['vts-port'], 1, 65535)
  : (profile?.port ?? 8001)
const buffer = profile?.bufferMs ?? integer(opts['buffer-ms'] ?? '15', 0, 200)
const target = profile?.model ?? opts.model
const file = profile?.tokenFile ?? (runtimeDir !== undefined ? join(runtimeDir, 'vts-token') : opts['token-file'])
if (!file || (!opts.pair && !target)) throw Error('Supply --token-file and either --model or --pair')
if (!opts.pair && vtsPort === stagePort) throw Error('VTS and stage ports must differ')
const tokenFile: string = file
if (opts.pair && await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error }))
  throw Error('Refusing to overwrite existing VTS token')
const bindings = profile?.bindings ?? expressionMap(opts.expressions ? JSON.parse(await readFile(opts.expressions, 'utf8')) : {})
const mapping = profile?.mapping ?? DEFAULT_MAPPING
let phase: VtsStatus['state'] = 'offline'
let releaseUnconfirmed = false
let parkVerified = false

// A failed resume can close the mouth without confirming the full pose or a new first frame.
function releasePending() {
  return releaseUnconfirmed || ((holdRequested || resuming) && !parkVerified)
}

function report(status: VtsStatus) {
  if (!managed || shutdown.signal.aborted) return
  if (!process.connected) return shutdown.abort()
  process.send?.(status, undefined, undefined, error => {
    if (!error) return
    console.error('bridge.ipc', String(error))
    shutdown.abort()
  })
}

function trace(type: string, data: object) {
  if (opts.trace) console.log(JSON.stringify({ at: Date.now(), type, ...data }))
}

// ExpressionState has no owner ID. Carry only an acknowledged activation across
// a short outage in this process, never across a model reload or a cold start.
const recoveryMs = 15_000
type Activation = { file: string; turn: string; activatedAt: number; expiresAt?: number }
type SessionSetup = { modelName: string; modelID: string; available: Set<string>; resume?: Activation }
let interrupted: (Activation & { modelID: string; expiresAt: number }) | undefined

function requireOwnership(activation: Activation) {
  if (activation.expiresAt !== undefined && performance.now() >= activation.expiresAt)
    throw Error('Expression recovery expired')
}

async function prepare(vts: Vts): Promise<SessionSetup | undefined> {
  phase = 'auth'
  await vts.authenticate(tokenFile, opts.pair)
  if (opts.pair) {
    console.info('VTS 已配对。请用同一运行目录和端口探测模型。')
    return
  }
  phase = 'error'
  await vts.request('EventSubscription', { eventName: 'ModelLoadedEvent', subscribe: true, config: {} })
  phase = 'model'
  const model = await vts.request('CurrentModel')
  const { modelID, timeSinceModelLoaded } = model
  if (model.modelLoaded !== true || typeof modelID !== 'string' || !modelID ||
      (requiredModelId !== undefined && modelID !== requiredModelId) || !matchesVtsModel(runtimeDir, vtsPort, target, model)) {
    interrupted = undefined
    throw Error('VTS target model not loaded')
  }
  // A reload can reuse the same ID. The current model must predate the original activation.
  if (interrupted && (modelID !== interrupted.modelID || typeof timeSinceModelLoaded !== 'number' ||
      !Number.isFinite(timeSinceModelLoaded) || timeSinceModelLoaded <= performance.now() - interrupted.activatedAt))
    interrupted = undefined
  phase = 'mapping'
  const inputs = await vts.request('InputParameterList')
  checkResponseModel(inputs, modelID)
  if (!Array.isArray(inputs.defaultParameters) || !Array.isArray(inputs.customParameters))
    throw Error('Invalid VTS input list')
  const available = new Set([...inputs.defaultParameters, ...inputs.customParameters].map(p => p.name))
  if (!available.has('MouthOpen')) throw Error('Missing MouthOpen')
  let resume: Activation | undefined
  if (bindings.size) {
    const state = await vts.request('ExpressionState')
    const prior = interrupted
    interrupted = undefined
    checkResponseModel(state, modelID)
    if (!Array.isArray(state.expressions))
      throw Error('Invalid VTS expression state')
    for (const f of bindings.values()) {
      const entry = state.expressions.find(e => e?.file === f)
      if (entry?.active === false) continue
      if (entry?.active === true && prior?.file === f &&
          !entry.deactivateWhenKeyIsLetGo && !entry.autoDeactivateAfterSeconds) {
        requireOwnership(prior)
        resume = prior
        continue
      }
      throw Error('Expression missing or already in use: ' + f)
    }
  }
  return { modelName: String(model.modelName ?? modelID), modelID, available, resume }
}

async function verifyRest(vts: Vts, setup: SessionSetup) {
  // Read back the input registers, not the model's mouth (which may have its own idle animation).
  const inputs = await vts.request('InputParameterList', {}, 700)
  checkResponseModel(inputs, setup.modelID)
  if (!Array.isArray(inputs.defaultParameters) || !Array.isArray(inputs.customParameters)) return false
  const current = [...inputs.defaultParameters, ...inputs.customParameters]
  for (const { id, value } of neutralPose(mapping, setup.available)) {
    const actual = current.find(item => item?.name === id)?.value
    if (!Number.isFinite(actual) || Math.abs(actual - value) > 0.001) return false
  }
  if (bindings.size) {
    const state = await vts.request('ExpressionState', {}, 700)
    checkResponseModel(state, setup.modelID)
    if (!Array.isArray(state.expressions)) return false
    for (const file of bindings.values()) {
      if (state.expressions.find(e => e?.file === file)?.active !== false) return false
    }
  }
  // Allow tracking smoothing and the configured expression fade to finish before the operator switches.
  await sleep(Math.max(300, mapping.fadeInSec * 1000), undefined, { signal: shutdown.signal })
  return vts.finishPreflight()
}

async function session(vts: Vts, setup: SessionSetup): Promise<boolean> {
  phase = 'error'
  const { modelName, modelID, available } = setup
  const driver = new Driver(buffer, mapping)
  const stage = new WebSocket('ws://127.0.0.1:' + stagePort + '/ws?role=stage',
    { ...bridgeSocketOptions, maxPayload: 512 * 1024 })
  let confirmed = !managed
  let last = performance.now()
  // The fresh stage snapshot can keep the same expression or release it on the first tick.
  let owned = setup.resume
  let activationUnconfirmed = false
  async function change(next: string | undefined, cutoff: boolean, turn = '') {
    if (owned?.file === next) return
    if (owned) {
      // VTS reuses the activation fade for release. Do not promise an independent fade-out.
      // Stage setup or a previous release attempt can outlast the recovery window.
      requireOwnership(owned)
      const expressionFile = owned.file
      await vts.request('ExpressionActivation', { expressionFile, active: false })
      owned = undefined
      trace('expression', { expressionFile, active: false, cutoff })
      // Read the current emotion on the next tick. A cutoff may have arrived during the RPC.
    } else if (next) {
      const activatedAt = performance.now()
      try {
        await vts.request('ExpressionActivation', { expressionFile: next, active: true, fadeTime: mapping.fadeInSec })
      } catch (error) {
        // A lost response is ambiguous. Never deactivate an expression without ownership.
        activationUnconfirmed = !(error instanceof VtsApiError)
        throw error
      }
      owned = { file: next, turn, activatedAt }
      trace('expression', { expressionFile: next, active: true, fadeTime: mapping.fadeInSec })
    }
  }
  stage.on('error', error => { if (!shutdown.signal.aborted) console.error('stage.socket', error.message) })
  stage.on('message', raw => {
    if (stage.readyState !== WebSocket.OPEN) return
    try {
      const event = JSON.parse(raw.toString())
      // Health is the first stage frame, also after a reconnect to a reused port.
      if (!confirmed) {
        if (event.type !== 'health' || !isVtsStatus(event.vts)) throw Error('Expected a VTS kernel')
        confirmed = true
      }
      driver.receive(event)
      last = performance.now()
      if (['playback_start', 'speech_end', 'BARGE_IN'].includes(event.type))
        trace('stage', { name: event.type, turn: event.id })
    } catch (error) {
      console.error('stage.protocol', String(error))
      stage.terminate()
    }
  })

  let injection: Promise<void> | undefined
  let expression: Promise<void> | undefined
  let failure: unknown
  let injected = false
  let injectionUnconfirmed = false
  let nextStats = 0
  let stopped = false
  let parking = false
  async function resetMouth() {
    await injection
    // A failed reconnect without a write tells us nothing about the previous release.
    if (!injected && !injectionUnconfirmed) return
    if (!vts.open) return false
    const parameterValues = parking ? neutralPose(mapping, available) :
      ['MouthOpen', 'JawOpen'].filter(id => available.has(id)).map(id => ({ id, value: 0 }))
    await vts.request('InjectParameterData', { mode: 'set', parameterValues }, 500)
    return true
  }
  async function releaseExpression() {
    await expression
    if (vts.open) await change(undefined, true)
    else if (owned) console.warn('VTS disconnected, check expression:', owned.file)
  }
  try {
    try { await once(stage, 'open', { signal: shutdown.signal }) }
    catch { return false } // The stage socket error handler already reported the failure.
    while (!holdRequested && !shutdown.signal.aborted && stage.readyState === WebSocket.OPEN && vts.open) {
      if (failure) throw failure
      if (performance.now() - last > 4000) {
        console.warn('stage.timeout')
        break
      }
      if (!confirmed) { await sleep(16); continue }
      const frame = driver.sample()
      // One outstanding write per channel. Drop obsolete samples instead of buffering trajectories.
      // An activation can finish after a cutoff and the next turn's first playout.
      const next = owned && owned.turn !== frame.turn ? undefined : bindings.get(frame.emotion)
      if (!expression && owned?.file !== next) {
        expression = change(next, frame.cutoff, frame.turn).catch(error => { failure ??= error }).finally(() => { expression = undefined })
      }
      if (!injection) {
        const parameterValues = Object.entries(frame.params).filter(([id]) => available.has(id))
          .map(([id, value]) => ({ id, value }))
        const start = Date.now()
        injection = vts.request('InjectParameterData', { faceFound: true, mode: 'set', parameterValues }, 600)
          .then(() => {
            if (!injected) {
              injected = true
              if (stopped || failure || !vts.open || stage.readyState !== WebSocket.OPEN) return
              // Only a confirmed first write retaining the same turn restores normal ownership.
              if (owned?.expiresAt !== undefined && owned.file === next && !expression) {
                requireOwnership(owned)
                delete owned.expiresAt
              }
              resuming = false
              console.info('bridge.ready', modelName, 'buffer', buffer, 'ms')
              report({ state: 'ready' })
            }
            trace('injected', { start, turn: frame.turn, emotion: frame.emotion,
              mouth: frame.params.MouthOpen, smile: frame.params.MouthSmile, brows: frame.params.Brows })
          })
          .catch(error => {
            injectionUnconfirmed = !(error instanceof VtsApiError)
            failure ??= error
          }).finally(() => { injection = undefined })
      }
      if (managed && injected && performance.now() >= nextStats) {
        nextStats = performance.now() + 3000
        void vts.request('Statistics').then(({ framerate }) => {
          if (typeof framerate !== 'number' || !Number.isFinite(framerate) || framerate < 0)
            throw Error('Invalid VTS frame rate')
          if (!stopped) report({ state: 'ready', fps: Math.round(framerate) })
        }).catch(error => {
          if (!stopped) {
            console.warn('vts.statistics', String(error))
            report({ state: 'ready' })
          }
        })
      }
      await sleep(16)
    }
    if (failure) throw failure
  } finally {
    stopped = true
    parking = holdRequested && injected && !shutdown.signal.aborted
    stage.close(1000)
    // Each channel drains its last write before releasing it. Keep the original session error.
    const [mouthReset] = await Promise.all([
      resetMouth().catch(error => { console.warn('vts.reset_mouth', String(error)); return false }),
      releaseExpression().catch(error => console.warn('vts.release_expression', owned?.file, String(error))),
    ])
    releaseUnconfirmed = (mouthReset === undefined ? releaseUnconfirmed : !mouthReset) || !!owned || activationUnconfirmed
    if (parking && !releaseUnconfirmed && !shutdown.signal.aborted) {
      releaseUnconfirmed = true
      try { releaseUnconfirmed = !await verifyRest(vts, setup) }
      catch { if (!shutdown.signal.aborted) console.warn('vts.rest_unconfirmed') }
    }
    if (owned && managed && !shutdown.signal.aborted && !parking)
      interrupted = { ...owned, modelID, expiresAt: owned.expiresAt ?? performance.now() + recoveryMs }
  }
  return parking && !releaseUnconfirmed
}

// Keep the original in-memory profile and pinned model ID. No sockets, retries or timers while parked.
function waitForResume() {
  interrupted = undefined
  return new Promise<void>(resolve => {
    const resume = () => {
      shutdown.signal.removeEventListener('abort', resume)
      wake = undefined
      resolve()
    }
    wake = resume
    shutdown.signal.addEventListener('abort', resume, { once: true })
    report({ state: releasePending() ? 'unconfirmed' : 'prepared' })
  })
}

async function main() {
  let recheckId: string | undefined
  while (!shutdown.signal.aborted) {
    if (holdRequested || resuming) {
      await waitForResume()
      if (shutdown.signal.aborted) return
      holdRequested = false
      resuming = true
    }
    let vts: Vts | undefined
    phase = 'offline'
    try {
      const { signal } = shutdown
      vts = await Vts.connect(vtsPort, signal)
      if (shutdown.signal.aborted) return
      // Preflight owns no pose. Once driving, leave the socket open for cleanup.
      const cancelSetup = () => vts?.close()
      signal.addEventListener('abort', cancelSetup, { once: true })
      const setup = await prepare(vts).finally(() => signal.removeEventListener('abort', cancelSetup))
      if (!setup || signal.aborted) return
      if (opts.check) {
        if (recheckId && setup.modelID !== recheckId) throw new VtsModelChangedError('VTS model changed on recheck')
        const confirmed = await vts.finishPreflight()
        if (signal.aborted) return
        // Some peers omit close replies. Revalidate once under the same desktop deadline.
        if (!confirmed && !recheckId) {
          console.warn('vts.preflight_recheck')
          recheckId = setup.modelID
          continue
        }
        console.log('ready')
        return
      }
      // Keep a managed session on the first verified ID, even with a legacy
      // name-only profile. Loading another avatar requires operator confirmation.
      if (managed) requiredModelId ??= setup.modelID
      if (holdRequested) continue
      parkVerified = false
      parkVerified = await session(vts, setup)
      if (holdRequested || resuming) continue
      if (shutdown.signal.aborted) return
      if (!vts.open) throw Error('VTS disconnected or model switched.')
      console.warn('Stage disconnected, waiting for fresh snapshot')
      report({ state: 'connecting' })
    } catch (error) {
      if (shutdown.signal.aborted) return
      if (opts.check) {
        // A model event deliberately closes the socket. Preserve that cause over "offline".
        if (vts?.modelChanged || error instanceof VtsModelChangedError) console.log('model_changed')
        else if (error instanceof VtsTimeoutError) console.log('timeout')
        else console.log(vts?.open ? phase : 'offline')
      }
      if (!managed) throw error
      if (holdRequested || resuming) {
        console.warn('vts.change_failed', vts?.modelChanged ? 'model' : phase)
        continue
      }
      report({ state: vts?.open ? phase : 'offline' })
      console.warn('bridge.retry', String(error))
    } finally {
      if (vts?.modelChanged) interrupted = undefined
      vts?.close()
    }
    try { await sleep(managed ? 4000 : 1000, undefined, { signal: shutdown.signal }) }
    catch (error) { if (!shutdown.signal.aborted) throw error }
  }
}
main().then(() => {
  if (releasePending()) {
    console.warn('vts.release_unconfirmed')
    process.exitCode = vtsReleaseUnconfirmed
  }
}).catch(error => { console.error('bridge.failed', String(error)); process.exitCode = 1 })
  .finally(() => { if (process.connected) process.disconnect() })
