import { closeSync, fstatSync, lstatSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { vtsChangeMs } from '../contracts/vts.mjs'
import { matchesVtsModel, readProfile, readVtsToken } from '../tools/vts-bridge/profile.mjs'
import { chooseProfile, displayName, firstProfile, hasProfiles, snapshot } from './vtsProfiles.mjs'
import { runVoiceProcess as runTool } from './voiceProcess.mjs'
import { t } from './locale.mjs'

const changed = () => t('VTS 配置或授权已变化，请重新选择渲染端。向导不会覆盖已有文件。', 'VTS settings or authorization changed. Select the renderer again. Setup keeps existing files intact.')
const storage = () => t('无法使用当前运行目录。请检查读写权限及已有的 VTS 配置和授权文件。', 'Runtime folder unavailable. Check permissions and the existing VTS configuration and authorization.')
const cancelled = () => t('已取消 VTS 配置，当前舞台保持不变。', 'VTS setup cancelled. The current stage is unchanged.')

let changeId = 0

// Only a managed VTS kernel has this IPC channel. Do not expose model IDs or runtime paths.
export function changeVtsModel(kernel, action, signal) {
  const id = ++changeId
  return new Promise(resolve => {
    const done = result => {
      clearTimeout(timer)
      signal.removeEventListener('abort', lost)
      kernel.off('message', receive)
      kernel.off('exit', lost)
      kernel.off('disconnect', lost)
      if (result === (action === 'resume' ? 'ready' : 'prepared')) return resolve({ ok: true })
      const message = result === 'audio' ? t('未确认播报已停止，未开始换模。打断结束后会恢复原队列状态，请稍后重试。', 'Speech stop unconfirmed. Avatar change has not started. Retry after the interruption ends and the queue returns to its previous state.')
        : action === 'check' ? t('换模准备尚未确认。请取消配置，检查桥接连接并完成「准备换模」后再应用档案。', 'Preparation unconfirmed. Cancel setup, check the bridge and prepare the avatar change before applying the profile.')
        : result === 'busy' ? t('桥接状态已变化，请等连接就绪后重试。', 'Bridge state changed. Wait for the connection and retry.')
        : result === 'lost' ? t('未收到桥接确认，请勿换模。请检查连接，必要时重新启动桌面。', 'Bridge did not confirm. Do not switch avatars. Check the connection or restart CueTori.')
        : action === 'resume' ? t('尚未恢复播报。请在 VTS 加载原皮套，检查连接及表情占用后重试。', 'Speech is still paused. Load the original VTS avatar and check the connection and expression conflicts.')
        : t('未确认口型和表情已释放，请勿换模。检查 VTS 后恢复原档案。', 'Mouth and expression release unconfirmed. Do not switch avatars. Check VTS and restore the original profile.')
      resolve({ ok: false, message })
    }
    const lost = () => done('lost')
    const receive = message => {
      if (message?.type === 'vts.changed' && message.id === id) done(message.result)
    }
    const timer = setTimeout(lost, action === 'check' ? 2000 : vtsChangeMs + 6000)
    if (signal.aborted || !kernel.connected) return lost()
    signal.addEventListener('abort', lost, { once: true })
    kernel.on('message', receive)
    kernel.once('exit', lost)
    kernel.once('disconnect', lost)
    try { kernel.send({ type: 'vts.change', id, action }, error => { if (error) lost() }) }
    catch { lost() }
  })
}

function setupMode(dir, { profile, token }) {
  if (profile !== null) return token === null ? 'pair' : 'configured'
  if (token === null) return 'new'
  return hasProfiles(dir) ? 'recover' : 'inspect'
}

export async function vtsSetupState(dir) {
  try {
    const mode = setupMode(dir, snapshot(dir))
    if (mode === 'configured' || mode === 'recover') return { ok: true, mode }
    return { ok: true, mode, port: mode === 'pair' ? (await readProfile(dir)).port : 8001 }
  } catch {
    return { ok: false, message: storage() }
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
    if (now.profile !== before.profile || now.token !== before.token) return changed()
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
        return t('保存未完成，请检查当前运行目录中的 VTS 配置和授权。当前舞台未切换。', 'Save incomplete. Check VTS configuration and authorization in your runtime folder. The stage is unchanged.')
      }
    }
    return storage()
  }
}

// Run the same bundled tools as VTS.cmd, with bounded output and cancellation on child close.
// Both operations use short-lived scratch directories. No credentials are left in a preview folder.
/**
 * @param {{ dir: string, port: number, stagePort: number, nodeBin: string, env: NodeJS.ProcessEnv,
 *   signal: AbortSignal, mode: string, approveReuse: (port: number) => Promise<boolean>,
 *   checkPrepared?: (signal: AbortSignal) => Promise<string | null>,
 *   choice?: { revision: string, index: number | null, restore: boolean, separate?: boolean } }} options
 */
