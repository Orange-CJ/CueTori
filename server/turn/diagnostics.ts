import type { FaultCode, MemoryChatPair, TurnTiming, WorldEvent } from '../../contracts/index'
import type { TraceCode, TraceStep } from '../../contracts/trace'
import type { RequestProgress } from '../types'

export type TraceFields = Pick<TraceStep, 'memory' | 'segmentIndex' | 'delayMs' | 'status' | 'relatedTraceId' | 'requestAttempt' | 'round'>

// The scheduler writes observations. Reading, indexing and persisting them belong to the host.
export interface TurnTrace {
  receive(event: WorldEvent, paid: boolean, drop?: 'duplicate' | 'revoked'): void
  adopt(aliases: readonly [original: WorldEvent, replacement: WorldEvent][]): void
  merge(kept: WorldEvent, incoming: WorldEvent): void
  link(event: WorldEvent, id: string): void
  start(event: WorldEvent, turnId: string): string | undefined
  note(key: WorldEvent | string, code: TraceCode, fields?: TraceFields): void
  finish(key: WorldEvent | string, outcome: TraceCode, related?: WorldEvent): void
  preempt(current: WorldEvent, next: WorldEvent): void
  requestObserver(event: WorldEvent): (signal: RequestProgress | { type: 'content_finished' }) => void
}

export interface TurnDiagnostics {
  // Health state is retained even when reporting is disabled.
  readonly faults: Set<FaultCode>
  readonly traces: TurnTrace
  readonly recap: {
    idle(): string | undefined
    alert(kind: 'timeout' | 'fallback' | 'audioError', session?: string): void
    turn(session: string | undefined, proactive: boolean, timing: TurnTiming, arrived: number, delivery?: MemoryChatPair['delivery']): void
  }
  count(name: string, amount?: number): void
  sample(name: string, value: number): void
  recordTurn(turn: TurnTiming): void
  p95(name: string): number | null
}

const skip = () => undefined
export function silentDiagnostics(faults: Set<FaultCode>): TurnDiagnostics {
  return {
    faults, count: skip, sample: skip, recordTurn: skip, p95: () => null,
    traces: {
      receive: skip, adopt: skip, merge: skip, link: skip, start: skip, note: skip,
      finish: skip, preempt: skip, requestObserver: () => skip,
    },
    recap: { idle: skip, turn: skip, alert: skip },
  }
}
