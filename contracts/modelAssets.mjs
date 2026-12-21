import { EMOTION_TAGS } from './emotions-core.mjs'

export const MAX_MODEL_JSON_BYTES = 2 * 1024 * 1024

// Imported models share the operator origin. Serve only passive model data, never app MIME types.
const modelTypes = new Map([
  ['json', 'application/json'], ['jso', 'application/json'], // Windows short names
  ['moc3', 'application/octet-stream'], ['png', 'image/png'],
  ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp'],
])

/** @param {string} path */
export function modelAssetMime(path) {
  const suffix = path.lastIndexOf('.')
  return suffix < 0 ? undefined : modelTypes.get(path.slice(suffix + 1).toLowerCase())
}

// Validate wire paths before URL parsing can normalize away dot segments.
/** @param {string} path */
function decodePath(path, literalFile = false) {
  if (path.trim() !== path || /[?#]|%2f/iu.test(path)) return null
  let decoded
  try {
    decoded = decodeURIComponent(path)
  } catch {
    if (!literalFile) return null
    decoded = path
  }
  if (/[\\:\u0000-\u001f]/u.test(decoded) || decoded.split('/').includes('..')) return null
  return decoded
}

/** @param {string} url */
export function decodeModelPath(url) {
  if (url.length > 512 || !url.startsWith('/models/') || !url.endsWith('.model3.json')) return null
  return decodePath(url)
}

/** @param {unknown} value */
export function relativeAsset(value) {
  if (typeof value === 'string' && value && !value.startsWith('/')) {
    const decoded = decodePath(value)
    if (decoded && !decoded.endsWith('/') && !decoded.endsWith('/.') && decoded !== '.') return decoded
  }
  throw new Error('模型包含非法或越界的资产路径')
}

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const record = v =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

export const BIRD_MODEL = 'builtin:cuetori'
export const MAX_PNG_BYTES = 16 * 1024 * 1024
export const MAX_PNG_PIXELS = 32 * 1024 * 1024
const PNG_SUFFIX = '.pngtuber.json'

/** Dispatch only. Accept external paths through decodeStageModelPath first.
 * @param {string} url */
export function isPngModel(url) {
  return url === BIRD_MODEL || url.endsWith(PNG_SUFFIX)
}

// Decode once. Keep browser URL resolution and Windows filenames unambiguous.
/** @param {unknown} value */
function pngPath(value) {
  if (typeof value !== 'string' || value.length > 512) return null
  const path = decodePath(value)
  if (!path || /[%?#<>"|*\u007f\ud800-\udfff]/u.test(path)) return null
  for (const part of path.split('/')) {
    if (!part || part.trim() !== part || part.endsWith('.') ||
        /^(?:aux|con|prn|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part)) return null
  }
  return path
}

/** @param {string} url */
export function decodeStageModelPath(url) {
  if (!isPngModel(url)) return decodeModelPath(url)
  if (url === BIRD_MODEL) return url
  if (url.length > 512 || !url.startsWith('/models/')) return null
  const path = pngPath(url.slice('/models/'.length))
  return path && path.includes('/') && !path.endsWith('/' + PNG_SUFFIX) ? '/models/' + path : null
}

/** @typedef {{idle:string, talk?:string, blink?:string, talkBlink?:string}} PngPose */
/** @typedef {Partial<Record<(typeof EMOTION_TAGS)[number], PngPose>> & { neutral: PngPose & {talk:string} }} PngPoses */

/** @param {unknown} data */
export function parsePngModel(data) {
  const fields = ['version', 'back', 'front', ...EMOTION_TAGS]
  if (!record(data) || data.version !== 1 || Object.keys(data).some(key => !fields.includes(key)))
    throw new Error('PNGTuber 清单字段无效，version 必须为 1')
  /** @type {Set<string>} */
  const required = new Set()
  /** @param {unknown} value */
  function asset(value) {
    const path = pngPath(value)
    if (!path || !/[^/]\.png$/iu.test(path)) throw new Error('PNGTuber 图片必须是当前目录下的 PNG 相对路径')
    required.add(path)
    return path
  }
  /** @type {Partial<Record<(typeof EMOTION_TAGS)[number], PngPose>>} */
  const poses = {}
  for (const tag of EMOTION_TAGS) {
    const raw = data[tag]
    if (raw === undefined && tag !== 'neutral') continue
    if (!record(raw) || Object.keys(raw).some(key => !['idle', 'talk', 'blink', 'talkBlink'].includes(key)))
      throw new Error('PNGTuber 表情字段无效或缺少 ' + tag)
    /** @type {PngPose} */
    const pose = { idle: asset(raw.idle) }
    for (const key of /** @type {const} */ (['talk', 'blink', 'talkBlink'])) {
      if (raw[key] !== undefined) pose[key] = asset(raw[key])
    }
    poses[tag] = pose
  }
  if (!poses.neutral?.talk) throw new Error('PNGTuber 缺少 neutral.talk')
  const back = data.back === undefined ? undefined : asset(data.back)
  const front = data.front === undefined ? undefined : asset(data.front)
  return { poses: /** @type {PngPoses} */ (poses), back, front, required: [...required] }
}

/** Size gate before decoding. The renderer must still check that the PNG decodes.
 * @param {Uint8Array} header
 * @param {number} byteLength */
export function readPngSize(header, byteLength) {
  if (byteLength > MAX_PNG_BYTES) throw new Error('单张 PNG 超过 16 MiB')
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength)
  if (header.byteLength < 33 || byteLength < 57 ||
      view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
      view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452)
    throw new Error('PNG 文件头无效')
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  if (!width || !height || width > 4096 || height > 4096) throw new Error('PNG 宽高必须在 1 到 4096 像素之间')
  return { width, height }
}

/**
 * @param {unknown} data
 * @param {(path: string) => boolean} [hasLiteralFile] Import only. Escape literal percent
 * signs in the deployment copy. Already deployed references are always URL paths.
 */
export function parseModelReferences(data, hasLiteralFile) {
  if (!record(data) || data.Version !== 3 || !record(data.FileReferences)) throw new Error('model3.json 结构无效')
  const refs = data.FileReferences
  if (!Array.isArray(refs.Textures) || !refs.Textures.length) throw new Error('model3.json 纹理列表无效')
  /** @param {any} owner @param {string | number} key */
  const asset = (owner, key) => {
    const raw = owner[key]
    if (hasLiteralFile && typeof raw === 'string' && raw.includes('%')) {
      const escaped = raw.replaceAll('%', '%25')
      if (decodePath(raw, true) !== null && hasLiteralFile(relativeAsset(escaped))) {
        owner[key] = escaped
        return raw
      }
    }
    return relativeAsset(raw)
  }
  const moc = asset(refs, 'Moc')
  const required = [moc, ...refs.Textures.map((_, i) => asset(refs.Textures, i))]
  for (const key of ['Physics', 'Pose', 'UserData', 'DisplayInfo']) {
    if (refs[key] !== undefined) required.push(asset(refs, key))
  }
  if (refs.Expressions !== undefined) {
    if (!Array.isArray(refs.Expressions)) throw new Error('model3.json Expressions 字段无效')
    for (const expression of refs.Expressions) {
      if (!record(expression)) throw new Error('model3.json 表情条目无效')
      required.push(asset(expression, 'File'))
    }
  }
  // The renderer disables motion playback. Validate references without requiring unused files.
  if (refs.Motions !== undefined) {
    if (!record(refs.Motions)) throw new Error('model3.json Motions 字段无效')
    for (const group of Object.values(refs.Motions)) {
      if (!Array.isArray(group)) throw new Error('model3.json 动作组无效')
      for (const motion of group) {
        if (!record(motion)) throw new Error('model3.json 动作条目无效')
        asset(motion, 'File')
        if (motion.Sound !== undefined) asset(motion, 'Sound')
      }
    }
  }
  const emotionMap = refs.EmotionMap === undefined ? null : asset(refs, 'EmotionMap')
  return { moc, required, emotionMap }
}
