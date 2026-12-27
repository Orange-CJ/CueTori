import type { MemoryChatPair, PaidOutcome } from '../../contracts/index'
import type { TurnTextStream } from '../TurnTextStream'
import type { ActiveTurn } from './types'

interface ReplyResult {
  complete: boolean
  audioOk: boolean
  said: string
  hasSentenceFailure: boolean
  retryIfUndelivered: boolean
  canRetryPaid: boolean
}

export type ReplySettlement = ReturnType<typeof decideReply>

export function shouldRetryPaid(turn: ActiveTurn, blocked: boolean, canRetry: boolean, requested = turn.retryUnplayedPaid): boolean {
  return !!requested && canRetry && !turn.revoked && !blocked &&
    turn.decision.priority >= 3 && turn.playback.firstAccepted === null
}

// Read these facts together after the last safety flush and any device cutoff.
export function decideReply(turn: ActiveTurn, text: TurnTextStream, result: ReplyResult) {
  const { decision, playback } = turn
  const { blocked, midTurnBlocked, clamped, caption } = text
  const { said } = result
  const aborted = turn.abort.signal.aborted
  const hasCaption = !!caption.trim()
  let ending: MemoryChatPair['ending'] = result.complete && !clamped ? 'done' : 'truncated'
  if (aborted) ending = midTurnBlocked ? 'truncated' : 'interrupted'
  else if (blocked && !midTurnBlocked && caption) ending = 'done'
  // A locally capped answer can count as played while remaining truncated in history.
  const ok = (ending === 'done' || clamped) && !playback.stopped && !midTurnBlocked && result.audioOk
  if (!ok && ending === 'done') ending = 'truncated'
  const cancelled = ending === 'interrupted'
  const paidOutcome: PaidOutcome = blocked ? 'filtered' : ok ? 'replied' : cancelled ? 'interrupted' : 'failed'
  const captionOnly = !ok && !aborted && playback.firstAccepted === null && !blocked && hasCaption
  const retryRequested = turn.retryUnplayedPaid || (result.retryIfUndelivered && !aborted && !hasCaption)
  const requeue = shouldRetryPaid(turn, blocked, result.canRetryPaid, retryRequested)
  const skip = turn.revoked || turn.sourceRevoked ? 'revoked' : blocked ? 'blocked' :
    requeue ? 'retry' : !hasCaption ? 'no_caption' : undefined
  const delivery: MemoryChatPair['delivery'] = skip ? undefined :
    said ? (playback.ended && !result.hasSentenceFailure ? 'spoken' : 'partial') :
    captionOnly ? 'caption_only' : 'unconfirmed'
  const markReplied = decision.kind !== 'idle' && !turn.revoked && !requeue && ((ok && !!said) || blocked)
  return { ok, ending, paidOutcome, captionOnly, cancelled, retryRequested, skip, delivery, markReplied } as const
}
