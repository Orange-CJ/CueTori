import type { Mood, OperatorStatus, ServerPayloads, StreamEvent } from '../../contracts/index'
import type { Config } from '../config'
import type { ContextManager } from '../ContextManager'
import type { LlmEndpoint, RequestTrace } from '../LLMStreamWorker'
import type { Metrics } from '../Metrics'
import type { OperatorDeps } from '../OperatorCommands'
import type { PlaybackDevice } from '../PlaybackSession'
import type { PluginHost } from '../PluginHost'
import type { Prompt, SentenceEngine, StreamEngine, Submit } from '../types'

type TtsWorker = SentenceEngine & { ready: boolean; voice: string }

// External reply providers get text-only fallback, without model tool grants.
interface ReplyProvider {
  readonly firstClauseChars: number
  readonly ready: boolean
  recover(persona: string): number
  invalidate(): void
  stream(prompt: Prompt, selectedText: string | undefined, signal: AbortSignal,
    trace: (event: RequestTrace) => void, fallback: StreamEngine, tail: (reason: string) => void): AsyncIterable<StreamEvent>
}

export interface CoordinatorDeps extends OperatorDeps {
  getAstraStatus?: () => OperatorStatus['astra']
  replyProvider?: ReplyProvider
  config: Config
  metrics: Metrics
  context: ContextManager
  plugins?: Pick<PluginHost, 'references' | 'modelTools'> | null
  tts: TtsWorker
  device: PlaybackDevice
  shutdownSignal: AbortSignal
  observe: (source: string, raw: Record<string, unknown>) => void
  auditDirectory: string | null
  getLlmKey?: () => string | undefined
  onProviderUsage?: LlmEndpoint['onProviderUsage']
  requestBudget?: LlmEndpoint['budget']
  idleIntervalOverrideMs?: number
}

export interface PlaybackHost {
  emit: Submit
  emitSpeakDone(result: ServerPayloads['speak_done']): void
  getMood(priority?: number): Mood
  pendingCutoff(): Promise<void> | null
}
