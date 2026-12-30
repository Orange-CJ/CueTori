import { createHash, randomUUID } from 'node:crypto'
import { closeSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { library, libraryRows, localFile, maxLibraryBytes, parseProfile } from '../tools/vts-bridge/profile.mjs'
import { t } from './locale.mjs'

// Only the desktop writes the library. The bridge still reads all parameters from vts.json.
const maxProfileBytes = 65536
const changed = () => t('档案或授权已变化，请刷新档案后重试。', 'Profiles or authorization changed. Refresh the profiles and try again.')
const invalid = () => t('无法读取皮套档案，请检查运行目录中的 vts.json 和 vts-profiles.json。原文件已保留。', 'Cannot read avatar profiles. Check vts.json and vts-profiles.json in your runtime folder. The originals are unchanged.')
const failed = () => t('保存档案失败，请检查运行目录的写入权限和剩余空间。', 'Cannot save profiles. Check write access and free space in your runtime folder.')

export function snapshot(dir) {
  return { profile: localFile(dir, 'vts.json', maxProfileBytes), token: localFile(dir, 'vts-token', 1024) }
}

export function hasProfiles(dir) {
  return libraryRows(localFile(dir, library, maxLibraryBytes)).length > 0
}

export function displayName(name) {
  return typeof name === 'string'
    ? name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, '').trim().slice(0, 80).trim()
    : ''
}

function parseSaved(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > maxProfileBytes) throw Error('Invalid saved profile')
  return parseProfile(text)
}

function decode(text) {
  const ids = new Set()
  return libraryRows(text).map(({ id, name, profile, backup }) => {
    if (id !== null && (typeof id !== 'string' || !id || id.length > 256 || id.trim() !== id))
      throw Error('Invalid model ID')
    if (typeof name !== 'string' || name !== displayName(name)) throw Error('Invalid profile name')
    const parsed = parseSaved(profile)
    if (id !== null && id !== parsed.model) throw Error('Mismatched model ID')
    const key = JSON.stringify([parsed.port, parsed.model])
    if (ids.has(key)) throw Error('Duplicate profile')
    ids.add(key)
    if (backup !== null) {
      const saved = parseSaved(backup)
      if (saved.port !== parsed.port || saved.model !== parsed.model) throw Error('Invalid backup')
    }
    return { id, name, profile, backup, parsed }
  })
}

// The active file is authoritative, including edits made outside the app. A legacy
// name can only acquire an ID after inspection, confirmation and an exact-ID preflight.
function openLibrary(dir, before) {
  const text = localFile(dir, library, maxLibraryBytes)
  const items = decode(text)
  const revision = createHash('sha256').update(JSON.stringify([text, before.profile])).digest('hex')
  let active = -1
  if (before.profile !== null) {
    let parsed
    try { parsed = parseProfile(before.profile) }
    catch (error) { if (!items.length) throw error }
    if (parsed) {
      const { port, model } = parsed
      active = items.findIndex(row => row.parsed.port === port && row.parsed.model === model)
      if (active < 0) {
        active = items.push({ id: null, name: '', profile: before.profile, backup: null, parsed }) - 1
      } else {
        const row = items[active]
        if (row.profile !== before.profile) {
          row.backup ??= row.profile
          row.profile = before.profile
          row.parsed = parsed
        }
      }
    }
  }
  return { dir, before, text, items, revision, active, port: items[active]?.parsed.port }
}

function summary({ items, active, revision, port }) {
  const profiles = []
  for (const [index, { name, parsed, backup }] of items.entries()) {
    if (port !== undefined && parsed.port !== port) continue
    profiles.push({
      index, name: name || t('原有配置 ', 'Existing profile ') + (index + 1), port: parsed.port, current: index === active,
      bufferMs: parsed.bufferMs, bindings: parsed.bindings.size, backedUp: backup !== null,
    })
  }
  return { ok: true, revision, profiles }
}

function sameFiles({ dir, before, text }) {
  const now = snapshot(dir)
  return now.profile === before.profile && now.token === before.token && localFile(dir, library, maxLibraryBytes) === text
}

// Serialize short local writes, including across desktops. Stage in the same directory,
// commit the active profile last and roll back the index if replacement fails.
function commit(book, { profile, preserveOriginal = false, create } = {}) {
  const { dir, items, before, text, active } = book
  const index = join(dir, library)
  const live = join(dir, 'vts.json')
  const lock = index + '.lock'
  const raw = JSON.stringify({ version: 1, items: items.map(({ id, name, profile, backup }) =>
    ({ id, name, profile, backup })) }, null, 2) + '\n'
  if (items.length > 128 || Buffer.byteLength(raw) > maxLibraryBytes)
    return t('档案已满。请先移除不再使用的档案。', 'Profile library full. Remove unused profiles first.')
  const replace = profile !== undefined && profile !== before.profile
  const temp = new Set()
  const stage = (file, body) => {
    const tmp = file + '.' + randomUUID() + '.tmp'
    const fd = openSync(tmp, 'wx', 0o600)
    temp.add(tmp)
    try { writeFileSync(fd, body) } finally { closeSync(fd) }
    return tmp
  }
  let fd
  try {
    fd = openSync(lock, 'wx', 0o600)
    if (!sameFiles(book)) return changed()
    const target = replace ? stage(live, profile) : null
    const staged = stage(index, raw)
    const rollback = (replace || create) && text !== null ? stage(index, text) : null
    if (!sameFiles(book)) return changed()
    if (replace && before.profile !== null && (active < 0 || preserveOriginal))
      writeFileSync(live + '.' + randomUUID() + '.bak', before.profile, { flag: 'wx', mode: 0o600 })
    renameSync(staged, index)
    if (target || create) {
      let failure
      try {
        if (create) failure = create()
        else renameSync(target, live)
      } catch { failure = failed() }
      if (failure) {
        try {
          if (rollback) renameSync(rollback, index)
          else unlinkSync(index)
        } catch {
          if (rollback) temp.delete(rollback)
          return t('当前配置未替换，但档案库未能回滚。请保留运行目录中的临时文件并核对档案。', 'The active profile is unchanged. The library could not be restored. Keep the temporary files and check your profiles.')
        }
        return failure
      }
    }
    return null
  } catch (error) {
    return error.code === 'EEXIST' ? t('档案正在保存。若持续出现，请关闭所有桌面实例后检查 vts-profiles.json.lock。', 'Saving profiles. If this persists, close all desktop instances and check vts-profiles.json.lock.') : failed()
  } finally {
    for (const file of temp) {
      try { unlinkSync(file) }
      catch (error) { if (error.code !== 'ENOENT') console.warn('vts.profiles.temp_cleanup', error.code) }
    }
    if (fd !== undefined) {
      closeSync(fd)
      try { unlinkSync(lock) }
      catch (error) { console.warn('vts.profiles.lock_cleanup', error.code) }
    }
  }
}

