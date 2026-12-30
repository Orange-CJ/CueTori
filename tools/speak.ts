/** 正常离线单句合成命令，不是延迟/音质验收程序。 */
import { randomUUID } from 'node:crypto'
import { lstatSync, statSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { dirname } from 'node:path'
import { loadConfig } from '../server/config'
import { parseSpeakArgs } from '../server/config-source.mjs'
import { CosyEngine } from '../server/CosyEngine'
import { DeviceSink } from '../server/DeviceSink'
import { Metrics } from '../server/Metrics'
import { TTSPipeline } from '../server/TTSPipeline'

const { text, configPath, outPath } = parseSpeakArgs(process.argv.slice(2))
let workerFailure: 'model' | 'voice' | 'worker' | 'timeout' | undefined
const config = await loadConfig(configPath),
  metrics = new Metrics(),
  abort = new AbortController(),
  tts = new CosyEngine(config, metrics, event => {
    // One-shot playback cannot recover a missed startup. Keep live restarts in CosyEngine.
    if (event.type !== 'worker_exit' || workerFailure) return
    if (event.readyTimedOut) workerFailure = 'timeout'
    else workerFailure = event.code === 10 ? 'model' : event.code === 11 ? 'voice' : 'worker'
  })
const device = new DeviceSink(config, metrics, () => {})
async function speak() {
  // Fail fast on invalid paths. Only the exclusive open on the first PCM chunk reserves the file.
  if (outPath !== null) {
    if (!statSync(dirname(outPath)).isDirectory())
      throw Object.assign(new Error('ENOTDIR: invalid output directory'), { code: 'ENOTDIR' })
    if (lstatSync(outPath, { throwIfNoEntry: false }))
      throw Object.assign(new Error('EEXIST: output already exists'), { code: 'EEXIST' })
  }
  await tts.start()
  if (outPath === null) device.start()
  // A live restart must not turn a failed one-shot attempt into a successful retry.
  const generation = device.generation
  const deviceLost = () => outPath === null && (!device.pid || device.generation !== generation)
  const deadline = Date.now() + 120000
  for (;;) {
    const failure = workerFailure ?? (deviceLost() ? 'device' : undefined)
    if (failure || Date.now() > deadline) {
      console.log(JSON.stringify({ case: 'tts-speak', status: 'INCOMPLETE', failure: failure ?? 'timeout' }))
      process.exitCode = 2
      return
    }
    if (tts.ready && (outPath !== null || device.ready)) break
    await new Promise<void>(r => setTimeout(r, 50))
  }
  const sentence = { id: randomUUID(), index: 0, text, emotion: 'neutral' as const }
  let samples = 0
  let deviceOk = true
  const input = async function* () {
    yield sentence
  }
  const pipeline = new TTSPipeline(
    tts,
    abort.signal,
    () => {},
    outPath === null ? config : { ...config, ttsPlaybackMode: 'sentence' }
  )
  let out: FileHandle | undefined
  try {
    for await (const chunk of pipeline.run(input())) {
      samples += chunk.samples.length
      if (outPath === null) {
        if (deviceLost() || !(await device.submit(chunk, chunk.sentence, pipeline.playbackSignal))) {
          deviceOk = false
          break
        }
      } else if (chunk.samples.length) {
        const bytes = Buffer.allocUnsafe(chunk.samples.length * 4)
        chunk.samples.forEach((value, i) => bytes.writeFloatLE(value, i * 4))
        out ??= await open(outPath, 'wx')
        await out.writeFile(bytes)
      }
    }
  } finally {
    await out?.close()
  }
  if (outPath === null && deviceOk) deviceOk = !deviceLost() && await device.end(sentence.id)
  const complete = samples > 0 && !pipeline.hasSentenceFailure && deviceOk
  console.log(
    JSON.stringify({
      case: 'tts-speak',
      status: complete ? 'COMPLETED' : 'INCOMPLETE',
      observed: { samples, sampleRate: 48000, channels: 1, format: 'f32le', model: 'CosyVoice3 GGUF' },
      limit: '不代表音质或性能验收通过',
      evidence: out ? outPath : null,
    })
  )
  if (!complete) process.exitCode = 2
}

try {
  await speak()
} finally {
  abort.abort()
  await Promise.all([tts.close(), device.close()])
}
