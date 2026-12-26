// @ts-check
import { lstatSync, readFileSync } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { EMOTION_TAGS, isPlainObject } from '../../contracts/emotions-core.mjs'

/** @type {Readonly<VtsMapping>} */
export const DEFAULT_MAPPING = Object.freeze({
  mouthOpenScale: 1,
  jawOpenScale: 0.45,
  mouthSmileScale: 0.5,
  gazeXScale: -0.6,
  gazeYScale: -0.7,
  eyeOpenScale: 0.8 / 1.5,
  browCenter: 0.45,
  browScale: 0.15,
  cheekPuff: 0.85,
  fadeInSec: 0.12,
  voicedCornerLift: false,
})

/** @typedef {{
 *   mouthOpenScale: number
 *   jawOpenScale: number
 *   mouthSmileScale: number
 *   gazeXScale: number
 *   gazeYScale: number
 *   eyeOpenScale: number
 *   browCenter: number
 *   browScale: number
 *   cheekPuff: number
 *   fadeInSec: number
 *   voicedCornerLift: boolean
 * }} VtsMapping */

/** @type {Readonly<Record<keyof Omit<VtsMapping, 'voicedCornerLift'>, readonly [number, number]>>} */
const MAPPING_BOUNDS = Object.freeze({
  mouthOpenScale: [0.1, 3],
  jawOpenScale: [0, 2],
  mouthSmileScale: [0, 1],
  gazeXScale: [-2, 2],
  gazeYScale: [-2, 2],
  eyeOpenScale: [0.1, 2],
  browCenter: [0, 1],
  browScale: [-1, 1],
  cheekPuff: [0, 1],
  fadeInSec: [0, 2],
})

/** @param {unknown} value @returns {VtsMapping} */
export function parseMapping(value) {
  /** @type {VtsMapping} */
  const mapping = { ...DEFAULT_MAPPING }
  if (value === undefined) return mapping
  if (!isPlainObject(value)) throw Error('vts.json mapping must be an object')
  for (const [key, raw] of Object.entries(value)) {
    // Earlier preview profiles had a separate fade-out, which VTS cannot apply.
    if (key === 'fadeOutSec') {
      if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 2)
        throw Error('Invalid mapping option: fadeOutSec')
      console.warn('vts.mapping: fadeOutSec 已忽略，VTS 淡入和淡出共用 fadeInSec。')
      continue
    }
    if (key === 'voicedCornerLift') {
      if (typeof raw !== 'boolean') throw Error('Invalid mapping option: voicedCornerLift')
      mapping.voicedCornerLift = raw
      continue
    }
    if (!Object.hasOwn(MAPPING_BOUNDS, key)) throw Error('Unknown mapping option: ' + key)
    const typedKey = /** @type {keyof typeof MAPPING_BOUNDS} */ (key)
    const [min, max] = MAPPING_BOUNDS[typedKey]
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < min || raw > max) {
      throw Error(`Invalid mapping option: ${key} must be ${min}..${max}`)
    }
    mapping[typedKey] = raw
  }
  return mapping
}

/** @param {unknown} value */
export function expressionMap(value) {
  /** @type {Map<(typeof EMOTION_TAGS)[number], string>} */
  const map = new Map()
  if (!isPlainObject(value)) throw Error('Expected emotion to expression file mapping')
  for (const [key, file] of Object.entries(value)) {
    const tag = EMOTION_TAGS.find(t => t === key)
    if (!tag || tag === 'neutral' || typeof file !== 'string' || !/^[^\\/\0]{1,128}\.exp3\.json$/u.test(file))
      throw Error('Invalid expression binding: ' + key)
    map.set(tag, file)
  }
  return map
}

/** @param {string} dir */
export async function readProfile(dir) {
  const text = await readFile(join(dir, 'vts.json'), 'utf8')
  return { ...parseProfile(text), tokenFile: join(dir, 'vts-token') }
}

/** Parse a saved profile with exactly the same rules as the running bridge.
 * @param {string} text
 */
export function parseProfile(text) {
  /** @type {unknown} */
  let data
  try { data = JSON.parse(text.replace(/^\uFEFF/u, '')) }
  catch { throw Error('Invalid JSON in vts.json') }
  if (!isPlainObject(data) || typeof data.model !== 'string' || !data.model.trim() ||
      Object.keys(data).some(k => !['model', 'port', 'bufferMs', 'expressions', 'mapping'].includes(k)))
    throw Error('vts.json requires model (name or ID) and allows port, bufferMs, expressions, mapping')
  const { port = 8001, bufferMs = 15, expressions = {}, mapping } = data
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 ||
      typeof bufferMs !== 'number' || !Number.isInteger(bufferMs) || bufferMs < 0 || bufferMs > 200)
    throw Error('vts.json requires port 1..65535 and bufferMs 0..200')
  return /** @type {const} */ ({
    port,
    bufferMs,
    model: data.model.trim(),
    bindings: expressionMap(expressions),
    mapping: parseMapping(mapping),
  })
}

export const library = 'vts-profiles.json'
export const maxLibraryBytes = 2 * 1024 * 1024

/** @param {string} dir @param {string} name @param {number} limit */
export function localFile(dir, name, limit) {
  const path = join(dir, name)
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) return null
  if (!file.isFile() || file.size > limit) throw Error('Invalid local VTS file')
  return readFileSync(path, 'utf8')
}

/** @param {string | null} text */
export function libraryRows(text) {
  if (text === null) return []
  /** @type {unknown} */
  const data = JSON.parse(text)
  if (!isPlainObject(data) || data.version !== 1 || !Array.isArray(data.items) || data.items.length > 128) throw Error('Invalid library')
  return data.items
}

// A confirmed ID must not be reinterpreted as another model's display name.
// Only the legacy name fallback needs to consult the local index.
/**
 * @param {string | undefined} dir @param {number} port @param {string | undefined} target
 * @param {{modelID?: unknown, modelName?: unknown}} model
 */
export function matchesVtsModel(dir, port, target, model) {
  if (!target) return false
  if (target === model.modelID) return true
  if (target !== model.modelName) return false
  if (dir === undefined) return true
  return !libraryRows(localFile(dir, library, maxLibraryBytes)).some(row =>
    row?.id === target && parseProfile(row.profile).port === port)
}

/** @param {unknown} token */
export function validateVtsToken(token) {
  if (typeof token !== 'string' || !/^[\x21-\x7e]{1,64}$/.test(token))
    throw Object.assign(Error('Invalid VTS token'), { code: 'VTS_TOKEN_INVALID' })
  return token
}

/** @param {string} file */
export async function readVtsToken(file) {
  const token = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (!token)
    throw Object.assign(Error('Missing vts-token. Pair VTS using the same runtime directory.'), { code: 'VTS_TOKEN_MISSING' })
  if (!token.isFile() || token.size > 1024)
    throw Object.assign(Error('Invalid VTS token file'), { code: 'VTS_TOKEN_INVALID' })
  return validateVtsToken((await readFile(file, 'utf8')).trim())
}

/** Validate local files without connecting to VTS. Never return credentials.
 * @param {string} dir @param {number} stagePort
 */
export async function checkVtsProfile(dir, stagePort) {
  const profile = await readProfile(dir)
  if (stagePort === profile.port)
    throw Object.assign(Error('VTS and stage ports must differ'), { code: 'VTS_PORT_CONFLICT' })
  await readVtsToken(profile.tokenFile)
  return profile
}