function addProfile(items, suggested) {
  const profile = JSON.stringify(suggested, null, 2) + '\n'
  const row = { id: suggested.model, name: '', profile, parsed: parseSaved(profile), backup: null }
  items.push(row)
  return row
}

// A matching file key is not proof of identity. Only confirmed IDs can be
// recovered automatically. Unbound keys require an explicit profile selection.
function profileDraft(book, modelName, suggested, { row, choice, create }) {
  const { items } = book
  const { port, model: id } = suggested
  const slot = items.find(item => item.parsed.port === port && item.parsed.model === id)
  if (slot?.id === null && slot !== row) return
  const legacy = item => item.parsed.port === port && !item.id && item.parsed.model === modelName
  let target = row ?? slot ?? (choice && items.find(legacy))
  if (target && (slot ? target !== slot : !legacy(target))) return
  if (choice?.separate) {
    if (slot || !target) return
    target = undefined
  }
  const byName = !slot && !!target
  const source = choice?.restore ? 'backup' : !target ? 'new' : 'saved'
  const unbound = target?.id === null
  target ??= addProfile(items, suggested)
  if (choice?.restore) [target.profile, target.backup] = [target.backup, target.profile]
  if (byName) {
    const bind = raw => JSON.stringify({ ...JSON.parse(raw.replace(/^\uFEFF/u, '')), model: id }, null, 2) + '\n'
    target.profile = bind(target.profile)
    if (target.backup) {
      target.backup = bind(target.backup)
      parseSaved(target.backup)
    }
  }
  target.id = id
  target.name ||= displayName(modelName) || t('皮套 ', 'Avatar ') + items.length
  const { profile, name } = target
  const { bindings, bufferMs } = parseSaved(profile)
  return {
    profile,
    details: choice || source === 'saved'
      ? { name, source, byName, unbound, bufferMs, bindings: bindings.size, recovery: book.active < 0 }
      : undefined,
    save: () => commit(book, create ? { create: () => create(profile) }
      : { profile, preserveOriginal: byName && target === items[book.active] }),
  }
}

export function firstProfile(dir, before, suggested, modelName, create) {
  const book = openLibrary(dir, before)
  return profileDraft(book, modelName, suggested, { row: book.items[book.active], create })
}

function selected(book, choice) {
  if (choice?.revision !== book.revision || !Number.isInteger(choice.index)) return
  const row = book.items[choice.index]
  if (row && (book.port === undefined || book.port === row.parsed.port)) return row
}

// Local edits cannot change the active file or send a token. Indices are scoped to
// one revision; the renderer never supplies a model ID, filename or profile body.
export function vtsProfiles(dir, edit) {
  try {
    const before = snapshot(dir)
    const book = openLibrary(dir, before)
    if (before.token === null || !book.items.length) return { ok: false, message: t('请先完成 VTS 配对和首次配置。', 'Complete VTS pairing and setup first.') }
    if (edit === undefined) return summary(book)
    const row = selected(book, edit)
    if (!row) return { ok: false, message: changed() }
    if (edit.action === 'backup') row.backup = row.profile
    else if (edit.action === 'rename' && displayName(edit.name) && displayName(edit.name) === edit.name)
      row.name = edit.name
    else if (edit.action === 'remove' && edit.index !== book.active && book.active >= 0)
      book.items.splice(edit.index, 1)
    else return { ok: false, message: t('请检查档案名称。正在使用的档案不能移除。', 'Check the profile name. You cannot remove the active profile.') }
    const failure = commit(book)
    return failure ? { ok: false, message: failure } : summary(openLibrary(dir, before))
  } catch {
    return { ok: false, message: invalid() }
  }
}

// Read the target port from the local settings before making any socket request.
// If the active file is damaged or missing, recovery requires native port approval.
export function chooseProfile(dir, before, choice, requestedPort) {
  const book = openLibrary(dir, before)
  if (before.token === null || choice?.revision !== book.revision || typeof choice.restore !== 'boolean') return
  const row = selected(book, choice)
  if (!row && (choice.index !== null || choice.restore)) return
  if (choice.restore && !row.backup) return
  if (choice.separate !== undefined && (choice.separate !== true || choice.index !== null)) return
  const port = book.port ?? row?.parsed.port ?? book.items.find(item => item.parsed.port === requestedPort)?.parsed.port
  if (port === undefined) return
  return {
    port,
    approve: book.port === undefined,
    match: (modelName, suggested) => profileDraft(book, modelName, suggested, { row, choice }),
  }
}
