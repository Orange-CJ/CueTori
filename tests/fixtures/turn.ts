import type { TestContext } from 'node:test'
import { EventEmitter, once } from 'node:events'
import type { RequestListener } from 'node:http'
import { audioFormat, type AudioChunk, type Payload, type Sentence, type ServerPayloads } from '../../contracts/index'
import { Window } from '../../server/Window'
import type { PendingReply } from '../../server/ReplyCandidates'
import { ReplyQueue } from '../../server/ReplyQueue'
import type { ContextManager } from '../../server/ContextManager'
import { Metrics } from '../../server/Metrics'
import { TurnRuntime, type CoordinatorDeps } from '../../server/TurnRuntime'
import { baseSettings, makeDummyConfig, makeEvent, samplePcm } from '../fixtures'
import { llmEndpoint } from './sse'

export const firstSentence = '欢迎你来到直播间。'
export const secondSentence = '今天我们聊点新的。'
export const longSentence = '欢迎你来到直播间，今晚我们先和大家打个招呼，再一起聊聊最近发生的趣事。'
export const samples = samplePcm

// Fail pipeline construction once, without relying on a stage listener throwing.
export function failFirstSpeechSetup(): CoordinatorDeps['tts'] {
  let fail = true
  return {
    ready: true, productionRtf: 1,
    get firstBufferSec() {
      if (!fail) return 0
      fail = false
      throw Error('setup failure')
    },
    async *synthesize() { yield { samples, sampleRate: audioFormat.sampleRate } },
  }
}

export function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

export function waitingWindow(metrics = new Metrics(), beforeEvent?: ConstructorParameters<typeof Window>[4]) {
  const window: Window = new Window(metrics, batch =>
    queue.prepare(batch, 'wait', window.viewers.at(batch.decidedAt)), () => false, () => false, beforeEvent)
  const queue = new ReplyQueue(metrics, window.inputs, window.viewers, () => false)
  return { window, queue }
}

// Observe one isolated batch through the same allocation and commit as a paused turn.
export function observedWindow(metrics: Metrics, inspect: (item: PendingReply, queue: ReplyQueue) => void,
  filler: ConstructorParameters<typeof Window>[2], revoked = (id: string) => false,
  filter?: ConstructorParameters<typeof Window>[4]) {
  const window: Window = new Window(metrics, batch => {
    const queue = new ReplyQueue(metrics, window.inputs, window.viewers, revoked)
    const plan = queue.prepare(batch, 'wait', window.viewers.at(batch.decidedAt))
    return { effective: plan.effective, commit: () => {
      plan.commit()
      if (queue.head) inspect(queue.head, queue)
    } }
  }, filler, revoked, filter)
  return window
}

export async function setupTurn(
  t: TestContext,
  llm: RequestListener,
  options: {
    device?: CoordinatorDeps['device']
    tts?: CoordinatorDeps['tts']
    ttsPlaybackMode?: CoordinatorDeps['config']['ttsPlaybackMode']
    synthesize?: CoordinatorDeps['tts']['synthesize']
    cutoffAcknowledged?: Promise<void>
    submitAcknowledged?: Promise<void>
    plugins?: CoordinatorDeps['plugins']
    replyProvider?: CoordinatorDeps['replyProvider']
    observe?: CoordinatorDeps['observe']
    beforeEvent?: CoordinatorDeps['beforeEvent']
    diagnostics?: CoordinatorDeps['diagnostics']
    onDirty?: ConstructorParameters<typeof ContextManager>[1]
    thinking?: 'disabled' | 'low'
    blockedWords?: string[]
    blockedReply?: string
    shutdownSignal?: AbortSignal
  } = {}
) {
  const llmUrl = await llmEndpoint(t, llm)
  const metrics = new Metrics()
  const events: Payload<ServerPayloads>[] = []
  const notices = new EventEmitter()
  const deviceCalls: string[] = []
  const submissions: { chunk: AudioChunk; sentence: Sentence; signal: AbortSignal }[] = []
  const sentences: Sentence[] = []
  const device: CoordinatorDeps['device'] = options.device ?? {
    ready: true,
    pid: 0,
    filler: () => false,
    async submit(chunk, sentence, signal) {
      submissions.push({ chunk, sentence, signal })
      deviceCalls.push('submit')
      notices.emit('submit')
      await options.submitAcknowledged
    },
    async end() { deviceCalls.push('end'); notices.emit('end') },
    async cutoff() {
      deviceCalls.push('cutoff')
      await options.cutoffAcknowledged
    },
  }
  const synthesize: CoordinatorDeps['tts']['synthesize'] = options.synthesize ?? (async function* () {
    yield { samples, sampleRate: audioFormat.sampleRate }
  })
  const coordinator = new TurnRuntime({
    config: makeDummyConfig({
      llmUrl,
      ttsPlaybackMode: options.ttsPlaybackMode ?? 'stream',
      blockedWords: options.blockedWords ?? [],
      ...(options.blockedReply !== undefined && { blockedReply: options.blockedReply }),
    }),
    runtimeDirectory: 'unused',
    metrics,
    summarize: async () => '',
    memory: options.onDirty && { schedule: options.onDirty, flush: async () => true },
    profiles: { enabled: true, ttlDays: 30 },
    beforeEvent: options.beforeEvent,
    diagnostics: options.diagnostics,
    tts: options.tts ?? {
      ready: true,
      voice: 'bench',
      productionRtf: 1,
      async *synthesize(sentence, signal, onFailure, onFatal) {
        const { id, index, text, emotion } = sentence
        sentences.push({ id, index, text, emotion })
        yield* synthesize(sentence, signal, onFailure, onFatal)
      },
    },
    device,
    voices: ['bench'],
    plugins: options.plugins,
    replyProvider: options.replyProvider,
    initialSettings: { ...baseSettings, thinking: options.thinking ?? baseSettings.thinking },
    initialStageState: {},
    shutdownSignal: options.shutdownSignal ?? new AbortController().signal,
    observe: options.observe ?? (() => {}),
    auditDirectory: null,
  })
  t.after(() => coordinator.close())
  const { context } = coordinator
  const window = coordinator.attach({
    publish(event) {
      events.push(event)
      if (event.type === 'speak_done') deviceCalls.push('speak_done')
      notices.emit(event.type, event)
    },
    updateSettings() {},
    updateStageState() {},
  })

  function start(viewer = makeEvent(), timeoutMs = 3500) {
    const done = once(notices, 'speak_done', { signal: AbortSignal.timeout(timeoutMs) })
    window.accept(viewer)
    window.flush()
    return done.then(([event]) => event as Payload<ServerPayloads, 'speak_done'>)
  }

  return { coordinator, context, metrics, events, notices, sentences, submissions, deviceCalls, window, start }
}
