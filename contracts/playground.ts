import type { MemoryChatPair, OperatorStatus } from './index'
import type { TraceCode } from './trace'

// Private desktop IPC only. These are not live client frames.
export const viewers = ['Ava', 'Kai', 'Sam'] as const
export type Viewer = typeof viewers[number]
export type Kind = 'chat' | 'gift' | 'sc'
export type Action = { op: Kind; viewer: Viewer; text: string } | { op: 'revoke'; id: string } |
  { op: 'pause' | 'resume' | 'current' | 'all' | 'timeout' }
export interface Options {
  model?: { url: string; name: string; key: string }
  audio?: 'silent' | 'audible'
}
export interface Snapshot {
  mode: { model: boolean; audio?: Options['audio'] }
  status: OperatorStatus
  accepted: boolean
  requeued: string[]
  inputs: { id: string; viewer: Viewer; kind: Kind; text: string; last?: TraceCode }[]
  segments: { index: number; text: string; started: boolean }[]
  memory: Pick<MemoryChatPair, 'nickname' | 'delivery' | 'said' | 'ending'>[]
  timeout: boolean
  error?: string
  ttsReady: boolean
  deviceReady: boolean
  feedback: string
}
