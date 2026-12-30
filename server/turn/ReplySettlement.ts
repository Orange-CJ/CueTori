import type { MemoryChatPair, PaidOutcome } from '../../contracts/index'
import type { TurnTextStream } from '../TurnTextStream'
import type { ActiveTurn } from './types'

interface ReplyResult {
  finishAccepted: boolean
  audioOk: boolean
  said: string
  retryIfUndelivered: boolean
  canRetryPaid: boolean
}

export type ReplySettlement = ReturnType<typeof decideReply>

// Without a settlement (setup failed), only preemption during cleanup can request a retry.
export function shouldRetryPaid(turn: ActiveTurn, blocked: boolean, allowed: boolean, requested = turn.interruptedBy === 'priority'): boolean {
  return requested && allowed && !blocked && !turn.revoked && turn.interruptedBy !== 'operator' &&
    turn.decision.kind === 'paid' && turn.playback.firstAccepted === null
}

// Read these facts together after the last safety flush and any device cutoff.
export function decideReply(turn: ActiveTurn, text: TurnTextStream, result: ReplyResult) {
  const { decision, playback } = turn
  const { blocked, midTurnBlocked, clamped, caption } = text
  const { said } = result
  const aborted = turn.abort.signal.aborted
  const hasCaption = !!caption.trim()
  // A local cap shortens the recorded answer. It cannot overrule a provider error.
  const answered = result.finishAccepted || (blocked && hasCaption)
  const ok = answered && !aborted && !playback.stopped && !midTurnBlocked && result.audioOk
  const cancelled = aborted && !midTurnBlocked
  const ending: MemoryChatPair['ending'] = cancelled ? 'interrupted' : ok && !clamped ? 'done' : 'truncated'
  const paidOutcome: PaidOutcome = blocked ? 'filtered' : ok ? 'replied' : cancelled ? 'interrupted' : 'failed'
  const captionOnly = !ok && !aborted && playback.firstAccepted === null && !blocked && hasCaption
  const requested = turn.interruptedBy === 'priority' || (result.retryIfUndelivered && !hasCaption)
  const requeue = shouldRetryPaid(turn, blocked, result.canRetryPaid, requested)
  const markReplied = decision.kind !== 'idle' && !turn.revoked && !requeue && ((ok && !!said) || blocked)
  return { ok, ending, paidOutcome, captionOnly, cancelled, requeue, hasCaption, markReplied } as const
}

// Provider invalidation can synchronously withdraw a prompt source after playback has settled.
export function decideMemory(turn: ActiveTurn, blocked: boolean, result: ReplySettlement, said: string, hasSentenceFailure: boolean) {
  const skip = turn.revoked || turn.sourceRevoked ? 'revoked' : blocked ? 'blocked' :
    result.requeue ? 'retry' : !result.hasCaption ? 'no_caption' : undefined
  const delivery: MemoryChatPair['delivery'] = skip ? undefined :
    said ? (turn.playback.ended && !hasSentenceFailure ? 'spoken' : 'partial') :
    result.captionOnly ? 'caption_only' : 'unconfirmed'
  return { skip, delivery } as const
}
