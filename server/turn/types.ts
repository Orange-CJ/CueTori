import type { Mood, PaidOutcome, ServerPayloads, Settings, StreamEvent, WorldEvent } from '../../contracts/index'
import type { PlaybackConfig } from '../TTSPipeline'
import type { ContextManager, PromptSources } from '../ContextManager'
import type { LlmEndpoint } from '../LlmEndpoint'
import type { TurnDiagnostics } from './diagnostics'
import type { PlaybackDevice, PlaybackSession } from '../PlaybackSession'
import type { ModelTool } from '../PluginTools'
import type { AttachProviderSession, BeforeEvent, Prompt, RequestProgress, SentenceEngine, StreamEngine, Submit } from '../types'
import type { Decision } from '../ReplyCandidates'

type TtsWorker = SentenceEngine & { ready: boolean; voice: string }

// External reply providers get text-only fallback, without model tool grants.
interface ReplyProvider {
  readonly firstClauseChars: number
  readonly ready: boolean
  recover(persona: string): number
  invalidate(): void
  stream(prompt: Prompt, selectedText: string | undefined, signal: AbortSignal,
    progress: (event: RequestProgress) => void, fallback: StreamEngine, tail: (reason: string) => void, attach: AttachProviderSession): AsyncIterable<StreamEvent>
}

export interface TurnSettings {
  readonly settings: Settings
  readonly discussionStartedAt: number
}

export interface TurnDeps {
  config: PlaybackConfig & { cosyBufferSeconds: number; blockedWords: string[]; blockedReply: string; idleTopics: string[] }
  metrics: TurnDiagnostics
  context: ContextManager
  plugins?: {
    references(input: WorldEvent, signal: AbortSignal): Promise<string[] | undefined>
    modelTools(): ModelTool[]
  } | null
  tts: TtsWorker
  device: PlaybackDevice
  voices: readonly string[]
  beforeEvent?: BeforeEvent
  shutdownSignal: AbortSignal
  observe: (source: string, raw: Record<string, unknown>) => void
  getLlmKey: () => string | undefined
  endpoint: LlmEndpoint
  replyProvider?: ReplyProvider
  idleIntervalOverrideMs?: number
}

export interface PlaybackHost {
  emit: Submit
  emitSpeakDone(result: ServerPayloads['speak_done']): void
  getMood(priority?: number): Mood
}

export interface ActiveTurn {
  decision: Decision
  abort: AbortController
  modelAbort: AbortController
  started: number
  playback: PlaybackSession
  filteredWithoutReply?: boolean
  revoked?: boolean
  // Edits affect prompts that could still be resent. Revocations also cover playback and commit.
  promptSources?: PromptSources
  promptSealed?: boolean
  sourceRevoked?: boolean
  interruptedBy?: 'priority' | 'operator'
}

export interface ReplyHost extends PlaybackHost {
  requestKey(): string | undefined
  refreshInputs(turn: ActiveTurn): readonly WorldEvent[]
  authFailed(): void
  backoff(until: number): void
  canRetryPaid(): boolean
  hasFiller(id: string): boolean
  settled(turn: ActiveTurn, outcome: PaidOutcome | 'retry'): void
}

export type ReplyDeps = Pick<TurnDeps, 'config' | 'tts' | 'context' | 'plugins' | 'metrics' | 'observe'
  | 'replyProvider' | 'endpoint'>

export interface ReplyContext {
  session: string | undefined
  settings: Settings
  selectedInDiscussion: boolean
}
