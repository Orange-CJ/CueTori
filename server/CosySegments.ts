import { initial, type Sentence } from '../contracts/index'
import { DEFAULT_FIRST_CLAUSE_WEAK_MIN_CHARS, SentenceStream } from './SentenceStream'
import { ARTIFACT_RATE, CosyArtifactFilter } from './CosyArtifactFilter'
import type { SegmentPolicy } from './types'

// Cosy can stop at the first full stop and still report a successful job.
// Keep interjections together. A continuation filling half the 48-character
// budget in Han alone gets its own job, regardless of trailing punctuation.
function splitLongContinuation(text: string): string[] {
  const parts: string[] = []
  let start = 0
  for (const stop of text.matchAll(/(?:[。！？!?；;\n]+|(?<=\p{Script=Han})\.(?!\.))[”’」』）)】\]]*/gu)) {
    const cut = stop.index + stop[0].length
    const rest = text.slice(cut)
    if ((rest.match(/\p{Script=Han}/gu)?.length ?? 0) < initial.maxSentenceChars / 2) break
    const head = text.slice(start, cut)
    if ((head.match(/\p{Script=Han}/gu)?.length ?? 0) < 6) continue
    parts.push(head)
    start = cut
  }
  parts.push(text.slice(start))
  return parts
}

// The device needs the next group at the start of the last 20 ms callback.
// Reserve two more callbacks for variation in generation and IPC.
const DEVICE_CALLBACK_MS = 20
const FIRST_GROUP_JITTER_MS = 2 * DEVICE_CALLBACK_MS
const FIRST_GROUP_LEAD_MS = DEVICE_CALLBACK_MS + FIRST_GROUP_JITTER_MS
const START_HOLD_BUDGET_MS = 100

// Predict a hold relative to the first raw PCM. Only the pipeline owns the clock and credits.
export function cosyGroupHoldMs(
  groupSec: number, estimatedSec: number, waitingForText: boolean, intervalMs?: number,
  current?: { generationMs: number; projectedIntervalMs?: number },
): number {
  const durationMs = groupSec * 1000
  // On the first turn we have no interval yet. The next group may already be
  // slower than real time even when the first group finished just in time.
  const startupMs = current ? current.generationMs + FIRST_GROUP_LEAD_MS : 0
  const previousMs = intervalMs ?? Math.max(durationMs, startupMs)
  const projectedMs = current?.projectedIntervalMs ?? previousMs
  const slowing = projectedMs > previousMs + FIRST_GROUP_JITTER_MS
  const expectedMs = slowing ? projectedMs : previousMs
  // A scaled interval is less reliable across different texts. Protect the
  // prediction error separately from the usual generation and IPC jitter.
  const nearRealtime = current && current.generationMs > durationMs - FIRST_GROUP_JITTER_MS
  const uncertain = slowing || (nearRealtime && previousMs > durationMs)
  const leadMs = FIRST_GROUP_LEAD_MS + (uncertain ? FIRST_GROUP_JITTER_MS : 0)
  const budgetMs = START_HOLD_BUDGET_MS + (nearRealtime ? FIRST_GROUP_JITTER_MS : 0)
  let holdMs = Math.min(budgetMs, expectedMs + leadMs - durationMs)
  if (current && current.generationMs > durationMs) {
    // First-group startup is not a steady RTF. Extrapolate only the overrun
    // beyond the normal hold budget. Allow one extra lead without a prior.
    const uncertaintyMs = current.projectedIntervalMs === undefined ? FIRST_GROUP_LEAD_MS : 0
    const overrunMs = current.generationMs - durationMs + uncertaintyMs
    const deficitMs = Math.max(0, overrunMs - START_HOLD_BUDGET_MS) * estimatedSec / groupSec
    const slowHoldMs = Math.max(expectedMs - durationMs, overrunMs, deficitMs) + FIRST_GROUP_LEAD_MS
    holdMs = Math.max(holdMs, slowHoldMs)
  }
  return waitingForText ? Math.max(260, holdMs) : holdMs
}

export const cosySegments: SegmentPolicy = {
  maxChars: initial.maxSentenceChars,
  minOpeningSec: 0,
  inputWaitMs: 500,
  holdBudgetMs: START_HOLD_BUDGET_MS,
  createFilter() {
    const artifacts = new CosyArtifactFilter()
    return (smoothed, original, rate) => rate === ARTIFACT_RATE ? artifacts.process(smoothed, original) : smoothed
  },
  async *split(input, opening, signal) {
    if (signal.aborted) return
    if (Array.from(input.text).length <= this.maxChars) {
      yield* splitLongContinuation(input.text)
      return
    }
    const splitter = new SentenceStream(input.id, input.emotion, initial.minSentenceChars, this.maxChars, true,
      input.index === 0 ? {
        firstClauseWeakCut: true,
        firstClauseWeakMinChars: DEFAULT_FIRST_CLAUSE_WEAK_MIN_CHARS,
      } : {}
    )
    const stop = () => splitter.cancel()
    signal.addEventListener('abort', stop, { once: true })
    const write = (async () => {
      await splitter.append(input.text)
      await splitter.end()
    })()
    let previous: Sentence | null = null
    try {
      for await (const part of splitter) {
        if (signal.aborted) break
        const firstImmediateClause = opening && previous !== null && Array.from(previous.text).length >= 6
        if (
          previous !== null &&
          !firstImmediateClause &&
          previous.emotion === part.emotion &&
          Array.from(part.text).length < 12 &&
          Array.from(previous.text + part.text).length <= this.maxChars
        ) previous.text += part.text
        else {
          if (previous !== null) {
            yield* splitLongContinuation(previous.text)
            opening = false
          }
          previous = part
        }
      }
      await write
      if (previous !== null && !signal.aborted) yield* splitLongContinuation(previous.text)
    } finally {
      splitter.cancel()
      signal.removeEventListener('abort', stop)
    }
  },
}
// A fresh worker has no measured callback interval. Keep one extra group in reserve.
export const coldCosySegments: SegmentPolicy = { ...cosySegments, minOpeningSec: 1.2, inputWaitMs: 850 }
