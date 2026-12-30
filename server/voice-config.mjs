// @ts-check
import { EMOTION_TAGS, isPlainObject } from '../contracts/emotions-core.mjs'

export const defaultVoiceId = 'bench'
const voiceIdPattern = /^[\p{L}\p{N}_-]{1,64}$/u
const emotionTags = new Set(/** @type {readonly string[]} */ (EMOTION_TAGS))

/** @param {unknown} value */
function isCosyReference(value) {
  if (!isPlainObject(value)) return false
  const { prompt, instruction, gainDb } = value
  return typeof prompt === 'string' && !!prompt.trim() &&
    typeof instruction === 'string' && !!instruction.trim() &&
    (gainDb === undefined || (typeof gainDb === 'number' && Number.isFinite(gainDb) && gainDb >= -18 && gainDb <= 18))
}

/** Validate before projecting raw hardware inputs or using the live configuration.
 * @param {{voiceId?: unknown, cosyVoices?: unknown}} config
 */
export function validateCosyVoices({ voiceId = defaultVoiceId, cosyVoices }) {
  if (typeof voiceId !== 'string' || !voiceIdPattern.test(voiceId)) throw new Error('config.voiceId invalid')
  if (cosyVoices === undefined) return
  if (!Array.isArray(cosyVoices)) throw new Error('config.cosyVoices must be an array')
  const ids = new Set([voiceId])
  for (const voice of cosyVoices) {
    if (!isPlainObject(voice) || typeof voice.id !== 'string' || !voiceIdPattern.test(voice.id) ||
        ids.has(voice.id) || !isCosyReference(voice))
      throw new Error('config.cosyVoices entry invalid or duplicate')
    const { emotions } = voice
    if (emotions !== undefined && (!isPlainObject(emotions) ||
        Object.entries(emotions).some(([tag, ref]) => !emotionTags.has(tag) || !isCosyReference(ref))))
      throw new Error(`config.cosyVoices.${voice.id}.emotions invalid`)
    ids.add(voice.id)
  }
}

// Only the synthesis reference belongs in a generated acceptance configuration.
/** @param {import('./config').Config['cosyVoices']} voices */
export function acceptanceVoices(voices) {
  /** @param {{prompt:string, instruction:string, gainDb?:number}} ref */
  const reference = ({ prompt, instruction, gainDb }) => ({ prompt, instruction, gainDb })
  return voices?.map(voice => ({
    id: voice.id, ...reference(voice),
    emotions: voice.emotions && Object.fromEntries(
      Object.entries(voice.emotions).map(([tag, ref]) => [tag, reference(ref)])),
  }))
}
