import { randomUUID } from 'node:crypto'
import { constants, renameSync } from 'node:fs'
import { copyFile, mkdir, open, rmdir } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { removeDraft, runVoiceProcess, voiceCommand } from './voiceProcess.mjs'
import { voicePreviewText } from '../contracts/rehearsal.mjs'
import { BIRD_MODEL } from '../contracts/modelAssets.mjs'
import { defaultConfigPath, modelImportLock, portableDataDir } from '../server/config-source.mjs'
import { locateCuda, checkFile, checkVcRuntime, probe, voiceSetupBase } from './setupCheck.mjs'
import { createVoiceMaker } from './voiceExtract.mjs'

const python = '.venv/Scripts/python.exe'
const worker = 'build/cosy-native/bin/cosy-worker.exe'
const enumerate = [
  'import json, sounddevice as sd',
  'api = next(a for a in sd.query_hostapis() if a["name"] == "Windows WASAPI")',
  'print(json.dumps([dict(index=d["index"],name=d["name"],default=d["index"]==api["default_output_device"])',
  ' for d in sd.query_devices() if d["index"] in api["devices"] and d["max_output_channels"]>0]))',
].join('\n')

function childOptions(signal, timeout) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(SystemRoot|SystemDrive|WINDIR|TEMP|TMP|USERPROFILE|APPDATA|LOCALAPPDATA|ProgramFiles(?:\(x86\))?|ComSpec|ProgramData|PATH|PATHEXT|LIVE2D_CUDA_BIN|CUDA_PATH(?:_V12_8)?|CUDA_VISIBLE_DEVICES)$/i.test(name)))
  return { signal, timeout, env: { ...env, ELECTRON_RUN_AS_NODE: '1', PYTHONDONTWRITEBYTECODE: '1' } }
}

async function devices(signal) {
  const stdout = await runVoiceProcess(resolve(python), ['-I', '-B', '-X', 'utf8', '-c', enumerate], childOptions(signal, 12000))
  const list = JSON.parse(stdout)
  if (!Array.isArray(list) || !list.every(d => Number.isSafeInteger(d.index) && d.index >= 0 &&
      typeof d.name === 'string' && typeof d.default === 'boolean')) throw Error('Invalid audio device list')
  return list
}

function advice(issues) {
  const detail = issues.join('\n')
  if (/SHA-256/.test(detail)) return '权重校验失败。请从向导中的下载页获取指定版本的 F16 文件。'
  if (/cosyPrompt|参考音频/.test(detail)) return '音色文件不兼容。请重新选择提取好的 CosyVoice3 音色。'
  if (/python=|音频探测/.test(detail)) return '无法打开音频设备。请检查 Python 组件，或刷新后更换输出设备。'
  if (/NVIDIA|CUDA0/.test(detail)) return '无法使用 NVIDIA 显卡，请确认驱动已安装且显卡可用。'
  if (/DLL|\.dll|ttsExecutable/.test(detail)) return '语音组件或 CUDA 运行库不完整，请检查解压位置及 CUDA 目录。'
  return '语音检查失败。请重新检查组件与文件，确认目录可读写。'
}

