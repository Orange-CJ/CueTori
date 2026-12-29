import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isPluginAdminInfo, pluginApiVersion, pluginCapabilities, pluginIdPattern } from '../../contracts/plugin'
import type { PluginAdminInfo, PluginCapability, PluginTool } from '../../contracts/plugin'
import { writeJsonAtomic } from '../config'
import { manifestTools } from '../PluginTools'
import { isRecord } from '../types'
import { sanitizeChildEnv } from '../childEnv'

export interface PluginConfigOptions {
  includeBuiltins?: boolean
  python?: string
  count: (name: string) => void
}

export interface PluginDefinition {
  id: string
  root: string
  entry: string
  interpreter: string
  granted: PluginCapability[]
  tools?: PluginTool[]
  builtinInput?: 'voice' | 'vision'
  builtinTools?: PluginTool[]
  admin?: PluginAdminInfo
}

export interface PluginPreferences {
  name: string
  errors: string[]
  disabled: Set<string>
  save: (disabled: string[], granted: PluginCapability[], id: string) => Promise<void>
}

function capabilities(raw: unknown): PluginCapability[] {
  if (!Array.isArray(raw) || !raw.every(value => pluginCapabilities.some(capability => capability === value)))
    throw new Error('invalid plugin capabilities')
  return [...new Set<PluginCapability>(raw)]
}

function manifestAdmin(raw: unknown, allow: unknown): PluginAdminInfo {
  if (!isPluginAdminInfo(raw)) throw new Error('invalid plugin admin definition')
  const { ui, actions } = raw
  if (allow !== undefined && (!Array.isArray(allow) || !allow.length || new Set(allow).size !== allow.length ||
      !allow.every(action => actions.includes(action)))) throw new Error('invalid adminActions allowlist')
  return { ...(ui ? { ui } : {}), actions: allow === undefined ? actions : actions.filter(action => allow.includes(action)) }
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/u, ''))
}

// Keep native paths and JSON fragments in kernel logs only.
function configError(error: unknown): string {
  if (error instanceof SyntaxError) return 'JSON 格式错误'
  if (isRecord(error) && typeof error.code === 'string') {
    const file = typeof error.path === 'string' ? basename(error.path) : '配置文件'
    return `${file} · ${error.code}`
  }
  return error instanceof Error && !/[\\/]/.test(error.message) ? error.message.slice(0, 256) : '插件配置无效'
}

function stateStem(path: string): string {
  return 'plugins-' + createHash('sha256').update(path).digest('hex').slice(0, 16)
}

async function readPreferences(runtime: string, file: string): Promise<unknown> {
  const state = await readJson(resolve(runtime, file))
  // Preference saves replace the entire file, including any launch list or manifest stored there.
  if (isRecord(state) && ('plugins' in state || ('apiVersion' in state && 'entry' in state)))
    throw new Error(`请将插件清单或声明移出偏好文件 ${file}`)
  return state
}

