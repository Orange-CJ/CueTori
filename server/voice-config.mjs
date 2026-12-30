// @ts-check
import { EMOTION_TAGS, isPlainObject } from '../contracts/emotions-core.mjs'

export const defaultVoiceId = 'bench'
export const defaultCosyBufferSeconds = 3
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

/** @param {unknown} value @param {number} min @param {number} max @returns {value is number} */
function inRange(value, min, max) {
  return typeof value === 'number' && value >= min && value <= max
}

/** @param {Record<string, unknown>} config */
function validateAudioSettings(config) {
  // JSON projection converts overflow to null. Check the raw values before applying defaults.
  const buffer = config.cosyBufferSeconds ?? defaultCosyBufferSeconds
  const first = config.cosyFirstBufferSeconds
  if (!inRange(buffer, 1, 5)) throw new Error('config.cosyBufferSeconds invalid')
  if (first != null) {
    if (!inRange(first, 0.16, 5)) throw new Error('config.cosyFirstBufferSeconds invalid')
    if (first > buffer) throw new Error('config.cosyFirstBufferSeconds cannot exceed config.cosyBufferSeconds')
  }
  const { cosyBackend, cosyPrompt, cosyDiffusionSteps, cosyThreads, cosyChunkTokens } = config
  if (cosyBackend != null && (typeof cosyBackend !== 'string' || !/^[A-Za-z0-9_.:-]{2,32}$/u.test(cosyBackend)))
    throw new Error('config.cosyBackend invalid')
  if (cosyDiffusionSteps != null && (!Number.isInteger(cosyDiffusionSteps) || !inRange(cosyDiffusionSteps, 1, 50)))
    throw new Error('config.cosyDiffusionSteps invalid')
  if (cosyThreads != null && (!Number.isInteger(cosyThreads) || !inRange(cosyThreads, 0, 64)))
    throw new Error('config.cosyThreads invalid')
  if (cosyChunkTokens != null && (!Number.isInteger(cosyChunkTokens) || !inRange(cosyChunkTokens, 5, 100)))
    throw new Error('config.cosyChunkTokens invalid')
  if (cosyPrompt != null && (typeof cosyPrompt !== 'string' || !cosyPrompt.trim()))
    throw new Error('config.cosyPrompt invalid')
  for (const key of ['ttsExecutable', 'ttsModel', 'ttsSha256', 'python'])
    if (key in config && typeof config[key] !== 'string') throw new Error(`config.${key} must be string`)
  if (typeof config.ttsSha256 === 'string' && !/^[0-9a-fA-F]{64}$/u.test(config.ttsSha256.trim()))
    throw new Error('config.ttsSha256 must be a 64-digit SHA-256 hex digest')
  if (config.cudaBin !== undefined && typeof config.cudaBin !== 'string') throw new Error('config.cudaBin must be string')

  const { ttsPlaybackMode, ttsLoudnessNormalize, ttsTargetRmsDbfs, ttsEmotionGainDb, fillerFiles } = config
  if ('ttsPlaybackMode' in config && ttsPlaybackMode !== 'stream' && ttsPlaybackMode !== 'sentence' && ttsPlaybackMode !== 'adaptive')
    throw new Error('config.ttsPlaybackMode invalid')
  if ('ttsBufferMarginMs' in config && !inRange(config.ttsBufferMarginMs, 0, 5000))
    throw new Error('config.ttsBufferMarginMs invalid')
  if (ttsLoudnessNormalize != null && typeof ttsLoudnessNormalize !== 'boolean')
    throw new Error('config.ttsLoudnessNormalize must be boolean')
  if (ttsTargetRmsDbfs != null && !inRange(ttsTargetRmsDbfs, -40, -12))
    throw new Error('config.ttsTargetRmsDbfs invalid')
  if (ttsEmotionGainDb !== undefined && (!isPlainObject(ttsEmotionGainDb) ||
      Object.entries(ttsEmotionGainDb).some(([tag, gain]) => !emotionTags.has(tag) || !inRange(gain, -12, 12))))
    throw new Error('config.ttsEmotionGainDb invalid')
  if ('fillerFiles' in config && (!Array.isArray(fillerFiles) || fillerFiles.some(file => typeof file !== 'string')))
    throw new Error('config.fillerFiles invalid')
}

/** Validate before projecting raw hardware inputs or using the live configuration.
 * @param {Record<string, unknown>} config
 */
export function validateVoiceConfig(config) {
  const { ttsEngine, ttsDspEnabled, cosyPromptMode, cosyVoices } = config
  if (ttsEngine !== undefined && ttsEngine !== 'cosy')
    throw new Error('config.ttsEngine must be cosy (vox has been removed)')
  if (ttsDspEnabled === true)
    throw new Error('config.ttsDspEnabled is not supported with CosyVoice')
  if ('cosyPromptMode' in config && cosyPromptMode !== 'original' && cosyPromptMode !== 'mandarin')
    throw new Error('config.cosyPromptMode invalid')
  const voiceId = 'voiceId' in config ? config.voiceId : defaultVoiceId
  if (typeof voiceId !== 'string' || !voiceIdPattern.test(voiceId)) throw new Error('config.voiceId invalid')
  validateAudioSettings(config)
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
