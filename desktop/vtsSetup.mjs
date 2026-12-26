import { closeSync, fstatSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readProfile, readVtsToken } from '../tools/vts-bridge/profile.mjs'
import { runVoiceProcess as runTool } from './voiceProcess.mjs'

const changed = 'VTS 配置或授权已变化，请重新选择渲染端。向导不会覆盖已有文件。'
const storage = '无法使用当前运行目录。请检查读写权限及已有的 VTS 配置和授权文件。'
const cancelled = '已取消 VTS 配置，当前舞台保持不变。'

// Only read the two fixed, small files. Never pass their contents or paths through the preload.
function localFile(dir, name, limit) {
  const path = join(dir, name)
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) return null
  if (!file.isFile() || file.size > limit) throw Error('Invalid VTS setup file')
  return readFileSync(path, 'utf8')
}

function snapshot(dir) {
  return { profile: localFile(dir, 'vts.json', 65536), token: localFile(dir, 'vts-token', 1024) }
}

function setupMode({ profile, token }) {
  if (profile !== null) return token === null ? 'pair' : 'configured'
  return token === null ? 'new' : 'inspect'
}

export async function vtsSetupState(dir) {
  try {
    const mode = setupMode(snapshot(dir))
    if (mode === 'configured') return { ok: true, mode }
    return { ok: true, mode, port: mode === 'pair' ? (await readProfile(dir)).port : 8001 }
  } catch {
    return { ok: false, message: storage }
  }
}

async function temporary(dir, work) {
  const scratch = await mkdtemp(join(dir, '.vts-setup-'))
  try {
    return await work(scratch)
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}

// Called only after the last await and a final check of the control frame. Create missing
// files exclusively and roll back only our own files if the second creation fails.
function save(dir, before, profile, token) {
  const created = []
  try {
    const now = snapshot(dir)
    if (now.profile !== before.profile || now.token !== before.token) return changed
    for (const [name, content] of [['vts-token', token], ['vts.json', profile]]) {
      if (name === 'vts-token' ? before.token !== null : before.profile !== null) continue
      const path = join(dir, name)
      const fd = openSync(path, 'wx', 0o600)
      try {
        created.push({ path, stat: fstatSync(fd, { bigint: true }) })
        writeFileSync(fd, content)
      } finally {
        closeSync(fd)
      }
    }
    return null
  } catch {
    for (const { path, stat } of created) {
      try {
        const current = lstatSync(path, { bigint: true, throwIfNoEntry: false })
        if (current?.dev === stat.dev && current.ino === stat.ino) unlinkSync(path)
      } catch {
        return '保存未完成，请检查当前运行目录中的 VTS 配置和授权。当前舞台未切换。'
      }
    }
    return storage
  }
}

// Run the same bundled tools as VTS.cmd, with bounded output and cancellation on child close.
// Both operations use short-lived scratch directories. No credentials are left in a preview folder.
export async function prepareVtsSetup({ dir, port, stagePort, nodeBin, env, signal, mode, approveReuse }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === stagePort)
    return { ok: false, message: '请填写 1–65535 的 VTS 插件 API 端口，不能与内核端口相同。' }
  let message = storage
  try {
    const before = snapshot(dir)
    if (mode === 'configured' || mode !== setupMode(before)) return { ok: false, message: changed }
    // A token left by manual pairing has no saved port. Confirm its destination outside the page.
    if (before.token !== null && !await approveReuse(port)) return { ok: false, message: cancelled }
    signal.throwIfAborted()
    return await temporary(dir, async scratch => {
      const tokenFile = join(scratch, 'vts-token')
      const profileFile = join(scratch, 'vts.json')
      const options = ['--runtime-dir', scratch, '--vts-port', String(port)]
      let existing
      if (before.profile !== null) {
        await writeFile(profileFile, before.profile, { flag: 'wx', mode: 0o600 })
        existing = await readProfile(scratch)
        if (existing.port !== port) return { ok: false, message: changed }
      }
      if (before.token === null) {
        message = '配对未完成。请确认 VTS 已开启插件 API、端口正确，并在目标窗口允许连接。'
        await runTool(nodeBin, ['--import', 'tsx', 'tools/vts-bridge/main.ts', '--pair', ...options],
          { env, signal, timeout: 130000 })
      } else await writeFile(tokenFile, before.token, { flag: 'wx', mode: 0o600 })

      const token = await readVtsToken(tokenFile)
      message = '无法读取模型。请检查授权、当前皮套和 MouthOpen 输入，再重新连接。'
      const output = await runTool(nodeBin, ['--import', 'tsx', 'tools/vts-bridge/inspect.ts', ...options],
        { env, signal, timeout: 15000 })
      const { model, expressions, suggestedProfile } = JSON.parse(output)
      const id = model.modelID
      if (typeof id !== 'string' || !id.trim() || id.length > 256 || id.trim() !== id ||
          suggestedProfile.model !== id || suggestedProfile.port !== port || !Array.isArray(expressions))
        return { ok: false, message }
      if (existing && existing.model !== id && existing.model !== model.modelName)
        return { ok: false, message: '当前皮套与已有配置不符，请在 VTS 中加载原皮套后重试。' }
      const profile = before.profile ?? JSON.stringify(suggestedProfile, null, 2) + '\n'
      const name = model.modelName.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, '').trim().slice(0, 80)
      return {
        ok: true,
        preview: { name: name || '当前模型', port, expressions: expressions.length },
        preflight: check => temporary(dir, async pending => {
          await writeFile(join(pending, 'vts-token'), token, { flag: 'wx', mode: 0o600 })
          // Check both the exact preview ID and the unmodified profile (which may bind by name).
          await writeFile(join(pending, 'preview-model-id'), id, { flag: 'wx', mode: 0o600 })
          await writeFile(join(pending, 'vts.json'), profile, { flag: 'wx', mode: 0o600 })
          return check(pending)
        }),
        save: () => save(dir, before, profile, token),
      }
    })
  } catch {
    return { ok: false, message: signal.aborted ? cancelled : message }
  }
}