async function readOptOuts(runtime: string, stem: string): Promise<string[] | null> {
  const file = stem + '.json'
  let state: unknown
  try {
    state = await readPreferences(runtime, file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    console.error('plugin.preferences', file, String(error))
    throw new Error(`无法读取 ${file} · ${configError(error)}`)
  }
  if (!isRecord(state) || !Array.isArray(state.disabled) ||
      !state.disabled.every(id => typeof id === 'string' && pluginIdPattern.test(id)))
    throw new Error(`invalid disabled list in ${file}`)
  return state.disabled
}

interface ManifestOptions {
  python?: string
  reserved?: ReadonlySet<string>
  onError?: (index: number, error: unknown) => void
}

export async function loadPluginConfig(path: string, options: ManifestOptions = {}): Promise<PluginDefinition[]> {
  return parsePluginConfig(dirname(path), await readJson(path), options)
}

async function parsePluginConfig(
  directory: string, config: unknown, { python, reserved, onError }: ManifestOptions,
): Promise<PluginDefinition[]> {
  if (!isRecord(config) || !Array.isArray(config.plugins)) throw new Error('plugin config requires a plugins array')
  const project = await realpath(projectRoot)
  const definitions = new Map<string, PluginDefinition>()
  for (const [index, item] of (config.plugins as unknown[]).entries()) {
    try {
      if (!isRecord(item) || typeof item.manifest !== 'string')
        throw new Error('plugin config requires a manifest path')
      if (Object.keys(item).some(key => !['manifest', 'grant', 'interpreter', 'tools', 'adminActions'].includes(key)))
        throw new Error('unknown plugin config field')
      const manifestFile = item.manifest.trim()
      if (!manifestFile) throw new Error('plugin config requires a manifest path')
      const manifestPath = await realpath(resolve(directory, manifestFile))
      const manifest = await readJson(manifestPath)
      if (!isRecord(manifest) || typeof manifest.id !== 'string' || !pluginIdPattern.test(manifest.id) ||
          manifest.apiVersion !== pluginApiVersion || typeof manifest.entry !== 'string')
        throw new Error('invalid V1 plugin manifest')
      const entryPath = manifest.entry.trim()
      if (!entryPath || isAbsolute(entryPath)) throw new Error('invalid V1 plugin manifest')
      const { id } = manifest
      if (reserved?.has(id)) throw new Error(`reserved built-in plugin id ${id}`)
      if (definitions.has(id)) throw new Error(`duplicate plugin id ${id}`)
      const requested = capabilities(manifest.permissions)
      const granted = capabilities(item.grant)
      if (!granted.every(capability => requested.includes(capability))) throw new Error('plugin grant exceeds manifest')
      const root = dirname(manifestPath)
      const entry = await realpath(resolve(root, entryPath))
      const localEntry = relative(root, entry)
      if (isAbsolute(localEntry) || localEntry === '..' || localEntry.startsWith(`..${sep}`) || !(await stat(entry)).isFile())
        throw new Error('plugin entry must be a file inside the plugin directory')
      if (item.tools !== undefined && !granted.includes('tool.provide'))
        throw new Error('tool allowlist requires tool.provide')
      if (item.adminActions !== undefined && !granted.includes('admin.provide'))
        throw new Error('adminActions allowlist requires admin.provide')
      const tools = granted.includes('tool.provide') ? manifestTools(id, manifest.tools, item.tools) : undefined
      const admin = granted.includes('admin.provide') ? manifestAdmin(manifest.admin, item.adminActions) : undefined
      // A reserved ID alone must never opt a custom process into trusted input or shared data.
      const input = builtinInputs.find(spec => id === spec.id ||
        !relative(resolve(project, 'plugins', spec.id, 'index.py'), entry))
      const interpreter = item.interpreter === undefined ? (input ? pluginPython(python) : process.execPath) : item.interpreter
      if (typeof interpreter !== 'string' || !interpreter.trim()) throw new Error('invalid plugin interpreter')
      const command = interpreter.trim()
      if (input) {
        const expected = resolve(project, 'plugins', input.id)
        if (id !== input.id || relative(resolve(expected, 'plugin.json'), manifestPath) ||
            relative(resolve(expected, 'index.py'), entry) || command !== pluginPython(python))
          throw new Error('invalid bundled input entry or interpreter')
        if (granted.length !== input.grant.length || !input.grant.every(g => granted.includes(g)) ||
            !admin || admin.actions.length !== input.adminActions.length ||
            !input.adminActions.every(a => admin.actions.includes(a)))
          throw new Error('bundled input requires its complete permissions and admin actions')
      }
      definitions.set(id, {
        id, root, entry, interpreter: command, granted, ...(tools ? { tools } : {}), ...(admin ? { admin } : {}),
        ...(input ? { builtinInput: input.kind } : {}),
      })
    } catch (error) {
      console.error(`plugin.config[${index}]`, String(error))
      onError?.(index, error)
    }
  }
  return [...definitions.values()]
}

const wikiId = 'meme-wiki'
const builtinStem = 'plugins-builtin'
const inputStems = new Map([['voice-input', 'plugins-voice'], ['vision-input', 'plugins-vision']])
const builtinIds = new Set([wikiId, ...inputStems.keys()])
const projectRoot = fileURLToPath(new URL('../../', import.meta.url))

function pluginPython(python = 'python'): string {
  return /[\\/]/.test(python) ? resolve(projectRoot, python) : python
}

const builtinInputs = [
  { kind: 'voice', id: 'voice-input', grant: ['context.provide', 'chat.publish', 'admin.provide'],
    adminActions: ['status', 'begin', 'pulse', 'finish', 'cancel'] },
  { kind: 'vision', id: 'vision-input', grant: ['context.provide', 'admin.provide'],
    adminActions: ['status', 'windows', 'begin', 'stop'] },
] as const

async function loadBuiltinInput(kind: 'voice' | 'vision', runtime: string, disabled: Set<string>, python: string): Promise<PluginDefinition> {
  const { id, grant, adminActions } = builtinInputs.find(spec => spec.kind === kind)!
  const [input] = await parsePluginConfig(projectRoot, { plugins: [{
    manifest: `plugins/${id}/plugin.json`, grant, adminActions,
  }] }, { python, onError: (_, error) => { throw error } })
  if (input.builtinInput !== kind) throw new Error(`内置插件 ${id} 入口无效`)
  disabled.add(id)
  const file = inputStems.get(id) + '.json'
  try {
    const state = await readPreferences(runtime, file)
    if (!isRecord(state) || typeof state.enabled !== 'boolean') throw new Error(`invalid settings in ${file}`)
    if (state.enabled) disabled.delete(id)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return input
}

async function loadBuiltinWiki(runtime: string, disabled: Set<string>): Promise<PluginDefinition> {
  // Pin the entry and permission ceiling in the host. Never discover scripts or read a user launch list here.
  const root = await realpath(projectRoot)
  const [wiki] = await parsePluginConfig(root, { plugins: [{
    manifest: 'plugins/meme-wiki/plugin.json',
    grant: ['context.provide', 'tool.provide', 'admin.provide'],
    tools: ['lookup', 'example'], adminActions: ['list', 'test', 'upsert', 'delete'],
  }] }, { onError: (_, error) => { throw error } })
  if (wiki.id !== wikiId || !wiki.tools || relative(root, wiki.entry) !== ['plugins', wikiId, 'index.mjs'].join(sep))
    throw new Error('内置梗百科入口无效')
  const file = builtinStem + '.json'
  let state: unknown
  try {
    state = await readPreferences(runtime, file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    state = { enabled: false, context: true, tools: false }
  }
  if (!isRecord(state) || typeof state.enabled !== 'boolean' || typeof state.context !== 'boolean' ||
      typeof state.tools !== 'boolean') throw new Error(`invalid settings in ${file}`)
  if (!state.enabled) disabled.add(wikiId)
  wiki.builtinTools = wiki.tools
  if (!state.context) wiki.granted = wiki.granted.filter(g => g !== 'context.provide')
  if (!state.tools) {
    wiki.granted = wiki.granted.filter(g => g !== 'tool.provide')
    wiki.tools = undefined
  }
  return wiki
}

export const supervisorError = '无法启动 Windows 插件监督进程，请检查内核 Python 配置'
export async function supervisorPython(options: PluginConfigOptions): Promise<string | undefined> {
  try {
    // A venv redirector can retain copies of the pipes after shutdown.
    const { stdout } = await promisify(execFile)(pluginPython(options.python),
      ['-I', '-S', '-c', 'import sys;sys.stdout.buffer.write(sys._base_executable.encode("utf-8"))'],
      { windowsHide: true, timeout: 3000, env: sanitizeChildEnv() })
    if (!isAbsolute(stdout)) throw new Error('invalid plugin supervisor interpreter')
    return stdout
  } catch (error) {
    options.count('plugin.supervisor.failed')
    console.error('plugin.supervisor', String(error))
    return undefined
  }
}

interface PluginSettings {
  definitions: PluginDefinition[]
  preferences: PluginPreferences
}

export async function loadPluginSettings(path: string | undefined, runtime: string, options: PluginConfigOptions): Promise<PluginSettings> {
  if (path === undefined) return loadBuiltins(runtime, options)
  if (!options.includeBuiltins) return loadManifest(path, runtime, options)

  const { definitions: builtins, preferences: local } = await loadBuiltins(runtime, options)
  const { definitions: external, preferences: listed } = await loadManifest(path, runtime, options)
  // Keep old manifest-only opt-outs for bundled IDs on disk, but don't apply them to the built-ins.
  const disabled = new Set(local.disabled)
  const dormant: string[] = []
  for (const id of listed.disabled) {
    if (builtinIds.has(id)) dormant.push(id)
    else disabled.add(id)
  }
  return {
    definitions: [...builtins, ...external],
    preferences: {
      name: listed.name + ' (--with-builtin-plugins)',
      errors: [...local.errors, ...listed.errors],
      disabled,
      save: (ids, granted, id) => builtinIds.has(id)
        ? local.save(ids, granted, id)
        : listed.save([...dormant, ...ids.filter(key => !builtinIds.has(key))], granted, id),
    },
  }
}

async function loadBuiltins(runtime: string, options: PluginConfigOptions): Promise<PluginSettings> {
  const definitions: PluginDefinition[] = []
  const errors: string[] = []
  const disabled = new Set<string>()
  for (const [name, load] of [
    [wikiId, () => loadBuiltinWiki(runtime, disabled)],
    ['voice-input', () => loadBuiltinInput('voice', runtime, disabled, options.python ?? 'python')],
    ['vision-input', () => loadBuiltinInput('vision', runtime, disabled, options.python ?? 'python')],
  ] as const) {
    try {
      definitions.push(await load())
    } catch (error) {
      options.count('plugin.config.failed')
      console.error('plugin.builtin', name, String(error))
      errors.push(name + ' · ' + configError(error))
    }
  }
  const preferences: PluginPreferences = {
    name: '内置插件', errors, disabled,
    save: (ids, granted, id) => {
      const stem = inputStems.get(id) ?? builtinStem
      const enabled = !ids.includes(id)
      return writeJsonAtomic(runtime, stem + '.json', stem, stem !== builtinStem ? { enabled } : {
        enabled, context: granted.includes('context.provide'), tools: granted.includes('tool.provide'),
      }, 'plugin.temp_cleanup')
    },
  }
  return { definitions, preferences }
}

async function loadManifest(path: string, runtime: string, options: PluginConfigOptions): Promise<PluginSettings> {
  const errors: string[] = []
  const disabled = new Set<string>()
  let definitions: PluginDefinition[] = []
  const absolute = resolve(path)
  let stem = ''
  const save = (ids: string[]) => writeJsonAtomic(runtime, stem + '.json', stem, { disabled: ids }, 'plugin.temp_cleanup')
  try {
    const physical = await realpath(absolute)
    const canonical = process.platform === 'win32' ? physical.toLowerCase() : physical
    stem = stateStem(canonical)
    const entries = await loadPluginConfig(physical, {
      python: options.python,
      reserved: options.includeBuiltins ? builtinIds : undefined,
      onError(index, error) {
        options.count('plugin.config.failed')
        errors.push(`第 ${index + 1} 项 · ${configError(error)}`)
      },
    })
    const current = await readOptOuts(runtime, stem)
    if (current) {
      for (const id of current) disabled.add(id)
    } else {
      // Only import legacy keys attributable to this file. The new file wins on subsequent starts.
      const legacy = new Set([stateStem(absolute), stateStem(physical)])
      legacy.delete(stem)
      let found = false
      for (const key of legacy) {
        const ids = await readOptOuts(runtime, key)
        if (!ids) continue
        found = true
        for (const id of ids) disabled.add(id)
      }
      if (found) await save([...disabled])
      else {
        const files = await readdir(runtime).catch(error => {
          if (error.code === 'ENOENT') return []
          throw error
        })
        if (files.some(name => /^plugins-[0-9a-f]{16}\.json$/.test(name)))
          console.warn('plugin.preferences: 未匹配本清单的停用记录，其他清单记录已保留。请核对启用状态。')
      }
    }
    definitions = entries
  } catch (error) {
    // Never silently re-enable all plugins on a corrupt preferences file.
    options.count('plugin.config.failed')
    console.error('plugin.config', String(error))
    errors.push(configError(error))
  }
  return { definitions, preferences: { name: basename(path), errors, disabled, save } }
}