export async function prepareVtsSetup({ dir, port, stagePort, nodeBin, env, signal, mode, approveReuse, choice, checkPrepared }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === stagePort)
    return { ok: false, message: t('请填写 1–65535 的 VTS 插件 API 端口，不能与内核端口相同。', 'Enter a VTS plugin API port from 1 to 65535, different from the kernel port.') }
  let message = storage()
  try {
    const before = snapshot(dir)
    const selection = mode === 'profiles' ? chooseProfile(dir, before, choice, port) : null
    if (mode === 'profiles') {
      if (selection?.port !== port) return { ok: false, message: changed() }
    } else if (!['new', 'inspect', 'pair'].includes(mode) || mode !== setupMode(dir, before)) {
      return { ok: false, message: changed() }
    }
    if (checkPrepared) {
      const error = await checkPrepared(signal)
      if (error) return { ok: false, message: error }
    }
    // A token left by manual pairing has no saved port. Confirm its destination outside the page.
    if (before.token !== null && (!selection || selection.approve) && !await approveReuse(port)) return { ok: false, message: cancelled() }
    signal.throwIfAborted()
    return await temporary(dir, async scratch => {
      const tokenFile = join(scratch, 'vts-token')
      const profileFile = join(scratch, 'vts.json')
      const options = ['--runtime-dir', scratch, '--vts-port', String(port)]
      let existing
      if (!selection && before.profile !== null) {
        await writeFile(profileFile, before.profile, { flag: 'wx', mode: 0o600 })
        existing = await readProfile(scratch)
        if (existing.port !== port) return { ok: false, message: changed() }
      }
      if (before.token === null) {
        message = t('配对未完成。请确认 VTS 已开启插件 API、端口正确，并在目标窗口允许连接。', 'Pairing incomplete. Enable the VTS plugin API, check the port and approve the connection in the target window.')
        await runTool(nodeBin, ['--import', 'tsx', 'tools/vts-bridge/main.ts', '--pair', ...options],
          { env, signal, timeout: 130000 })
      } else await writeFile(tokenFile, before.token, { flag: 'wx', mode: 0o600 })

      const token = await readVtsToken(tokenFile)
      message = t('无法读取模型。请检查授权、当前皮套和 MouthOpen 输入，再重新连接。', 'Cannot read the model. Check authorization, the current avatar and MouthOpen, then reconnect.')
      const output = await runTool(nodeBin, ['--import', 'tsx', 'tools/vts-bridge/inspect.ts', ...options],
        { env, signal, timeout: 15000 })
      const { model, expressions, suggestedProfile } = JSON.parse(output)
      const id = model.modelID
      if (typeof id !== 'string' || !id.trim() || id.length > 256 || id.trim() !== id ||
          suggestedProfile.model !== id || suggestedProfile.port !== port || !Array.isArray(expressions))
        return { ok: false, message }
      if (existing && !matchesVtsModel(dir, port, existing.model, model))
        return { ok: false, message: t('当前皮套与已有配置不符，请在 VTS 中加载原皮套后重试。', 'The current avatar differs from the saved configuration. Load the original avatar in VTS and retry.') }
      const name = displayName(model.modelName)
      const create = body => save(dir, before, body, token)
      // Pairing alone cannot migrate a name-only file. An exact ID goes through the library lock and rollback.
      const draft = selection ? selection.match(model.modelName, suggestedProfile)
        : existing && existing.model !== id ? { profile: before.profile, save: () => create(before.profile) }
        : firstProfile(dir, before, suggestedProfile, model.modelName, create)
      if (!draft) return { ok: false, message: selection && (choice.index !== null || choice.separate)
        ? t('VTS 当前皮套与所选档案不符。请手动加载对应皮套，或使用自动识别。', 'The VTS avatar differs from this profile. Load the matching avatar or use auto-detection.')
        : t('模型 ID 与未绑定的旧档案冲突。请核实后从列表选用原档案，或使用独立运行目录。', 'The model ID conflicts with an unlinked profile. Verify and select the original profile from the list or use a separate runtime folder.') }
      const { profile, save: saveDraft, details } = draft
      return {
        ok: true,
        preview: { name: name || t('当前模型', 'Current model'), port, expressions: expressions.length,
          ...(details && { archive: details }) },
        preflight: async (check, checkSignal = signal) => {
          // A parked bridge may exit while the operator reviews the draft or the check runs.
          const blocked = await checkPrepared?.(checkSignal)
          if (blocked) return blocked
          const result = await temporary(dir, async pending => {
            await writeFile(join(pending, 'vts-token'), token, { flag: 'wx', mode: 0o600 })
            // Check both the exact preview ID and the unmodified profile (which may bind by name).
            await writeFile(join(pending, 'preview-model-id'), id, { flag: 'wx', mode: 0o600 })
            await writeFile(join(pending, 'vts.json'), profile, { flag: 'wx', mode: 0o600 })
            return check(pending)
          })
          if (result !== null || !checkPrepared) return result
          return checkPrepared(checkSignal)
        },
        save: saveDraft,
      }
    })
  } catch {
    return { ok: false, message: signal.aborted ? cancelled() : message }
  }
}
