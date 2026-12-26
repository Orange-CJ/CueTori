import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { StageSync } from '../contracts/index'
import { BIRD_MODEL } from '../contracts/modelAssets.mjs'
import { decodeStageState } from './transport/control'

/** Preflight and startup must select the same character without rewriting the saved stage. */
export async function readNativeStage(
  dir: string, defaultModel: string, start?: 'config' | 'bird',
): Promise<StageSync> {
  let saved: StageSync = {}
  try {
    const disk = JSON.parse(await readFile(join(dir, 'stage-state.json'), 'utf8'))
    saved = decodeStageState(disk, defaultModel)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (!start) return saved
  const target = start === 'bird' ? BIRD_MODEL : defaultModel
  if ((saved.modelUrl || defaultModel) === target) return saved
  // The old viewport and calibration belong to a different character.
  return start === 'bird' ? { modelUrl: BIRD_MODEL } : {}
}
