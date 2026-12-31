import { lstatSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, parse, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

// Both the packaged desktop and its Node-mode child run from resources/app.
// Resolve from the executable, independently of the shortcut's working directory.
const bin = dirname(process.execPath)
export const portableDataDir = process.versions.electron &&
  relative(join(bin, 'resources', 'app'), fileURLToPath(new URL('..', import.meta.url))) === ''
  ? join(bin, 'data') : undefined
export const defaultConfigPath = join(portableDataDir ?? '', 'config.local.json')
export const modelImportLock = '.prepare-assets-lock'

// Only the standalone reader needs these, even when launching a live kernel.
/** @param {string} key */
export const isReaderCredential = key => /^(TWITCH_ACCESS_TOKEN|CUETORI_EVENT_TOKEN)$/i.test(key)

/** @param {NodeJS.ProcessEnv} env */
export function stripReaderCredentials(env) {
  for (const key of Object.keys(env)) if (isReaderCredential(key)) delete env[key]
  return env
}

// Only the live kernel needs the HTTP ingress credentials and room bindings.
export function withoutEventSources(base = process.env) {
  const env = stripReaderCredentials({ ...base })
  for (const key of Object.keys(env))
    if (/^VTUBER_EVENT_(TOKENS|TOKENS_V2|SOURCES_V2)$/i.test(key)) delete env[key]
  return env
}

/** @param {string | undefined} configured */
export function cudaDirectories(configured) {
  const override = process.env.LIVE2D_CUDA_BIN?.trim()
  // Explicit paths and the bundled runtime retain priority over system installs.
  const dirs = [override, configured?.trim(), 'dependencies/cuda-12.8/bin']
  if (process.platform === 'win32') {
    /** @param {string | undefined} root */
    function addLocal(root, suffix = 'bin') {
      const path = root?.trim()
      if (path && /^[a-z]:[\\/]/iu.test(path)) dirs.push(join(path, suffix))
    }
    addLocal(process.env.CUDA_PATH_V12_8)
    addLocal(process.env.ProgramFiles, 'NVIDIA GPU Computing Toolkit/CUDA/v12.8/bin')
    addLocal(process.env.CUDA_PATH)
  }
  return dirs.filter(dir => dir !== undefined).filter(Boolean)
}

/** Reject network paths and alternate streams before inspecting any path component.
 * @param {unknown} path
 */
export function localPathParts(path) {
  if (typeof path !== 'string' || !path.trim() || /^[\\/]{2}|[\x00-\x1f]/u.test(path)) return
  const target = resolve(path)
  const { root } = parse(target)
  if (/^[\\/]{2}/u.test(root) || target.includes(':', root.length)) return
  return pathPrefixes(target, root.length)
}

// resolve() normalized the separators. Only slice a prefix when the caller reaches it.
/** @param {string} target @param {number} start */
function* pathPrefixes(target, start) {
  let end = target.indexOf(sep, start)
  while (end !== -1) {
    yield target.slice(0, end)
    end = target.indexOf(sep, end + 1)
  }
  yield target
}

/** Offline checks and portable launches never follow junctions, including in a parent directory.
 * Source builds may use a developer-managed CUDA junction.
 * @param {string | undefined} configured
 * @param {boolean} localOnly
 */
export function findCudaDirectory(configured, localOnly) {
  for (const directory of cudaDirectories(configured)) {
    const override = directory === process.env.LIVE2D_CUDA_BIN?.trim()
    try {
      if (localOnly) {
        const parts = localPathParts(directory)
        if (!parts) return { override, blocked: true }
        for (const part of parts) {
          if (!lstatSync(part).isDirectory()) return { override, blocked: true }
        }
      } else if (!statSync(directory).isDirectory()) continue
      return { directory, override }
    } catch (error) {
      if (localOnly && /** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') return { override, blocked: true }
    }
  }
  return {}
}

const defaultPort = 8787
export const defaultBlivechatPort = 12450

/**
 * Consume each argument once. Flags are present in the map with no value.
 * @param {readonly string[]} args
 * @param {string[]} names
 * @param {string[]} [flags]
 * @param {boolean} [rejectShortOptions]
 */
export function parseOptions(args, names, flags = [], rejectShortOptions = false) {
  /** @type {Map<string, string | undefined>} */
  const options = new Map()
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    const separator = arg.indexOf('=')
    const name = separator < 0 ? arg : arg.slice(0, separator)
    if (options.has(name)) throw new Error(`${name} cannot be repeated`)
    if (flags.includes(name)) {
      if (separator >= 0) throw new Error(`${name} does not take a value`)
      options.set(name, undefined)
      continue
    }
    if (!names.includes(name)) throw new Error(`Unknown option ${name}`)
    const value = separator < 0 ? args[++i] : arg.slice(separator + 1)
    if (!value?.trim() || (value.startsWith('--') && !(name === '--text' && separator >= 0)) ||
        (rejectShortOptions && separator < 0 && value.startsWith('-') && value !== '-'))
      throw new Error(`argument ${name} requires a value`)
    options.set(name, value)
  }
  return options
}

/**
 * @param {readonly string[]} args
 * @param {'kernel' | 'desktop' | 'record' | 'replay'} [mode]
 */
export function parseLaunchArgs(args, mode = 'kernel') {
  const names = ['--config', '--manifest', '--runtime-dir', '--port', '--plugins-config']
  if (mode === 'kernel' || mode === 'desktop') names.push('--renderer', '--native-start')
  const flags = ['--demo', '--demo-audit', '--with-builtin-plugins']
  if (mode !== 'replay') names.push('--danmaku-source', '--blivechat-config')
  if (mode === 'kernel' || mode === 'replay') names.push('--input', '--speed')
  if (mode === 'kernel') names.push('--record')
  if (mode === 'record') names.push('--out')
  if (mode === 'desktop') {
    names.push('--token-file')
    flags.push('--no-kernel', '--rehearsal')
  } else flags.push('--dev', '--managed')

  // The wrappers require --out=-h for a literal -h, then forward it as two kernel arguments.
  const options = parseOptions(args, names, flags, mode === 'record' || mode === 'replay')
  if (options.has('--with-builtin-plugins') && (!options.has('--plugins-config') ||
      options.has('--no-kernel') || options.has('--input') || mode === 'replay'))
    throw new Error('--with-builtin-plugins requires --plugins-config and a new non-replay kernel')
  const renderer = options.get('--renderer')
  if (renderer !== undefined && renderer !== 'live2d' && renderer !== 'vts')
    throw new Error('--renderer must be live2d or vts')
  const nativeStart = options.get('--native-start')
  if (nativeStart !== undefined && (!isNativeStart(renderer, nativeStart) || options.has('--no-kernel')))
    throw new Error('--native-start requires config or bird and a new --renderer live2d kernel')
  const port = options.get('--port')
  if (port !== undefined && !/^\d+$/u.test(port)) throw new Error('--port must contain only decimal digits')
  const explicitPort = port === undefined ? undefined : parsePort(Number(port))
  const danmakuSource = options.get('--danmaku-source')
  if (danmakuSource !== undefined && danmakuSource !== 'web' && danmakuSource !== 'blivechat')
    throw new Error('--danmaku-source must be web or blivechat')
  if (options.has('--input') && (danmakuSource !== undefined || options.has('--blivechat-config') || options.has('--record')))
    throw new Error('--input uses only replay and cannot be combined with live input options or --record')
  if (danmakuSource === 'blivechat' && !options.has('--blivechat-config') && !options.has('--no-kernel'))
    throw new Error('blivechat requires --blivechat-config')
  if (danmakuSource !== 'blivechat' && options.has('--blivechat-config'))
    throw new Error('--blivechat-config requires --danmaku-source blivechat')
  if (options.has('--speed') && !options.has('--input')) throw new Error('--speed requires --input')
  const speed = Number(options.get('--speed') ?? 1)
  if (!Number.isFinite(speed) || speed <= 0 || speed > 100) throw new Error('--speed out of range')
  if (options.has('--demo-audit') && !options.has('--demo')) throw new Error('--demo-audit requires --demo')
  if (options.has('--manifest') && options.has('--dev')) throw new Error('--manifest requires the built web/dist')
  return /** @type {const} */ ({ options, explicitPort, danmakuSource, speed, nativeStart })
}

/** @param {unknown} renderer @param {unknown} value @returns {value is 'config' | 'bird'} */
export function isNativeStart(renderer, value) {
  return renderer === 'live2d' && (value === 'config' || value === 'bird')
}

/** @param {readonly string[]} args */
export function parseSpeakArgs(args) {
  const options = parseOptions(args, ['--config', '--text', '--out'])
  const text = options.get('--text')
  if (!text || Array.from(text).length > 1000) throw new Error('--text must contain 1..1000 characters')
  return { text, configPath: options.get('--config'), outPath: options.get('--out') ?? null }
}

/** @param {unknown} value */
export function parsePort(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error('config.port invalid')
  }
  return value
}

/** The example config contains the default port even for Web-only users.
 * @param {{port:number, danmakuSource?:unknown, blivechatConfig?:unknown, blivechatExecutable?:unknown}} config
 * @param {string} [requested]
 */
export function usesBlivechat(config, requested) {
  return (requested ?? config.danmakuSource) === 'blivechat' ||
    [config.blivechatConfig, config.blivechatExecutable].some(value => typeof value === 'string' && value.trim())
}

/** @param {unknown} value @param {number} kernelPort */
export function resolveBlivechatPort(value, kernelPort, enabled = true) {
  const port = value === undefined ? defaultBlivechatPort : value
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('config.blivechatPort invalid')
  if (enabled && port === kernelPort) throw new Error('config.blivechatPort cannot match config.port')
  return port
}

// Even an invalid opt-in must fail closed before validation of unrelated fields.
/** @param {{strictHandoff?: unknown, localEvidence?: unknown} | null | undefined} raw */
export function requiresBliveChatHandoff(raw) {
  return [raw?.strictHandoff, raw?.localEvidence].some(flag => flag !== undefined && flag !== false)
}

/** @param {string} runtime @param {unknown} bridge */
export function checkBliveChatHandoff(runtime, bridge) {
  const files = [resolve(runtime, 'blivechat-handoff.local.jsonl')]
  if (typeof bridge === 'string' && bridge.trim()) files.push(resolve(bridge.trim()) + '.handoff.local.jsonl')
  // Any entry (including a truncated file or dangling link) blocks reuse.
  if (files.some(file => lstatSync(file, { throwIfNoEntry: false })))
    throw new Error('BliveChat handoff pending. Reconcile the previous session offline before restarting.')
  return files
}

/** @param {string} path */
export async function readBliveChatBridgeFile(path) {
  const body = await readFile(path, 'utf8')
  try { return parseConfigJson(body) } catch { throw new Error('Invalid JSON in BliveChat bridge config') }
}

/** @param {string} text */
export function parseConfigJson(text) {
  return JSON.parse(text.replace(/^\uFEFF/u, ''))
}

/**
 * @param {string} [path] Only an omitted path allows a missing default file.
 * @returns {Promise<Record<string, unknown> & { port: number }>}
 */
export async function readConfigSource(path) {
  let text
  try {
    text = await readFile(path ?? defaultConfigPath, 'utf8')
  } catch (error) {
    if (path === undefined && /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return { port: defaultPort }
    throw error
  }
  const data = parseConfigJson(text)
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('config must be a JSON object')
  }
  return { ...data, port: parsePort('port' in data ? data.port : defaultPort) }
}
