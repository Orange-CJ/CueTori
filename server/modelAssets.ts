import { lstat, open, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, posix, relative, resolve, sep } from 'node:path'
import { parseEmotionConfig } from '../contracts/index'
import {
  BIRD_MODEL, decodeStageModelPath, isPngModel, MAX_MODEL_JSON_BYTES, MAX_PNG_PIXELS,
  modelAssetMime, parseModelReferences, parsePngModel, readPngSize,
} from '../contracts/modelAssets.mjs'
import { portableDataDir } from './config-source.mjs'

export type ModelAssetValidation = { ok: true } | { ok: false; reason: string }

export const portableWeb = portableDataDir && resolve(portableDataDir, 'web/public')

export function modelAssetRoots(dev: boolean): readonly string[] {
  if (portableWeb) return [portableWeb]
  return dev ? ['web/public', 'web/dist'] : ['web/dist']
}

/** The first tree containing models/<id> owns the entire model, including optional files. */
export async function resolveModelFile(
  pathname: string, roots: readonly string[], canonicalPath: (path: string) => Promise<string> = realpath,
  inspect: (path: string) => Promise<{ isSymbolicLink(): boolean }> = lstat,
) {
  if (!pathname.startsWith('/models/') || /[\\:]/u.test(pathname)) return null
  const id = pathname.split('/')[2]
  if (!id) return null
  for (const [index, directory] of roots.entries()) {
    const base = resolve(directory)
    const models = resolve(base, 'models')
    if (index < roots.length - 1) {
      try {
        await inspect(resolve(models, id))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
    }
    const [root, modelsRoot] = await Promise.all([canonicalPath(base), canonicalPath(models)])
    if (!modelsRoot.startsWith(root + sep)) return null
    if (portableDataDir && base === portableWeb) {
      const expected = resolve(await canonicalPath(portableDataDir), 'web/public')
      if (relative(expected, root) !== '' || (await inspect(dirname(base))).isSymbolicLink()) return null
    }
    if (roots.length > 1 || base === portableWeb) {
      // realpath preserves the on-disk casing. Check links independently of Windows path equality.
      const [baseInfo, modelsInfo] = await Promise.all([inspect(base), inspect(models)])
      if (baseInfo.isSymbolicLink() || modelsInfo.isSymbolicLink() || relative(resolve(root, 'models'), modelsRoot) !== '') return null
    }
    const actual = await canonicalPath(resolve(models, '.' + pathname.slice('/models'.length)))
    if (!actual.startsWith(modelsRoot + sep)) return null
    return { root, actual }
  }
  return null
}

function modelPathError(error: unknown): ModelAssetValidation {
  const code = (error as NodeJS.ErrnoException).code
  if (code && ['ENOTDIR', 'EISDIR', 'EINVAL', 'ENAMETOOLONG', 'ELOOP'].includes(code))
    return { ok: false, reason: '模型路径无效' }
  if (code) {
    console.error('model.assets', String(error))
    return { ok: false, reason: '模型文件无法读取（' + code + '）' }
  }
  throw error
}

async function pngSize(path: string, size: number) {
  const file = await open(path, 'r')
  try {
    const header = Buffer.alloc(33)
    const { bytesRead } = await file.read(header)
    return readPngSize(header.subarray(0, bytesRead), size)
  } finally {
    await file.close()
  }
}

/** Check the selected stage and its required files against the same tree used by HTTP. */
export async function validateModelAssets(
  modelUrl: string,
  roots: readonly string[] = modelAssetRoots(false)
): Promise<ModelAssetValidation> {
  if (typeof modelUrl !== 'string' || modelUrl.length === 0 || modelUrl.length > 512) {
    return { ok: false, reason: '模型路径无效' }
  }
  const pathname = decodeStageModelPath(modelUrl)
  if (pathname === BIRD_MODEL) return { ok: true }
  if (pathname === null) {
    return { ok: false, reason: '模型必须位于 /models/ 下并以 .model3.json 或 .pngtuber.json 结尾' }
  }

  try {
    const file = await resolveModelFile(posix.normalize(pathname), roots)
    if (!file) return { ok: false, reason: '模型路径越界' }
    const modelActual = file.actual
    if (!modelAssetMime(modelActual)) return { ok: false, reason: '不支持的模型清单文件类型' }
    const png = isPngModel(pathname)
    if (png && relative(resolve(file.root, '.' + pathname), modelActual) !== '')
      return { ok: false, reason: 'PNGTuber 清单路径不能是链接' }
    const modelInfo = await stat(modelActual)
    if (!modelInfo.isFile()) {
      return { ok: false, reason: '模型路径不是有效文件' }
    }
    if (modelInfo.size > MAX_MODEL_JSON_BYTES) {
      return { ok: false, reason: png ? 'PNGTuber 清单文件过大' : 'model3.json 文件过大' }
    }

    let references
    try {
      const text = png
        ? new TextDecoder('utf-8', { fatal: true }).decode(await readFile(modelActual))
        : await readFile(modelActual, 'utf8')
      const data = JSON.parse(text)
      references = png ? parsePngModel(data) : parseModelReferences(data)
    } catch (error) {
      return { ok: false, reason: String(error) }
    }

    const modelDir = dirname(modelActual)
    let canvas: ReturnType<typeof readPngSize> | undefined
    for (const asset of references.required) {
      const resolved = resolve(modelDir, asset)
      try {
        const actualAsset = await realpath(resolved)
        if (!actualAsset.startsWith(modelDir + sep)) {
          return { ok: false, reason: '模型资产符号链接越界' }
        }
        if (!modelAssetMime(actualAsset)) return { ok: false, reason: '不支持的模型资产类型：' + asset }
        const info = await stat(actualAsset)
        if (!info.isFile()) {
          return { ok: false, reason: `缺少模型资产：${String(asset)}` }
        }
        if (png) {
          const size = await pngSize(actualAsset, info.size)
          canvas ??= size
          if (canvas.width !== size.width || canvas.height !== size.height)
            return { ok: false, reason: 'PNGTuber 图片尺寸不一致：' + asset }
          if (size.width * size.height * references.required.length > MAX_PNG_PIXELS)
            return { ok: false, reason: 'PNGTuber 图片总像素超过限制' }
        }
      } catch (error) {
        if (png && error instanceof Error && !('code' in error))
          return { ok: false, reason: asset + ' ' + error.message }
        return { ok: false, reason: `缺少模型资产：${String(asset)}` }
      }
    }

    if (!('emotionMap' in references)) return { ok: true }

    if (references.emotionMap !== null) {
      const resolvedEmotion = resolve(modelDir, references.emotionMap)
      try {
        const actualEmotion = await realpath(resolvedEmotion)
        if (!actualEmotion.startsWith(modelDir + sep)) {
          return { ok: false, reason: '模型 EmotionMap 符号链接越界' }
        }
        const emotionInfo = await stat(actualEmotion)
        if (!modelAssetMime(actualEmotion) || !emotionInfo.isFile() || emotionInfo.size > 65536) {
          return { ok: false, reason: '模型 EmotionMap 文件无效或过大' }
        }
        parseEmotionConfig(JSON.parse(await readFile(actualEmotion, 'utf8')))
      } catch (error) {
        return {
          ok: false,
          reason: `模型 EmotionMap 无效：${error instanceof Error ? error.message : String(error)}`,
        }
      }
    } else {
      const defaultEmotionPath = resolve(modelDir, 'emotions.json')
      try {
        const actualEmotion = await realpath(defaultEmotionPath)
        if (!actualEmotion.startsWith(modelDir + sep)) {
          return { ok: false, reason: '模型 emotions.json 符号链接越界' }
        }
        const emotionInfo = await stat(actualEmotion)
        if (!modelAssetMime(actualEmotion) || !emotionInfo.isFile() || emotionInfo.size > 65536) {
          return { ok: false, reason: '模型 emotions.json 文件无效或过大' }
        }
        parseEmotionConfig(JSON.parse(await readFile(actualEmotion, 'utf8')))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          return {
            ok: false,
            reason: `模型 emotions.json 无效：${error instanceof Error ? error.message : String(error)}`,
          }
        }
      }
    }

    return { ok: true }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { ok: false, reason: '模型文件不存在或尚未构建到静态目录' }
    return modelPathError(error)
  }
}
