import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstat, readFile } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { localPathParts, parseConfigJson } from '../config-source.mjs'
import { validateConfig } from '../config'
import { CosyEngine } from '../CosyEngine'
import { DeviceSink } from '../DeviceSink'
import type { Metrics } from '../Metrics'
import type { CoordinatorDeps } from '../TurnRuntime'
import { isRecord, type Submit } from '../types'

const voiceFields = [
  'ttsEngine', 'ttsDspEnabled', 'ttsExecutable', 'ttsModel', 'ttsSha256', 'voiceId', 'cudaBin',
  'cosyPrompt', 'cosyPromptMode', 'cosyBackend', 'cosyDiffusionSteps', 'cosyThreads',
  'cosyChunkTokens', 'cosyBufferSeconds', 'cosyFirstBufferSeconds',
]

async function localFile(path: string, directory = false) {
  const parts = localPathParts(path)
  if (!parts) throw Error('Expected a local path')
  const target = resolve(path)
  for (const part of parts) {
    const value = await lstat(part)
    if (part !== target || directory ? !value.isDirectory() : !value.isFile()) throw Error('Invalid local file')
  }
  return target
}

async function audioConfig(path: string, digest: string, audible: boolean, signal: AbortSignal) {
  if (!isAbsolute(path) || typeof audible !== 'boolean') throw Error('Invalid audio selection')
  const bytes = await readFile(await localFile(path), { signal })
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw Error('Audio selection changed')
  const raw: unknown = parseConfigJson(bytes.toString('utf8'))
  if (!isRecord(raw)) throw Error('Invalid audio configuration')

  // Validate only the selected default voice and optional sink. In particular,
  // never resolve a word-list file, a provider or a filler clip from this JSON.
  const fields = audible ? [...voiceFields, 'device', 'python'] : voiceFields
  const local = Object.fromEntries(fields.filter(key => Object.hasOwn(raw, key)).map(key => [key, raw[key]]))
  return validateConfig({ ...local, port: 8787 })
}

async function bounded<T>(ms: number, run: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal) {
  const deadline = new AbortController()
  const signal = parent ? AbortSignal.any([parent, deadline.signal]) : deadline.signal
  signal.throwIfAborted()
  const timer = setTimeout(() => deadline.abort(), ms)
  const aborted = once(signal, 'abort').then(() => { throw signal.reason })
  try {
    return await Promise.race([aborted, run(signal)])
  } finally {
    clearTimeout(timer)
    deadline.abort()
  }
}

export async function openAudio(
  path: string, audible: boolean, metrics: Metrics, emit: Submit, signal: AbortSignal, digest: string,
): Promise<{
  tts: CoordinatorDeps['tts']
  device?: CoordinatorDeps['device']
  voice: string
  close(): Promise<void>
}> {
  let tts: CosyEngine | undefined
  let device: DeviceSink | undefined
  let closing: Promise<void> | undefined
  const close = () => closing ??= bounded(5_000, async () => {
    await Promise.all([device?.close(), tts?.close()])
  }).catch(() => { throw Error('audio_close') })

  let failure = 'audio_config'
  try {
    return await bounded(60_000, async opening => {
      const config = await audioConfig(path, digest, audible, opening)
      failure = 'audio_tts'
      config.ttsExecutable = await localFile(config.ttsExecutable)
      config.ttsModel = await localFile(config.ttsModel)
      config.cosyPrompt = await localFile(config.cosyPrompt)
      if (config.cudaBin) config.cudaBin = await localFile(config.cudaBin, true)
      opening.throwIfAborted()
      tts = new CosyEngine(config, metrics)
      await tts.start()
      while (!tts.ready) {
        if (!tts.pid || tts.restarts) throw Error('Cosy exited')
        await delay(40, undefined, { signal: opening })
      }
      if (audible) {
        failure = 'audio_device'
        config.python = await localFile(config.python)
        opening.throwIfAborted()
        device = new DeviceSink(config, metrics, emit)
        device.start()
        while (!device.ready) {
          if (!device.pid || device.generation !== 1) throw Error('Device exited')
          await delay(40, undefined, { signal: opening })
        }
      }
      failure = 'audio_tts'
      if (!tts.ready || tts.restarts) throw Error('Cosy lost')
      opening.throwIfAborted()
      // From here the caller owns shutdown. It must wait for the current
      // playback cutoff before closing the worker that sends its receipt.
      return { tts, device, voice: config.voiceId, close }
    }, signal)
  } catch {
    await close()
    signal.throwIfAborted()
    throw Error(failure)
  }
}
