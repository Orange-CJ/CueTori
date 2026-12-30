import { setTimeout as wait } from 'node:timers/promises'
import { audioFormat } from '../../contracts/index'
import type { CompletionSource } from '../turn/ModelCompletion'
import type { CoordinatorDeps } from '../TurnRuntime'

export const sample = 'I remember the first sentence. Can you stop the second one?'

async function pause(ms: number, signal: AbortSignal) {
  try { await wait(ms, undefined, { signal }) }
  catch (error) { if (!signal.aborted) throw error }
}

export function simulatedModel() {
  let armed = false
  const completion: CompletionSource = {
    ready: true,
    open(_, signal, progress, seal) {
      return {
        async *stream() {
          const stall = armed
          armed = false
          seal()
          progress({ type: 'request', attempt: 1 })
          progress({ type: 'request_flushed' })
          if (stall) {
            if (!signal.aborted) await new Promise<void>(resolve =>
              signal.addEventListener('abort', () => resolve(), { once: true }))
            return
          }
          await pause(1600, signal)
          if (signal.aborted) return
          yield { type: 'text', delta: sample }
          yield { type: 'done', finishReason: 'stop' }
        },
      }
    },
  }
  return { completion, arm() { armed = true }, get armed() { return armed } }
}

export function simulatedTts(): CoordinatorDeps['tts'] {
  return {
    ready: true, voice: 'bench', productionRtf: 1,
    async *synthesize() {
      yield { samples: new Float32Array(2400), sampleRate: audioFormat.sampleRate }
    },
  }
}

// Pace the existing producer. No playback queue or caption-to-speech inference here.
export function simulatedDevice(): CoordinatorDeps['device'] {
  let played: ((id: string, ts: number, index?: number) => void) | undefined
  let last = ''
  return {
    ready: true,
    filler: () => false,
    bindPlayback(receipt) { played = receipt },
    async submit(_, { id, index }, signal, written) {
      if (signal.aborted) return false
      written?.()
      if (last !== id + '/' + index) {
        last = id + '/' + index
        played?.(id, Date.now(), index)
        await pause(index === 0 ? 2400 : 5400, signal)
      }
      return true
    },
    async cutoff() { return true },
    async end(_, ended) { ended(); return true },
  }
}
