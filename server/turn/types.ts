import type { Mood, PaidOutcome, ServerPayloads, Settings, WorldEvent } from '../../contracts/index'
import type { PlaybackConfig } from '../TTSPipeline'
import type { ContextManager, PromptSources } from '../ContextManager'
import type { TraceCode } from '../../contracts/trace'
import type { TurnDiagnostics } from './diagnostics'
import type { PlaybackDevice, PlaybackSession } from '../PlaybackSession'
import type { CompletionSource, ModelEvent, ModelTool } from './ModelCompletion'
import type { AttachProviderSession, BeforeEvent, Prompt, RequestProgress, SentenceEngine, Submit } from '../types'
import type { Decision } from '../ReplyCandidates'

type TtsWorker = SentenceEngine & { ready: boolean; voice: string }

// A session can decline an input. It never receives credentials or a callable fallback.
interface ReplyProvider {
  readonly trace?: TraceCode
  readonly firstClauseChars: number
  readonly ready: boolean
  recover(persona: string): number
  invalidate(): void
  stream(prompt: Prompt, selectedText: string | undefined, signal: AbortSignal,
    progress: (event: RequestProgress) => void, tail: (reason: string) => void,
    attach: AttachProviderSession): AsyncIterable<ModelEvent | { type: 'unavailable' }>
}

export interface TurnSettings {
  readonly settings: Settings
  readonly discussionStartedAt: number
}

export interface TurnDeps {
  config: PlaybackConfig & { cosyBufferSeconds: number; blockedWords: string[]; blockedReply: string; idleTopics: string[] }
  metrics: TurnDiagnostics
  context: ContextManager
  references?: (input: WorldEvent, signal: AbortSignal) => Promise<string[] | undefined>
  modelTools?: () => ModelTool[]
  tts: TtsWorker
  device: PlaybackDevice
  voices: readonly string[]
  beforeEvent?: BeforeEvent
  shutdownSignal: AbortSignal
  observe: (source: string, raw: Record<string, unknown>) => void
  completion: CompletionSource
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
  openCompletion: CompletionSource['open']
  refreshInputs(turn: ActiveTurn): readonly WorldEvent[]
  authFailed(): void
  backoff(until: number): void
  canRetryPaid(): boolean
  hasFiller(id: string): boolean
  settled(turn: ActiveTurn, outcome: PaidOutcome | 'retry'): void
}

export type ReplyDeps = Pick<TurnDeps, 'config' | 'tts' | 'context' | 'references' | 'modelTools' | 'metrics' | 'observe'
  | 'replyProvider'>

export interface ReplyContext {
  session: string | undefined
  settings: Settings
  selectedInDiscussion: boolean
}
