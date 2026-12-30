import { randomUUID } from 'node:crypto'
import { giftText, type WorldEvent } from '../../contracts/index'
import { viewers, type Action, type Options, type Snapshot } from '../../contracts/playground'
import { defaults, validateConfig } from '../config'
import { Metrics } from '../Metrics'
import { createTurnSession, type TurnRuntime } from '../TurnRuntime'
import { isRecord, type Submit } from '../types'
import { simulatedDevice, simulatedModel, simulatedTts } from './simulated'

export interface SessionOptions extends Options {
  config?: { path: string; digest: string }
}

export function inputEvent(action: Extract<Action, { viewer: string }>): WorldEvent {
  const { viewer, text, op } = action
  const gift = op === 'gift' ? { room: 'local', id: 'star', name: 'Star', count: 1 } : undefined
  return {
    source: 'playground', id: randomUUID(), ts: Date.now(), uid: 'external:playground:' + viewer,
    nickname: viewer, text: gift ? giftText(gift) : text.trim(), tags: [op], intensity: op === 'chat' ? 0.2 : 0.8,
    ...(gift && { gift }), ...(op === 'sc' && { paidMessage: { text: text.trim(), price: 30 } }),
  }
}

function valid(action: unknown): action is Action {
  if (!isRecord(action)) return false
  switch (action.op) {
    case 'chat': case 'gift': case 'sc':
      return Object.keys(action).length === 3 && viewers.some(v => v === action.viewer) && typeof action.text === 'string' &&
        action.text.length <= 240 && (action.op === 'gift' || !!action.text.trim())
    case 'revoke': return Object.keys(action).length === 2 && typeof action.id === 'string'
    case 'timeout': case 'current': case 'all': case 'pause': case 'resume': return Object.keys(action).length === 1
    default: return false
  }
}

