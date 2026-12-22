import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { copyFile, mkdir, open, rename, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { removeDraft, runVoiceProcess } from './voiceProcess.mjs'
import { voiceTranscript } from '../contracts/rehearsal.mjs'
import { portableDataDir } from '../server/config-source.mjs'
import { checkFile, checkVcRuntime, probe } from './setupCheck.mjs'

const source = 'https://huggingface.co/Lourdle/Fun-CosyVoice3-0.5B-2512-GGUF/resolve/ab01740bbbfcc059fd748163787554f7c8977e64/frontend-onnx/'
const models = [
  ['campplus.int8.onnx', 8654637, '96b05369863f6cad4a3905206bb376915c2d61af0db16508eeaf2910a0c8a80a'],
  ['speech_tokenizer_v3.int8.onnx', 244237335, 'd7caa04fbc2f54af196906469471b607ce2594b7e92ac07dddfb315103a74c72'],
]
const total = models.reduce((sum, [, bytes]) => sum + bytes, 0)
const bin = resolve('build/cosy-native/bin')
const exe = join(bin, 'cuetori-extract.exe')
const invalid = '请选择 3–30 秒、单声道或立体声的普通 PCM 或浮点 WAV，最大 48 MB。文件头或长度异常时，请重新导出标准 PCM WAV。'

async function localFile(file) {
  const state = await probe(file)
  if (state === 'attention') throw Object.assign(Error('Unsupported local path'), { code: 'LOCAL_PATH' })
  return state === 'found'
}

async function sha256(stream) {
  const hash = createHash('sha256')
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest('hex')
}

async function wavInfo(file, signal) {
  if (!await localFile(file) || !/\.wav$/iu.test(file)) return
  const input = await open(file, 'r')
  try {
    const { size } = await input.stat()
    if (size < 44 || size > 48_000_000) return
    const buf = Buffer.alloc(48)
    const read = async (pos, count) => (await input.read(buf, 0, count, pos)).bytesRead === count
    const tag = pos => buf.toString('latin1', pos, pos + 4)
    if (!await read(0, 12) || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return
    const riffEnd = buf.readUInt32LE(4) + 8
    if (riffEnd < 44 || riffEnd > size) return
    let frame, rate
    for (let pos = 12, i = 0; i < 128 && pos + 8 <= riffEnd && await read(pos, 8); i++) {
      const length = buf.readUInt32LE(4)
      if (pos + 8 + length > riffEnd) return
      if (tag(0) === 'fmt ') {
        if (frame || length < 16 || !await read(pos + 8, Math.min(length, 40))) return
        let format = buf.readUInt16LE()
        const channels = buf.readUInt16LE(2)
        rate = buf.readUInt32LE(4)
        frame = buf.readUInt16LE(12)
        const bits = buf.readUInt16LE(14)
        if (format === 65534) {
          if (length < 40 || buf.readUInt16LE(16) < 22 || 18 + buf.readUInt16LE(16) > length ||
              buf.toString('hex', 28, 40) !== '00001000800000aa00389b71') return
          format = buf.readUInt32LE(24)
        }
        if (![1, 2].includes(channels) || rate < 8000 || rate > 192000 || frame !== channels * bits / 8 ||
            !(format === 1 && [8, 16, 24, 32].includes(bits) || format === 3 && bits === 32)) return
      } else if (tag(0) === 'data') {
        if (!frame || length % frame) return
        const seconds = length / frame / rate
        if (seconds < 3 || seconds > 30) return
        // Tie the transcript and consent to the selected audio, not just its filename.
        const digest = await sha256(input.createReadStream({ start: 0, end: size - 1, autoClose: false, signal }))
        return { file, digest, info: { name: basename(file), seconds: seconds.toFixed(1) } }
      }
      pos += length + 8 + (length & 1)
    }
  } finally {
    await input.close()
  }
}

async function valid(path, [, bytes, digest], signal) {
  if (await probe(path) !== 'found' || (await stat(path)).size !== bytes) return false
  return await sha256(createReadStream(path, { signal })) === digest
}

async function prepare(dir, local, fetchModel, progress, signal) {
  if (await probe(dir, true) === 'missing') await mkdir(dir)
  const invalidPath = () => Object.assign(Error('Invalid model path'), { code: 'MODEL_PATH' })
  if (await probe(dir, true) !== 'found') throw invalidPath()
  // Check both destinations before transferring either file.
  for (const [name] of models) {
    if (await probe(join(dir, name)) === 'attention') throw invalidPath()
  }
  let done = 0, last = -1
  for (const model of models) {
    const [name, bytes, digest] = model
    const target = join(dir, name)
    if (await valid(target, model, signal)) {
      done += bytes
      continue
    }
    const tmp = target + '.' + randomUUID() + '.part'
    try {
      let stream
      if (local) {
        const file = join(local, name)
        if (!await localFile(file) || (await stat(file)).size !== bytes) throw Error('Wrong model')
        stream = createReadStream(file)
      } else {
        const response = await fetchModel(source + name, { signal, credentials: 'omit' })
        if (!response.ok || !response.body) throw Error('Download failed')
        stream = response.body
      }
      const hash = createHash('sha256')
      let received = 0
      await pipeline(stream, async function* (chunks) {
        for await (const chunk of chunks) {
          received += chunk.length
          if (received > bytes) throw Error('Oversized model')
          hash.update(chunk)
          const percent = Math.floor((done + received) * 100 / total)
          if (percent !== last) {
            last = percent
            progress(percent)
          }
          yield chunk
        }
      }, createWriteStream(tmp, { flags: 'wx' }), { signal })
      if (received !== bytes || hash.digest('hex') !== digest) throw Error('Wrong digest')
      signal.throwIfAborted()
      await rename(tmp, target)
      done += bytes
    } finally {
      await removeDraft(tmp)
    }
  }
}

export function createVoiceMaker(choose, fetchModel, progress) {
  const dir = join(portableDataDir, 'frontend-onnx')
  let wav
  async function ready(signal) {
    for (const model of models) if (!await valid(join(dir, model[0]), model, signal)) return false
    return true
  }
  return async (action, value, options) => {
    const { signal } = options
    if (action === 'maker') wav = undefined
    if (await probe(exe) !== 'found' || await probe(join(bin, 'onnxruntime.dll')) !== 'found')
      return { unavailable: true, prepared: false, error: '缺少音色提取工具或 ONNX 运行库。请重新解压完整 ZIP，或补齐新版 Cosy 组件。' }
    const vc = await checkVcRuntime(exe, 'extract')
    if (vc.state !== 'found')
      return { unavailable: true, prepared: false, error: vc.detail, vcHelp: vc.vcHelp }
    if (action === 'maker') return { prepared: await ready(signal) }
    if (action === 'downloadTools' || action === 'importTools') {
      const local = action === 'importTools' ? await choose('onnx', signal) : undefined
      if (action === 'importTools' && !local) return {}
      await prepare(dir, local, fetchModel, progress, AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]))
      return { prepared: true }
    }
    if (action === 'wav') {
      const file = await choose('wav', signal)
      if (!file) return {}
      wav = undefined
      wav = await wavInfo(file, signal)
      return wav ? { wav: wav.info } : { error: invalid }
    }
    let text
    if (action === 'extract') {
      text = voiceTranscript(value)
      if (!text) return { error: '请填写 1–300 字的录音原文，不含控制符或指令标签。' }
      if (!wav) return { error: invalid }
    }
    // Verify the large models first so the recording is checked just before extraction.
    const prepared = await ready(signal)
    if (wav) {
      const current = await wavInfo(wav.file, signal).catch(error => {
        if (error.code !== 'LOCAL_PATH' && !error.syscall) throw error
      })
      if (current?.digest !== wav.digest) {
        wav = undefined
        return { prepared, wav: null, error: '录音已更改或无法读取，请重新选择 WAV。' }
      }
    }
    if (action === 'recheckMaker') return { prepared }
    if (!prepared) return { prepared, error: '提取模型缺失或校验失败，请重新下载或导入。' }
    const voices = join(portableDataDir, 'voices')
    if (await probe(voices, true) === 'missing') await mkdir(voices)
    if (await probe(voices, true) !== 'found') throw Error('Invalid voice directory')
    const name = 'voice-' + randomUUID().replaceAll('-', '').slice(0, 12) + '.gguf'
    const tmp = join(voices, name + '.part')
    try {
      await runVoiceProcess(exe, [join(dir, models[1][0]), join(dir, models[0][0]), wav.file, tmp], options, { input: text })
      if ((await checkFile('voice', tmp, 'voice', '')).state !== 'found') throw Error('Invalid output')
      signal.throwIfAborted()
      await copyFile(tmp, join(voices, name), constants.COPYFILE_EXCL)
      wav = undefined
      return { created: name }
    } finally {
      await removeDraft(tmp)
    }
  }
}
