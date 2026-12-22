// @ts-check
import { lstatSync, readFileSync } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { decodeModelPath } from '../contracts/modelAssets.mjs'
import { hasGgufHeader } from '../server/gguf.mjs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { defaultConfigPath, findCudaDirectory, localPathParts, parseConfigJson, portableDataDir, readConfigSource } from '../server/config-source.mjs'

// The profile and instance lock must be chosen before Electron is ready.
// Only the model importer's single-field config may be extended by first-run setup.
export function voiceSetupBase() {
  if (!portableDataDir) return
  const parts = localPathParts(defaultConfigPath)
  if (!parts) return
  try {
    for (const part of parts) {
      const info = lstatSync(part, { throwIfNoEntry: false })
      if (!info) return { source: null, modelUrl: undefined }
      if (part !== defaultConfigPath) {
        if (!info.isDirectory()) return
      } else if (!info.isFile() || info.nlink !== 1 || info.size > 4096) return
    }
    const source = readFileSync(defaultConfigPath, 'utf8')
    const config = parseConfigJson(source)
    if (typeof config?.modelUrl === 'string' && Object.keys(config).length === 1 && decodeModelPath(config.modelUrl))
      return { source, modelUrl: config.modelUrl }
  } catch {
    // Unreadable or malformed configuration belongs to the user.
  }
}

const ids = /** @type {const} */ (['config', 'python', 'worker', 'vc', 'cuda', 'model', 'voice', 'device'])
/** @typedef {typeof ids[number]} Id */
/** @typedef {'found' | 'missing' | 'attention'} State */
/** @typedef {{id: Id, state: State, detail: string, vcHelp?: boolean}} Item */

/** @param {Id} id @param {State} state @param {string} detail @returns {Item} */
function item(id, state, detail) {
  return { id, state, detail }
}

// Do not follow junctions to shares, search PATH or execute a configured program.
/** @param {unknown} path @param {boolean} [directory] @returns {Promise<State>} */
export async function probe(path, directory = false) {
  const parts = localPathParts(path)
  if (!parts) return 'attention'
  try {
    let info
    for (const current of parts) {
      info = await lstat(current)
      if (info.isSymbolicLink()) return 'attention'
    }
    if (directory ? info?.isDirectory() : info?.isFile()) return 'found'
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return 'missing'
  }
  return 'attention'
}

// Inspect headers only. Do not load a DLL, follow links or fall back to a developer's PATH.
/** @param {string} file */
async function x64Dll(file) {
  const input = await open(file, 'r')
  try {
    const header = Buffer.alloc(64)
    if ((await input.read(header, 0, 64, 0)).bytesRead !== 64 || header.readUInt16LE() !== 0x5a4d) return false
    const pe = header.readUInt32LE(60)
    return pe >= 64 && (await input.read(header, 0, 26, pe)).bytesRead === 26 &&
      header.readUInt32LE() === 0x4550 && header.readUInt16LE(4) === 0x8664 &&
      (header.readUInt16LE(22) & 0x2000) !== 0 && header.readUInt16LE(24) === 0x20b
  } finally {
    await input.close()
  }
}

// Imports of the pinned Windows x64 builds. Only GGML needs OpenMP, only ONNX needs MSVCP140_1.
/** @param {string} exe @param {'worker'|'extract'} target @returns {Promise<Item>} */
export async function checkVcRuntime(exe, target) {
  const root = process.env.SystemRoot || process.env.WINDIR
  const repair = '请安装或修复微软 Visual C++ v14（X64），再重新检查。'
  for (const name of ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll',
    target === 'worker' ? 'vcomp140.dll' : 'msvcp140_1.dll']) {
    // An incompatible DLL next to the executable can shadow a working system copy.
    let file = join(dirname(exe), name)
    let state = await probe(file)
    const local = state !== 'missing'
    if (!local) {
      if (!root || !isAbsolute(root) || !localPathParts(root)) return item('vc', 'attention', '无法定位 Windows 系统目录。')
      file = join(root, 'System32', name)
      state = await probe(file)
    }
    if (state === 'missing') return { ...item('vc', state, '缺少 ' + name + '。' + repair), vcHelp: true }
    const help = local ? '请将完整 ZIP 重新解压到空目录。' : repair
    if (state === 'found') {
      try {
        if (await x64Dll(file)) continue
        return { ...item('vc', 'attention', name + ' 不是有效的 x64 DLL。' + help), vcHelp: !local }
      } catch {
        // Access denied or the file changed after probing. Never expose local paths.
      }
    }
    return { ...item('vc', 'attention', '无法读取 ' + name + '。' + help), vcHelp: !local }
  }
  return item('vc', 'found', '已找到 x64 运行库文件，未验证版本或实际加载。')
}

/** @param {Id} id @param {string} dir @param {string[]} names @param {string} hint */
async function libraries(id, dir, names, hint) {
  for (const name of names) {
    const state = await probe(join(dir, name))
    if (state !== 'found') return item(id, state, (state === 'missing' ? '缺少 ' : '无法检查 ') + name + '。' + hint)
  }
  return item(id, 'found', id === 'cuda' ? '已找到 CUDA 12 运行库，未验证显卡。' : '已找到 Cosy 程序和配套 DLL。')
}

