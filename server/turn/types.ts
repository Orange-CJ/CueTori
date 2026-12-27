import type { Mood, OperatorStatus, PaidOutcome, ServerPayloads, Settings, StreamEvent, WorldEvent } from '../../contracts/index'
import type { Config } from '../config'
import type { ContextManager, PromptSources } from '../ContextManager'
import type { LlmEndpoint, RequestTrace } from '../LLMStreamWorker'
import type { Metrics } from '../Metrics'
import type { OperatorDeps } from '../OperatorCommands'
import type { PlaybackDevice, PlaybackSession } from '../PlaybackSession'
import type { PluginHost } from '../PluginHost'
import type { Prompt, SentenceEngine, StreamEngine, Submit } from '../types'
import type { Decision } from '../ReplyCandidates'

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

export interface ActiveTurn {
  decision: Decision
  abort: AbortController
  tailAbort?: AbortController
  started: number
  playback: PlaybackSession
  filteredWithoutReply?: boolean
  revoked?: boolean
  // Edits affect prompts that could still be resent. Revocations also cover playback and commit.
  promptSources?: PromptSources
  promptSealed?: boolean
  sourceRevoked?: boolean
  retryUnplayedPaid?: boolean
}

export interface ReplyHost extends PlaybackHost {
  requestKey(): string | undefined
  refreshPeers(decision: Decision): readonly WorldEvent[]
  authFailed(turn: ActiveTurn): Promise<void> | null
  backoff(until: number): void
  canRetryPaid(): boolean
  hasFiller(id: string): boolean
  settled(turn: ActiveTurn, outcome: PaidOutcome, requeue: boolean): void
}

export type ReplyDeps = Pick<CoordinatorDeps, 'config' | 'tts' | 'context' | 'plugins' | 'metrics' | 'observe'
  | 'replyProvider' | 'onProviderUsage' | 'requestBudget'>

export interface ReplyContext {
  session: string | undefined
  settings: Settings
  selectedInDiscussion: boolean
}
