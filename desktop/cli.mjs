import { t } from './locale.mjs'
import { join, resolve } from 'node:path'
import { parseLaunchArgs, parseOptions, portableDataDir } from '../server/config-source.mjs'

/** @param {string} arg */
function isElectronSwitch(arg) {
  return /^--(?:no-sandbox|disable-gpu|no-help|disable-logging)$/u.test(arg) ||
    /^--(?:enable-logging|inspect(?:-brk)?)(?:=.+)?$/u.test(arg) ||
    /^--(?:enable|disable)-features=.+$/u.test(arg) ||
    /^--remote-debugging-port=\d+$/u.test(arg)
}

/**
 * @param {readonly string[]} argv
 * @param {boolean} [packaged] A packaged executable has no app script argument.
 */
export function desktopAppArgs(argv, packaged = false) {
  if (packaged) {
    let start = 1
    while (start < argv.length && isElectronSwitch(argv[start])) start++
    return argv.slice(start)
  }
  const prefix = []
  let entry = 1
  while (argv[entry]?.startsWith('-') && !argv[entry].startsWith('--app=')) {
    const arg = argv[entry++]
    if (arg === '--require' || arg === '-r') entry++
    else if (!isElectronSwitch(arg)) prefix.push(arg)
  }
  return [...prefix, ...argv.slice(entry + 1)]
}

/**
 * Parses and validates desktop Electron CLI arguments before Electron sets userData.
 * @param {readonly string[]} args
 */
export function parseDesktopArgs(args) {
  if (args.some(arg => /^--(?:input|speed|record|out)(?:=|$)/u.test(arg))) {
    throw new Error('桌面端不直接录制或回放。请使用 node tools/accept.mjs record 或 replay 启动内核，再以 --no-kernel 连接。')
  }
  const playground = args.some(arg => /^--playground(?:=|$)/u.test(arg))
  const { options, danmakuSource, nativeStart } = playground
    ? { options: parseOptions(args, ['--runtime-dir'], ['--playground']), danmakuSource: undefined, nativeStart: undefined }
    : parseLaunchArgs(args, 'desktop')
  const runtimeOverride = options.get('--runtime-dir')
  const defaultRuntime = join(portableDataDir ?? '', 'runtime')
  // A skipped first-run wizard relaunches with the default --runtime-dir explicitly set.
  const localeDir = runtimeOverride && resolve(runtimeOverride) !== resolve(defaultRuntime)
    ? resolve(runtimeOverride) : resolve(portableDataDir ?? '.cache')
  const runtimeDir = playground ? resolve(runtimeOverride ?? localeDir, 'playground') : runtimeOverride ?? defaultRuntime
  const rehearsal = options.has('--rehearsal')
  if (rehearsal && [...options.keys()].some(key => !['--rehearsal', '--runtime-dir', '--config'].includes(key)))
    throw new Error('--rehearsal accepts only --runtime-dir and --config for offline checks')
  const manifest = options.get('--manifest')
  const demoAudit = options.has('--demo-audit')
  const noKernel = options.has('--no-kernel')
  if (manifest && noKernel) throw new Error('--manifest requires a managed kernel')
  if (demoAudit && noKernel) throw new Error('--demo-audit requires a managed kernel')
  return {
    configPath: options.get('--config'),
    renderer: options.get('--renderer'),
    nativeStart,
    manifest,
    runtimeDir,
    runtimeOverride,
    localeDir,
    playground,
    rehearsal,
    userDataDir: resolve(runtimeDir, 'desktop-profile'),
    demo: options.has('--demo'),
    demoAudit,
    noKernel,
    explicitPort: options.get('--port') ?? null,
    hasDanmakuSource: danmakuSource !== undefined,
    danmakuSource,
    hasBlivechatConfig: options.has('--blivechat-config'),
    blivechatConfig: options.get('--blivechat-config'),
    pluginsConfig: options.get('--plugins-config'),
    includeBuiltins: options.has('--with-builtin-plugins'),
    tokenFile: resolve(options.get('--token-file') ?? join(runtimeDir, 'operator-token')),
    desktopTokenFile: resolve(join(runtimeDir, 'desktop-token')),
  }
}

/**
 * Builds argv for spawning the managed Node kernel with desktop-selected flags.
 * @param {ReturnType<typeof parseDesktopArgs>} cli
 * @param {number} port
 */
export function buildManagedKernelArgs(cli, port) {
  if (cli.playground) throw new Error('--playground cannot start a managed kernel')
  const kernelArgs = [
    '--import',
    'tsx',
    'server/main.ts',
    '--managed',
    ...(cli.configPath === undefined ? [] : ['--config', cli.configPath]),
    '--runtime-dir',
    cli.runtimeDir,
  ]
  if (cli.explicitPort !== null) kernelArgs.push('--port', String(port))
  if (cli.renderer !== undefined) kernelArgs.push('--renderer', cli.renderer)
  if (cli.nativeStart) kernelArgs.push('--native-start', cli.nativeStart)
  if (cli.manifest !== undefined) kernelArgs.push('--manifest', cli.manifest)
  if (cli.demo) kernelArgs.push('--demo')
  if (cli.demoAudit) kernelArgs.push('--demo-audit')
  if (cli.danmakuSource !== undefined) kernelArgs.push('--danmaku-source', cli.danmakuSource)
  if (cli.blivechatConfig !== undefined) kernelArgs.push('--blivechat-config', cli.blivechatConfig)
  if (cli.pluginsConfig !== undefined) kernelArgs.push('--plugins-config', cli.pluginsConfig)
  if (cli.includeBuiltins) kernelArgs.push('--with-builtin-plugins')
  return kernelArgs
}