/** @param {string | undefined} cudaBin */
export async function locateCuda(cudaBin) {
  const { directory, override, blocked } = findCudaDirectory(cudaBin, true)
  const prefix = override ? '环境变量 LIVE2D_CUDA_BIN 优先于手选目录。' : ''
  if (blocked) return { check: item('cuda', 'attention',
    prefix + '请选择有读取权限的本地实际目录，避开网络路径、目录联接和符号链接。') }
  if (!directory) return { check: item('cuda', 'missing', '未找到 CUDA 12.8，请安装或选择包含运行库的 bin 目录。') }
  const check = await libraries('cuda', directory, ['cudart64_12.dll', 'cublas64_12.dll', 'cublasLt64_12.dll'], '请核对 CUDA 12.8 安装目录。')
  if (override) check.detail = prefix + (check.state === 'found' ? check.detail : '请更新或移除该变量并重启。' + check.detail)
  return { check, directory, override }
}

/** @param {unknown} cudaBin */
export async function checkCuda(cudaBin) {
  if (cudaBin !== undefined && typeof cudaBin !== 'string') return item('cuda', 'attention', '请核对 cudaBin 类型。')
  return (await locateCuda(cudaBin)).check
}

/** @param {'python'|'worker'|'model'|'voice'} id @param {unknown} path @param {string} field @param {string} hint */
export async function checkFile(id, path, field, hint) {
  if (typeof path !== 'string' || ((id === 'worker' || id === 'python') && !/[\\/]/u.test(path)))
    return item(id, 'attention', '请在 ' + field + ' 中指定本地文件路径。')
  const state = await probe(path)
  if (state === 'attention') return item(id, state, '无法检查，请核对 ' + field + ' 的本地路径和权限。')
  if (state === 'missing') return item(id, state, hint)
  if (id === 'worker') return libraries(id, dirname(path),
    ['cosyvoice.dll', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu.dll', 'ggml-cuda.dll'], '请检查 Cosy 组件。')
  if (id === 'model' || id === 'voice') {
    try {
      const input = await open(path, 'r')
      try {
        const header = Buffer.alloc(24)
        const { bytesRead } = await input.read(header)
        if (!hasGgufHeader(header.subarray(0, bytesRead), (await input.stat()).size, id === 'model'))
          return item(id, 'attention', id === 'voice' ? '请选择提取好的 CosyVoice3 GGUF 音色，不能直接使用 WAV。' : '请使用 CosyVoice3 GGUF v3 权重。')
      } finally {
        await input.close()
      }
    } catch {
      return item(id, 'attention', '无法读取文件头，请检查文件权限。')
    }
  }
  return item(id, state, '已找到 ' + field + ' 指向的文件。')
}

/** @param {State} state @param {string} detail */
function skipped(state, detail) {
  return ids.map(id => id === 'config' ? item(id, state, detail) : item(id, 'attention', '请先核对配置，再重新检查。'))
}

/**
 * Only the desktop CLI may supply a path. Never send config values or errors to the renderer.
 * @param {string} [configPath]
 * @returns {Promise<Item[]>}
 */
export async function checkSetup(configPath) {
  const path = configPath ?? defaultConfigPath
  if (!/\.json$/iu.test(path)) return skipped('attention', '向导仅检查本地 JSON 配置文件。')
  const state = await probe(path)
  if (state === 'attention') return skipped(state, '无法读取配置，请检查本地路径和权限。')
  if (state === 'missing' && configPath !== undefined) return skipped(state, '找不到指定配置，请核对 --config。')

  /** @type {Record<string, unknown>} */
  let config
  try {
    config = state === 'found' ? await readConfigSource(path) : {}
  } catch {
    return skipped('attention', '配置无法读取或解析，请核对 JSON 格式与端口。')
  }

  // A model import can create a partial config. Only fill omitted fields, never override explicit values.
  const defaults = ['python', 'ttsExecutable', 'ttsModel', 'cosyPrompt']
  if (defaults.some(key => !(key in config))) {
    const example = join(portableDataDir ?? '', 'config.example.json')
    try {
      if (await probe(example) !== 'found') return skipped('attention', '无法检查默认路径，请核对 config.example.json。')
      const fallback = await readConfigSource(example)
      for (const key of defaults) if (!(key in config)) config[key] = fallback[key]
    } catch {
      return skipped('attention', '示例配置无法读取或解析，请核对 config.example.json。')
    }
  }

  const { ttsSha256, device } = config
  return [
    item('config', state, state === 'found' ? '已读取本地配置。' : '按示例路径检查。请复制示例为 config.local.json。'),
    await checkFile('python', config.python, 'python', '请安装 Python 组件或核对 python。'),
    await checkFile('worker', config.ttsExecutable, 'ttsExecutable', '请安装 Cosy 组件或核对 ttsExecutable。'),
    typeof config.ttsExecutable === 'string' && localPathParts(config.ttsExecutable) &&
      basename(config.ttsExecutable).toLowerCase() === 'cosy-worker.exe'
      ? await checkVcRuntime(config.ttsExecutable, 'worker')
      : item('vc', 'attention', '仅检查 Windows 便携版 Cosy 的运行库，请核对 ttsExecutable。'),
    await checkCuda(config.cudaBin),
    ttsSha256 !== undefined && (typeof ttsSha256 !== 'string' || !/^[a-f0-9]{64}$/iu.test(ttsSha256.trim()))
      ? item('model', 'attention', '请在 ttsSha256 中填写 64 位十六进制摘要。')
      : await checkFile('model', config.ttsModel, 'ttsModel', '请准备语音权重并核对 ttsModel 与 ttsSha256。'),
    await checkFile('voice', config.cosyPrompt, 'cosyPrompt', '请准备获授权的参考音色并核对 cosyPrompt。'),
    device == null ? item('device', 'attention', '未指定 device，将使用系统默认输出。直播前请核对。')
      : typeof device === 'number' && Number.isSafeInteger(device) && device >= 0
        ? item('device', 'found', '已指定输出设备编号，未验证设备是否可用。')
        : item('device', 'attention', 'device 应为非负整数或 null。'),
  ]
}
