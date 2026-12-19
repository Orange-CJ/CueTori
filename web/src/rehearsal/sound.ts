import type { EmotionTag } from '../../../contracts/index'

// A short original two-oscillator trill per syllable. No sample data or downloaded sound fonts.
const melodies: Record<EmotionTag, number[]> = {
  neutral: [0, 4, 7, 4, 2], happy: [4, 7, 11, 12, 9, 7], sad: [4, 2, 0, -3, -5],
  surprised: [0, 9, 12, 7, 11], angry: [2, 2, -3, 0, -5], pout: [4, 4, 2, 0, -3],
}

export type Clip = { pcm: Float32Array; sampleRate: number }

export function chirp(text: string, emotion: EmotionTag): Clip {
  const sampleRate = 24000
  const step = emotion === 'sad' ? 0.215 : 0.183
  const chars = Array.from(text)
  const pcm = new Float32Array(Math.ceil((chars.length * step + 0.13) * sampleRate))
  const tune = melodies[emotion]
  chars.forEach((char, index) => {
    if (/\p{P}/u.test(char)) return
    const start = Math.round((index * step + 0.035) * sampleRate)
    const frequency = 440 * 2 ** (tune[index % tune.length] / 12)
    const length = step * (index % 3 === 1 ? 0.95 : 0.76)
    for (let i = 0; i < sampleRate * length; i++) {
      const t = i / sampleRate
      const progress = t / length
      const phase = 2 * Math.PI * frequency * t * (1 + 0.09 * Math.sin(progress * Math.PI))
      const level = Math.sin(Math.PI * progress) ** 1.4
      pcm[start + i] = (Math.sin(phase) + 0.18 * Math.sin(phase * 2)) * level * 0.16
    }
  })
  return { pcm, sampleRate }
}

export function envelope({ pcm, sampleRate }: Clip): number[] {
  const hop = Math.round(sampleRate * 0.02)
  const frames: number[] = []
  for (let start = 0; start < pcm.length; start += hop) {
    const end = Math.min(start + hop, pcm.length)
    let sum = 0
    for (let i = start; i < end; i++) sum += pcm[i] ** 2
    frames.push(Math.sqrt(sum / (end - start)))
  }
  return frames
}
