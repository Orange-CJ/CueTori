import type { TestContext } from 'node:test'
import { EventEmitter } from 'node:events'
import type { RequestListener } from 'node:http'
import { audioFormat, type AudioChunk, type Payload, type Sentence, type ServerPayloads } from '../../contracts/index'
import type { ContextManager } from '../../server/ContextManager'
import { Metrics } from '../../server/Metrics'
import { TurnRuntime, type CoordinatorDeps } from '../../server/TurnRuntime'
import { baseSettings, makeDummyConfig, samplePcm } from '../fixtures'
import { fixtureDir } from './workspace'
import { llmEndpoint } from './sse'

export async function setupCoordinator(
  t: TestContext,
  llm: RequestListener,
  options: {
    configOverrides?: Partial<ReturnType<typeof makeDummyConfig>>
    settingsOverrides?: Partial<typeof baseSettings>
    idleIntervalOverrideMs?: number
    device?: CoordinatorDeps['device']
    ttsReady?: boolean
    context?: ContextManager
  } = {}
) {
  const dir = await fixtureDir(t, 'vtuber-coordinator-')
  const llmUrl = await llmEndpoint(t, llm)
  const metrics = new Metrics()
  const events: Payload<ServerPayloads>[] = []
  const notices = new EventEmitter()
  const deviceCalls: string[] = []
  const spokenSentences: Sentence[] = []

  const device: CoordinatorDeps['device'] = options.device ?? {
    ready: true,
    pid: 0,
    filler: () => false,
    async submit() {
      deviceCalls.push('submit')
      notices.emit('submit')
      return true
    },
    async end() {
      deviceCalls.push('end')
      return true
    },
    async cutoff() {
      deviceCalls.push('cutoff')
    },
  }

  const coordinator = new TurnRuntime({
    config: makeDummyConfig({
      llmUrl,
      ttsPlaybackMode: 'stream',
      ...options.configOverrides,
    }),
    runtimeDirectory: dir,
    metrics,
    ...(options.context ? { context: options.context } : {
      summarize: async () => '',
      profiles: { enabled: true, ttlDays: 30, persistHistory: true },
    }),
    tts: {
      ready: options.ttsReady ?? true,
      voice: 'bench',
      productionRtf: 1,
      async *synthesize(sentence: Sentence): AsyncGenerator<AudioChunk> {
        spokenSentences.push({ ...sentence })
        yield { samples: samplePcm, sampleRate: audioFormat.sampleRate }
      },
    },
    device,
    voices: ['bench'],
    initialSettings: { ...baseSettings, ...options.settingsOverrides },
    initialStageState: {},
    shutdownSignal: new AbortController().signal,
    observe: () => {},
    auditDirectory: null,
    idleIntervalOverrideMs: options.idleIntervalOverrideMs,
  })

  t.after(() => coordinator.close())
  const { context } = coordinator
  const window = coordinator.attach(
    {
      publish(event) {
        events.push(event)
        notices.emit(event.type, event)
      },
      updateSettings() {},
      updateStageState() {},
    }
  )

  return { coordinator, context, metrics, events, notices, deviceCalls, spokenSentences, window, dir }
}