const VALUE_OPTIONS = new Set([
  '--config',
  '--manifest',
  '--runtime-dir',
  '--port',
  '--plugins-config',
  '--danmaku-source',
  '--blivechat-config',
  '--token-file',
])

/** @param {string} status @param {boolean} [packaged] */
export function vtsCheckMessage(status, packaged = false) {
  switch (status) {
    case 'ENOENT': return packaged
      ? t('运行目录缺少 vts.json。请按解压目录中的 VTS 指南完成配对和模型探测。', 'Missing vts.json in the runtime folder. Follow the included VTS guide to pair and scan the avatar.')
      : t('运行目录缺少 vts.json。请参考 tools/vts-bridge/README.md 完成配对和模型探测。', 'Missing vts.json. See tools/vts-bridge/README.md for pairing and avatar detection.')
    case 'VTS_TOKEN_MISSING': return packaged
      ? t('缺少 vts-token。请用 VTS.cmd pair 在同一运行目录配对。', 'Missing vts-token. Run VTS.cmd pair in the same runtime folder.')
      : t('缺少 vts-token。请用 npm run vts:pair 在同一运行目录配对。', 'Missing vts-token. Run npm run vts:pair in the same runtime folder.')
    case 'VTS_TOKEN_INVALID': return t('当前运行目录中的 vts-token 格式错误，请核对原文件或备份后重新配对。', 'Invalid vts-token. Check the file or backup and pair again.')
    case 'VTS_PORT_CONFLICT': return t('vts.json 中的插件 API 端口与内核端口相同，请先修改其中一个端口。', 'The VTS plugin API port in vts.json conflicts with the kernel port. Change one of them.')
    case 'profile': return t('请检查当前运行目录中 vts.json 的格式、端口、皮套名称及表情映射。', 'Check the format, port, avatar name and expression mappings in vts.json.')
    case 'offline': return t('无法连接 VTube Studio 或连接已中断，请确认目标实例仍在运行并核对插件 API 端口。', 'Cannot reach VTube Studio. Check that it is running and verify the plugin API port.')
    case 'timeout': return t('VTS 插件 API 响应超时，当前舞台未切换。请等皮套加载完成后重试。', 'VTS timed out. The stage is unchanged. Wait for the avatar to load and retry.')
    case 'model_changed': return t('预检期间 VTS 皮套发生变化，当前舞台未切换。请等目标皮套加载完成后重试。', 'The VTS avatar changed during preflight. The stage is unchanged. Wait for the target avatar to load and retry.')
    case 'auth': return t('VTS 鉴权失败，请检查当前实例的插件授权和配对令牌。', 'VTS authorization failed. Check plugin access and the pairing token.')
    case 'model': return t('请先在 VTS 中加载 vts.json 指定的皮套。', 'Load the avatar specified by vts.json in VTS first.')
    case 'error': return t('无法订阅 VTS 模型变更，请检查插件 API 和 VTS 版本。', 'Cannot subscribe to avatar changes. Check the plugin API and VTS version.')
    case 'mapping': return t('请检查 VTS 的 MouthOpen 输入、表情文件名及映射占用。只关闭确认由桥接遗留的表情。', 'Check MouthOpen, expression filenames and mapping conflicts in VTS. Disable only expressions left active by the bridge.')
    default: return t('VTS 预检失败，请检查运行目录的文件权限和桥接程序。', 'VTS preflight failed. Check runtime folder permissions and the bridge.')
  }
}

/** @param {string} status */
export function nativeCheckMessage(status) {
  switch (status) {
    case 'components': return t('原生角色缺少可用的 Core 或适配器。请在「人设」页点「检查和安装 Live2D 组件」后重试。', 'Missing Core or adapter. Check and install Live2D components under Persona, then retry.')
    case 'assets': return t('角色资源缺失或校验失败。请检查角色文件，或改选应声雀后重试。', 'Avatar files missing or invalid. Check the files or select 应声雀 and retry.')
    case 'stage': return t('无法读取上次的原生舞台状态，请检查当前运行目录的 stage-state.json。', 'Cannot read the saved native stage. Check stage-state.json in the runtime folder.')
    case 'empty': return t('尚未选择原生角色。请先选「应声雀」切回，重启后可在「皮套」页加载其他角色。', 'Select 应声雀 to switch back. Load other avatars after restarting.')
    default: return t('原生舞台预检失败，请检查启动配置和文件权限。', 'Native stage preflight failed. Check launch settings and file permissions.')
  }
}

/**
 * Rebuilds Electron relaunch arguments with an updated --renderer value.
 * @param {readonly string[]} args Application arguments returned by desktopAppArgs().
 * @param {'live2d' | 'vts'} renderer
 * @param {boolean} [packaged]
 * @param {'config' | 'bird'} [nativeStart]
 */
export function buildRelaunchArgs(args, renderer, packaged = false, nativeStart) {
  if (renderer !== 'live2d' && renderer !== 'vts') {
    throw new Error('--renderer must be live2d or vts')
  }
  const next = packaged ? [] : ['desktop/main.mjs']
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--renderer' || arg === '--native-start') {
      i++
      continue
    }
    if (arg.startsWith('--renderer=') || arg.startsWith('--native-start=')) continue
    next.push(arg)
    if (VALUE_OPTIONS.has(arg) && i + 1 < args.length) next.push(args[++i])
  }
  next.push('--renderer', renderer)
  if (renderer === 'live2d' && nativeStart) next.push('--native-start', nativeStart)
  return next
}
