// Read-only desktop preflight. Do not acquire the running VTS kernel's runtime lock.
import { isPngModel } from '../contracts/modelAssets.mjs'
import { loadConfig } from './config'
import { parseLaunchArgs } from './config-source.mjs'
import { live2dStatus } from './live2dComponents'
import { validateModelAssets } from './modelAssets'
import { readNativeStage } from './nativeStage'

async function check() {
  const { options, explicitPort, nativeStart, danmakuSource } = parseLaunchArgs(process.argv.slice(2))
  const dir = options.get('--runtime-dir')
  if (!dir) throw Error('Missing runtime directory')
  const config = await loadConfig(options.get('--config'), explicitPort, danmakuSource)
  let target: string
  try {
    const stage = await readNativeStage(dir, config.modelUrl, nativeStart)
    target = stage.modelUrl || config.modelUrl
  } catch {
    return 'stage'
  }
  // Never silently fall back to another character when the saved one is missing.
  if (!target) return 'empty'
  if (!isPngModel(target)) {
    const { core, adapter } = await live2dStatus()
    if (!core || !adapter) return 'components'
  }
  return (await validateModelAssets(target)).ok ? 'ready' : 'assets'
}

const status = await check()
console.log(status)
if (status !== 'ready') process.exitCode = 1
