import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { parseConfigJson } from '../server/config-source.mjs'
import { defaultVoiceId } from '../server/voice-config.mjs'
export { readConfigSource as readHardwareSource } from '../server/config-source.mjs'

// The kernel merges older settings without a voice into the configured base voice.
export function hardwareVoice(config, settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Invalid saved settings')
  const base = config.voiceId ?? defaultVoiceId
  const voice = Object.hasOwn(settings, 'voice') ? settings.voice : base
  if (voice !== base && !config.cosyVoices?.some(entry => entry.id === voice))
    throw new Error('Current voice missing from acceptance config')
  return voice
}

export async function loadHardwareRoute(root, env = process.env) {
  const configPath = env.LIVE2D_ACCEPTANCE_CONFIG?.trim() || 'config.local.json'
  const routePath = env.LIVE2D_ACCEPTANCE_ROUTE?.trim() || 'configs/obs-route.local.json'
  const route = parseConfigJson(await readFile(resolve(root, routePath), 'utf8'))
  if (!Number.isSafeInteger(route?.device) || route.device < 0 ||
      typeof route.deviceName !== 'string' || !route.deviceName.trim())
    throw new Error('Isolated audio route requires a device index and deviceName: ' + routePath)

  const configFile = await stat(resolve(root, configPath), { bigint: true })
  const routeFile = await stat(resolve(root, routePath), { bigint: true })
  if (configFile.dev === routeFile.dev && configFile.ino === routeFile.ino)
    throw new Error('Use separate files for the source configuration and audio route')

  // Protect existing local profiles even when the run uses a separate input config.
  const optional = existsSync(resolve(root, 'config.local.json')) ? ['config.local.json'] : []
  const protectedFiles = [...new Set([configPath, routePath, ...optional,
    'runtime/settings.json', 'runtime/stage-state.json', hardwareWorker])]
  return { configPath, device: route.device, deviceName: route.deviceName, protectedFiles }
}

export function probeHardwareDevice(python, route, env) {
  if (!python?.trim()) throw new Error('Specify the hardware Python interpreter')
  const probe = `import sys, json, sounddevice as sd
device = sd.query_devices(int(sys.argv[1]))
print(json.dumps([device, sd.query_hostapis(device['hostapi'])['name']]))`
  const [device, api] = JSON.parse(execFileSync(python, ['-c', probe, String(route.device)],
    { env, encoding: 'utf8', windowsHide: true, timeout: 15000 }))
  if (api !== 'Windows WASAPI' || !Number.isSafeInteger(device.hostapi) || device.index !== route.device ||
      device.name !== route.deviceName || !(device.max_output_channels > 0))
    throw new Error('Expected the configured WASAPI output')
  return device.hostapi
}

export const hardwareWorker = 'build/cosy-native/bin/cosy-worker.exe'

export async function hardwareCandidate(root) {
  const manifest = process.env.LIVE2D_ACCEPTANCE_MANIFEST
  if (!manifest || !isAbsolute(manifest) || relative(root, dirname(await realpath(manifest))))
    throw new Error('Set LIVE2D_ACCEPTANCE_MANIFEST to a manifest in the candidate root')
  const route = await loadHardwareRoute(root)
  // These tools are intentionally outside the kernel runtime manifest.
  route.protectedFiles.push(manifest, 'tools/hardware-config.mjs', 'tools/hardware-session.mjs',
    'tools/hardware-exercise.mjs', 'tools/hardware-cdp.mjs')
  return { ...route, manifest }
}

// Session creation runs inside the sandbox. The second terminal only has its directory.
export async function checkHardwareDirectory(root, directory, evidence) {
  const base = resolve(root, 'artifacts/acceptance')
  const [run, area, name] = relative(base, directory).split(sep)
  if (!/^run-[a-f0-9]{12}$/u.test(run) || area !== 'evidence' || !name ||
      (evidence && relative(resolve(base, run, area), resolve(evidence))))
    throw new Error('Use a session directory inside this run’s evidence directory')
  let existing = directory
  while (!existsSync(existing) && existing !== base) existing = dirname(existing)
  if (relative(existing, await realpath(existing))) throw new Error('Acceptance directory cannot be redirected')
}

const hashFile = async (root, name) => createHash('sha256').update(await readFile(resolve(root, name))).digest('hex')

export async function hardwareHashes(root, names) {
  return Object.fromEntries(await Promise.all(names.map(async name => [name, await hashFile(root, name)])))
}

// Keep the other files' evidence even when a protected input disappeared.
export async function recordHardwareAfter(root, directory, before, failures) {
  const after = Object.create(null)
  for (const name of Object.keys(before)) {
    try {
      after[name] = await hashFile(root, name)
      if (after[name] !== before[name]) failures.push(new Error('Protected file changed: ' + name))
    } catch (error) {
      after[name] = null
      failures.push(error)
    }
  }
  try {
    await writeFile(resolve(directory, 'protected-after.json'), JSON.stringify(after, null, 2))
  } catch (error) { failures.push(error) }
}

export const obsStageUrl = port => 'http://127.0.0.1:' + port + '/?mode=obs&demo=1&subtitle=1'

// Both staging and the session expect a fresh, unmodified portable profile.
export const obsUserIni = name => '[General]\nFirstRun=true\nConfirmOnExit=false\n[Basic]\nProfile=未命名\nProfileDir=未命名\n' +
  'SceneCollection=' + name + '\nSceneCollectionFile=isolated.json\n'

export async function loadObsScene(path, expected = process.env.LIVE2D_ACCEPTANCE_COLLECTION) {
  const scene = parseConfigJson(await readFile(path, 'utf8'))
  if (typeof scene?.name !== 'string' || !scene.name.trim() || /[\r\n\0]/u.test(scene.name) || scene.name.startsWith('-'))
    throw new Error('Invalid OBS scene collection name')
  if (scene.name !== expected || expected !== expected.trim())
    throw new Error('Set LIVE2D_ACCEPTANCE_COLLECTION to the expected OBS collection')
  return scene
}