export async function openSession(options: SessionOptions, runtimeDirectory: string, signal: AbortSignal) {
  const { model, audio, config: choice } = options
  if (model && (!model.key?.trim() || !model.name?.trim() || !model.url)) throw Error('model_config')
  const config = await validateConfig({
    port: 8787,
    // Only the simulated sink uses fixed timing. Keep the live defaults for audible playback.
    ...(audio !== 'audible' && { ttsPlaybackMode: 'stream', ttsLoudnessNormalize: false }),
    ...(model && { llmUrl: model.url, llmModel: model.name, llmDialect: 'openai' }),
  }).catch(() => { throw Error('model_config') })
  const metrics = new Metrics()
  const simulation = model ? undefined : simulatedModel()
  const inputs: { event: WorldEvent; row: Snapshot['inputs'][number] }[] = []
  const actions: { at: number; value: string }[] = []
  const start = performance.now()
  function record(value: string, at = performance.now()) {
    actions.push({ at, value })
    if (actions.length > 60) actions.shift()
  }
  let turn = ''
  let segments: Pick<Snapshot['segments'][number], 'index' | 'text'>[] = []
  let coordinator: TurnRuntime
  let finished: TurnRuntime['replyPlayback'] = null
  let error: string | undefined
  const publish: Submit = event => {
    switch (event.type) {
      case 'STATE_THINKING':
        turn = event.id
        finished = null
        error = undefined
        segments = []
        record('started')
        break
      case 'segment_start':
        if (turn === event.id) segments.push({ index: event.index, text: event.text })
        break
      case 'BARGE_IN': record('interrupt ' + event.reason); break
      case 'speak_done':
        if (event.id === turn) {
          // The coordinator still owns this turn during speak_done. Retain only its final facts.
          finished = coordinator.replyPlayback
          for (const [index, at] of finished?.starts ?? []) record('playout ' + (index + 1), at)
          if (!event.ok && !event.cancelled) error ??= 'reply_failed'
          record(event.ok ? 'done' : event.cancelled ? 'cancelled' : 'failed')
        }
    }
  }
  if (audio && !choice) throw Error('audio_config')
  const resources = audio && choice
    ? await (await import('./audio')).openAudio(choice.path, audio === 'audible', metrics, publish, signal, choice.digest)
    : undefined
  try {
    signal.throwIfAborted()
    const device = resources?.device ?? simulatedDevice()
    const tts = resources?.tts ?? simulatedTts()
    const voice = resources?.voice ?? 'bench'
    const turns = createTurnSession({
      config, metrics, runtimeDirectory, voices: [voice], initialSettings: { ...defaults(config), voice },
      initialStageState: {}, auditDirectory: null, completion: simulation?.completion, getLlmKey: () => model?.key,
      tts, device,
      // End this isolated session before settlement can release a queued reply.
      onUnconfirmedStop: () => turns.stop(),
      observe(source, e) {
        if (source !== 'llm' || e.id !== turn) return
        if (e.type === 'request_flushed') record('request_flushed')
        if (e.type === 'watchdog_abort') {
          error = e.reason === 'first_token' ? 'first_token' : 'timeout'
          record(error)
        }
      },
    })
    coordinator = turns.coordinator
    turns.start({ publish, updateSettings() {}, updateStageState() {} })

    async function send(action: unknown) {
      if (!valid(action) || signal.aborted || coordinator.hasUnconfirmedStop) throw Error('invalid_action')
      const { op } = action
      if (action.op === 'chat' || action.op === 'gift' || action.op === 'sc') {
        const event = inputEvent(action)
        inputs.unshift({ event, row: { id: event.id, viewer: action.viewer, kind: action.op, text: event.text } })
        if (inputs.length > 32) inputs.pop()
        record(op + ' ' + action.viewer)
        turns.accept(event)
      } else if (action.op === 'revoke') {
        const entry = inputs.find(item => item.row.id === action.id)
        if (!entry) throw Error('invalid_action')
        record('revoke ' + entry.row.kind + ' ' + entry.row.viewer)
        const result = coordinator.revokeEvents([action.id], entry.row.kind === 'sc' ? 'sc' : 'message')
        if (result.rejected.size) throw Error('invalid_action')
        if ((finished ?? coordinator.replyPlayback)?.eventId === action.id) segments = []
        inputs.splice(inputs.indexOf(entry), 1)
        record('withdrawn')
      } else if (op === 'timeout') {
        if (!simulation) throw Error('invalid_action')
        simulation.arm()
        record('arm first_token after next request_flushed')
      } else {
        record(op)
        const requestId = randomUUID()
        if (op === 'current' || op === 'all') await coordinator.handleCommand({ type: 'BARGE_IN', scope: op, requestId })
        else if (action.op === 'pause' || action.op === 'resume')
          await coordinator.handleCommand({ type: 'QUEUE_CONTROL', op: action.op, requestId })
      }
    }

    function snapshot(): Snapshot {
      const status = coordinator.operatorStatus
      const trace = metrics.traces.read(turn)
      const steps = trace?.steps.filter(s => s.turnId === turn) ?? []
      const playback = finished ?? coordinator.replyPlayback
      const timeline = [...actions]
      if (!finished && playback) {
        for (const [index, at] of playback.starts) timeline.push({ at, value: 'playout ' + (index + 1) })
      }
      const memory = coordinator.context.getMemorySnapshot().pairs.slice(-8).reverse()
        .map(({ nickname, delivery, ending, said }) => ({ nickname, delivery, ending, said }))
      const issue = steps.find(s => ['llm_error', 'synthesis_failed', 'audio_error', 'end_failed', 'blocked'].includes(s.code))
      const problem = coordinator.hasUnconfirmedStop ? 'audio_close' : issue?.code ?? error
      const details = [
        'Model: ' + (model ? 'user endpoint' : 'fixed sample v1') + ' | TTS: ' + (audio ? 'Cosy' : 'simulated') +
          ' | Output: ' + (audio === 'audible' ? 'device' : 'simulated'),
        ...timeline.sort((a, b) => a.at - b.at).slice(-60).map(({ at, value }) => Math.round(at - start) + ' ms  ' + value),
        'Latest interaction: ' + status.llm + ' | error: ' + (problem ?? 'none') +
          ' | latest memory delivery: ' + (memory[0]?.delivery ?? 'none'),
        'Trace: ' + steps.map(s => s.code + (s.status ? '(' + s.status + ')' : '')).join(' > '),
      ]
      return {
        mode: { model: !!model, audio }, status, memory, error: problem, ttsReady: tts.ready, deviceReady: device.ready,
        accepted: playback?.accepted ?? false,
        requeued: status.waiting.filter(q => metrics.traces.read(q.id)?.steps.some(s => s.code === 'retry')).map(q => q.id),
        timeout: simulation?.armed ?? false, feedback: details.join('\n'),
        inputs: inputs.map(({ event, row }) => ({ ...row, last: metrics.traces.read(event)?.last })),
        segments: segments.map(row => ({ ...row, started: playback?.starts.has(row.index) ?? false })),
      }
    }
    return {
      send, snapshot,
      async stop() {
        turns.stop()
        try {
          if (!await turns.drain(4000)) throw Error('audio_close')
        } finally { await resources?.close() }
      },
    }
  } catch (cause) {
    await resources?.close()
    throw cause
  }
}
