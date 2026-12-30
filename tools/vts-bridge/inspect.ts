// Read-only model inspection tool for users and coding agents adapting a VTS model.
// Connects only to 127.0.0.1, never writes files or prints authentication tokens.
import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { isRecord } from '../../server/types'
import { checkResponseModel, Vts } from './api'
import { BRIDGE_INPUT_PARAMETERS } from './driver'
import { readProfile } from './profile.mjs'

export interface VtsInspectionReport {
  port: number
  model: {
    loaded: boolean
    modelID: string
    modelName: string
  }
  // Available to plugins in VTS. This cannot prove a binding to a Live2D parameter.
  inputScope: 'vts-tracking-parameters'
  supportedInputs: Array<{
    name: string
    min: number
    max: number
    defaultValue: number
  }>
  missingInputs: string[]
  expressions: Array<{
    file: string
    active: boolean
    usedInHotkeys: boolean | null
    autoDeactivateAfterSeconds: boolean
  }>
  suggestedProfile: {
    model: string
    port: number
    bufferMs: number
    expressions: Record<string, string>
  }
}

export async function inspectVts(port: number, tokenFile: string, signal: AbortSignal = AbortSignal.timeout(10_000)): Promise<VtsInspectionReport> {
  const vts = await Vts.connect(port, signal)
  const cancel = () => vts.close()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    await vts.authenticate(tokenFile, false)
    const model = await vts.request('CurrentModel')
    const { modelID, modelName } = model
    if (model.modelLoaded !== true || typeof modelID !== 'string' || !modelID.trim())
      throw Error('请先在目标 VTS 实例中加载模型，再重新探测。')

    const inputs = await vts.request('InputParameterList')
    checkResponseModel(inputs, modelID)
    if (!Array.isArray(inputs.defaultParameters) || !Array.isArray(inputs.customParameters))
      throw Error('Invalid VTS input list')
    const byName = new Map<string, VtsInspectionReport['supportedInputs'][number]>()
    for (const item of [...inputs.defaultParameters, ...inputs.customParameters]) {
      if (!isRecord(item) || typeof item.name !== 'string') throw Error('Invalid VTS input')
      const { name, min, max, defaultValue } = item
      if (typeof min !== 'number' || typeof max !== 'number' || typeof defaultValue !== 'number' ||
          ![min, max, defaultValue].every(Number.isFinite) || min > max)
        throw Error('Invalid VTS input range')
      byName.set(name, { name, min, max, defaultValue })
    }

    const supportedInputs: VtsInspectionReport['supportedInputs'] = []
    const missingInputs: string[] = []
    for (const name of BRIDGE_INPUT_PARAMETERS) {
      const found = byName.get(name)
      if (found) supportedInputs.push(found)
      else missingInputs.push(name)
    }

    if (!byName.has('MouthOpen')) throw Error('VTS 未提供桥接必需的 MouthOpen 输入。')
    // Request hotkey details once. Do not print hotkey IDs or the expression's parameter values.
    const state = await vts.request('ExpressionState', { details: true })
    checkResponseModel(state, modelID)
    if (!Array.isArray(state.expressions)) throw Error('Invalid VTS expression list')
    const expressions: VtsInspectionReport['expressions'] = []
    for (const item of state.expressions) {
      if (!isRecord(item) || typeof item.file !== 'string' || typeof item.active !== 'boolean')
        throw Error('Invalid VTS expression')
      expressions.push({
        file: item.file,
        active: item.active,
        usedInHotkeys: Array.isArray(item.usedInHotkeys) ? item.usedInHotkeys.length > 0 : null,
        autoDeactivateAfterSeconds: item.autoDeactivateAfterSeconds === true,
      })
    }

    return {
      port,
      model: { loaded: true, modelID, modelName: typeof modelName === 'string' ? modelName : '' },
      inputScope: 'vts-tracking-parameters',
      supportedInputs,
      missingInputs,
      expressions,
      suggestedProfile: {
        model: modelID,
        port,
        bufferMs: 15,
        expressions: {},
      },
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    vts.close()
  }
}

async function runCli() {
  const { values: opts } = parseArgs({
    options: {
      'runtime-dir': { type: 'string' },
      'vts-port': { type: 'string' },
      'token-file': { type: 'string' },
    },
  })
  const runtimeDir = opts['runtime-dir'] ?? (opts['token-file'] ? undefined : 'runtime')
  if (runtimeDir !== undefined && opts['token-file'] !== undefined) {
    throw Error('Use either --runtime-dir or --token-file')
  }
  let profilePort: number | undefined
  if (runtimeDir !== undefined && opts['vts-port'] === undefined) {
    try {
      profilePort = (await readProfile(runtimeDir)).port
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const rawPort = opts['vts-port'] ?? String(profilePort ?? 8001)
  if (!/^\d+$/.test(rawPort) || +rawPort < 1 || +rawPort > 65535) {
    throw Error('Invalid --vts-port')
  }
  const tokenFile = opts['token-file'] ?? join(runtimeDir!, 'vts-token')
  const report = await inspectVts(+rawPort, tokenFile)
  console.log(JSON.stringify(report, null, 2))
}

const entry = process.argv[1]
if (entry && existsSync(entry) && realpathSync.native(entry) === realpathSync.native(fileURLToPath(import.meta.url))) {
  runCli().catch(error => {
    console.error('vts.inspect', String(error))
    process.exitCode = 1
  })
}