// Only portable windows can create a session. Never execute paths from a user's config.
export function createVoiceSetup(openDialog, signal, { makerOnly = false, fetchModel, progress } = {}) {
  if (!portableDataDir) throw Error('Portable setup only')
  // Native file dialogs have no AbortSignal. Only detach the picker, never a running job or file cleanup.
  async function choose(kind, active) {
    active.throwIfAborted()
    const { promise, reject } = Promise.withResolvers()
    const abort = () => reject(active.reason)
    active.addEventListener('abort', abort, { once: true })
    try {
      return await Promise.race([openDialog(kind), promise])
    } finally {
      active.removeEventListener('abort', abort)
    }
  }
  const base = makerOnly ? undefined : voiceSetupBase()
  const unchanged = () => base && voiceSetupBase()?.source === base.source
  const protectedConfig = { error: '配置已存在、已更改或目录不可用。向导不会覆盖已有配置。' }
  const make = createVoiceMaker(choose, fetchModel, progress)
  const files = {
    model: '../../data/assets/tts/cosy/CosyVoice3-2512_F16.gguf',
    voice: '../../data/assets/tts/cosy/reference.gguf',
  }
  let created
  let cudaBin
  let outputs = []
  let ready = false
  let verified
  let played
  let job
  let pending
  let saved = false

  async function scan(active) {
    ready = false
    const checks = {}
    checks.python = await checkFile('python', python, 'python', '请将完整 ZIP 重新解压到空目录。分包用户请补齐 Python 组件。')
    checks.worker = await checkFile('worker', worker, 'ttsExecutable', '请将完整 ZIP 重新解压到空目录。分包用户请补齐 Cosy 组件。')
    checks.vc = await checkVcRuntime(worker, 'worker')
    const cuda = await locateCuda(cudaBin)
    checks.cuda = cuda.check
    // Only retain a successful manual selection. Child processes rediscover environment and system paths.
    if (checks.cuda.state !== 'found' || cuda.directory !== cudaBin || cuda.override) cudaBin = undefined
    for (const id of ['model', 'voice']) {
      const row = await checkFile(id, files[id], id, '请选择文件。')
      checks[id] = { ...row, name: row.state === 'found' ? basename(files[id]) : '' }
    }
    outputs = []
    if (checks.python.state === 'found') {
      try {
        outputs = await devices(active)
      } catch (error) {
        console.warn('setup.audio', error.code ?? error.name)
        checks.python = { state: 'attention', detail: '无法列出声卡，请核对 Python 包及 Windows 音频服务。' }
      }
    }
    if (resolve(files.model) === resolve(files.voice))
      checks.voice = { state: 'attention', detail: '音色和主模型不能是同一个文件。请选择提取好的 GGUF 音色。' }
    ready = Object.values(checks).every(item => item.state === 'found')
    return { checks, outputs, created: checks.voice.state === 'found' ? selectedVoice() : undefined }
  }

  function selectedVoice() {
    if (created && (makerOnly || relative(join(portableDataDir, 'voices', created), files.voice) === '')) return created
  }

  async function withDraft(config, action) {
    const file = join(portableDataDir, 'voice-setup-' + randomUUID() + '.json')
    const handle = await open(file, 'wx')
    try {
      try {
        await handle.writeFile(JSON.stringify(config, null, 2) + '\n')
      } finally {
        await handle.close()
      }
      return await action(file)
    } finally {
      await removeDraft(file)
    }
  }

  async function run(action, value, active) {
    if (saved || (!makerOnly && !unchanged()) || await probe(portableDataDir, true) !== 'found')
      return protectedConfig
    if (['maker', 'recheckMaker', 'wav', 'downloadTools', 'importTools', 'extract'].includes(action)) {
      verified = played = undefined
      if (makerOnly && action === 'maker') created = undefined
      const result = await make(action, value, childOptions(active, 120000))
      if (result.created) {
        created = result.created
        if (!makerOnly) {
          files.voice = join('../../data/voices', created)
          return scan(active)
        }
      }
      return result
    }
    if (makerOnly) throw Error('Voice creation only')
    if (action === 'save') {
      if (!played || played.device !== value.device || played.cosyPromptMode !== value.mode) {
        played = undefined
        return { error: '请先完成当前设备和说话方式的试听。' }
      }
      // Doctor and preview use the built-in bird so installing Live2D is never a voice prerequisite.
      const config = { ...played, modelUrl: base.modelUrl ?? played.modelUrl }
      return withDraft(config, async file => {
        const lock = join(portableDataDir, modelImportLock)
        try {
          await mkdir(lock, { mode: 0o700 })
        } catch (error) {
          if (error.code === 'EEXIST') return { error: '模型导入或保存正在进行，请稍后重试。如模型已更新，请重启向导。' }
          throw error
        }
        try {
          active.throwIfAborted()
          if (!unchanged()) return protectedConfig
          if (base.source === null) await copyFile(file, defaultConfigPath, constants.COPYFILE_EXCL)
          else renameSync(file, defaultConfigPath)
          saved = true
          return { saved }
        } finally {
          await removeDraft(lock, rmdir)
        }
      })
    }
    // A previous scan can outlive a runtime update or removal. Revoke any stale preview approval.
    if ((action === 'verify' || action === 'preview') && (await checkVcRuntime(worker, 'worker')).state !== 'found') {
      verified = played = undefined
      return scan(active)
    }
    if (action === 'preview') {
      if (!verified) return { error: '请先检查文件和声卡。' }
      const config = verified
      verified = undefined
      const report = await withDraft(config, file => voiceCommand(
        ['tools/speak.ts', '--config', file, '--text', voicePreviewText], childOptions(active, 150000)))
      active.throwIfAborted()
      if (report.case === 'tts-speak' && report.status === 'INCOMPLETE') {
        switch (report.failure) {
          case 'model': return { error: '无法加载语音权重。请重新选择指定的 F16 文件，确认文件可读且显存充足。' }
          case 'voice': return { error: '无法加载参考音色。请重新选择 CosyVoice3 音色，或用 WAV 重新制作。' }
          case 'device': return { error: '播放设备启动失败。请刷新设备，重新选择输出后再试听。' }
          case 'worker': return { error: '语音引擎启动失败。请检查 Cosy 组件、x64 VC++ 运行库、CUDA 和显卡驱动。' }
          case 'timeout': return { error: '语音启动超时。请检查显卡和音频设备后重试。' }
        }
      }
      if (report.case !== 'tts-speak' || report.status !== 'COMPLETED') return { error: '播放不完整，请检查音色和声卡后重试。' }
      played = config
      return { played: true }
    }

    verified = played = undefined
    if (action === 'verify') {
      const { device, mode } = value
      if (!ready) return { error: '请先补齐组件和语音文件，再重新检查。' }
      if (device !== null && !outputs.some(d => d.index === device)) return { error: '请刷新并选择有效的输出设备。' }
      // Use the kernel's pinned F16 digest. Never bless a picked file by hashing it into the config.
      const config = { ttsModel: files.model, cosyPrompt: files.voice, cosyPromptMode: mode, cudaBin, device, modelUrl: BIRD_MODEL }
      const report = await withDraft(config, file => voiceCommand(
        ['tools/run-acceptance.ts', 'doctor', '--config', file], childOptions(active, 60000)))
      active.throwIfAborted()
      if (report.case !== 'doctor' || report.status !== 'PASS') return { error: advice(report.observed.issues) }
      const output = report.observed.device
      if (device !== null && !outputs.some(d => d.index === output.index && d.name === output.name && d.index === device))
        return { error: '声卡列表发生变化，请刷新后重新选择。' }
      verified = config
      return { verified: output.name }
    }
    if (action === 'model' || action === 'voice' || action === 'cuda') {
      const selection = await choose(action, active)
      if (selection) {
        if (action === 'cuda') {
          const nested = join(selection, 'bin')
          cudaBin = await probe(nested, true) === 'found' ? nested : selection
        } else {
          const local = relative(portableDataDir, selection)
          files[action] = isAbsolute(local) || local === '..' || local.startsWith('..' + sep) ? selection : join('../../data', local)
        }
      }
    } else if (action !== 'scan') throw Error('Unknown setup action')
    return scan(active)
  }

  return {
    get busy() { return !!job },
    get created() { return selectedVoice() },
    async drain() {
      // request() owns error reporting. Closing only waits for its finally blocks.
      if (pending) await Promise.allSettled([pending])
    },
    async request(action, value) {
      if (action === 'cancel') {
        verified = played = undefined
        job?.abort()
        return {}
      }
      if (job || signal.aborted) return { error: '正在处理上一步，请稍候。' }
      job = new AbortController()
      try {
        pending = run(action, value, AbortSignal.any([signal, job.signal]))
        return await pending
      } catch (error) {
        if (error.name === 'AbortError') return { error: '操作已停止。' }
        console.warn('setup.' + action, error.code ?? error.name)
        if (error.code === 'LOCAL_PATH') return { error: '请选择可读的本地文件或文件夹，网络路径、目录联接和符号链接无法使用。' }
        if (error.code === 'EEXIST') return { error: '目标文件已经存在，未覆盖。' }
        if (error.code === 'MODEL_PATH') return { error: '请检查 data/frontend-onnx，移走与模型同名的目录或链接，并确认有读写权限。' }
        if (action === 'downloadTools') return { error: '下载或校验失败，请重试，或从模型页下载后选择本地目录。' }
        if (action === 'importTools') return { error: '请确认目录包含指定的两份 INT8 文件，且文件完整。' }
        if (action === 'extract' && error.name === 'TimeoutError')
          return { error: '制作音色超时，请把录音裁剪到 5–12 秒后重试。' }
        if (action === 'extract') return { error: ({
          2: '无法解码录音，请另存为 PCM WAV。',
          3: '请选用 3–30 秒的录音。',
          4: '录音几乎静音，请换一段清晰的人声。',
          5: '无法加载提取模型，请检查内存和 Cosy 组件。',
          7: '无法保存音色，请检查磁盘空间和写入权限。',
        })[error.code] ?? '制作失败，请检查录音、Cosy 组件、x64 VC++ 运行库和磁盘空间。' }
        if (action === 'preview' && error.name === 'TimeoutError') return { error: '试听超时。请检查显卡和音频设备后重试。' }
        if (action === 'preview') return { error: '试听失败，请检查显存、音色和输出设备后重试。' }
        return { error: '操作未完成，请检查组件和目录写入权限。' }
      } finally {
        job = pending = undefined
      }
    },
  }
}
