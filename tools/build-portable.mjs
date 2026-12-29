// Assemble only reviewed inputs. Publish nothing. Commit a complete local directory after verification.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { checkZipMembers, portableConfigSha256, portableVersion } from './portable-release.mjs'
import { runtimeFiles, runtimeSources, supportFiles } from '../server/runtimeFiles.mjs'

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    cosy: { type: 'string' }, 'cosy-sha256': { type: 'string' },
    python: { type: 'string' }, 'python-inventory': { type: 'string' }, 'python-sha256': { type: 'string' },
    zip: { type: 'boolean' }, release: { type: 'boolean' }, 'check-release': { type: 'boolean' },
  },
})
const [destination, electron, source] = positionals
const checking = values['check-release']
const full = values.release || checking
if (full && ((checking && values.release) || values.zip || !values.cosy || !values.python || !values['python-inventory']))
  throw Error('Choose --release or --check-release with --cosy, --python and --python-inventory, without --zip')
if (positionals.length !== 3 || [...positionals, ...Object.values(values)].some(v => v === '') ||
    !!values.python !== !!values['python-inventory'] || ['cosy', 'python'].some(k =>
      values[k + '-sha256'] && (!values[k] || !/^[a-f0-9]{64}$/iu.test(values[k + '-sha256']))))
  throw Error('build-portable.mjs OUT ELECTRON_ZIP FFMPEG_SOURCE_ZIP [--cosy DIR [--cosy-sha256 HASH]] ' +
    '[--python DIR --python-inventory FILE [--python-sha256 HASH]] [--zip | --release | --check-release]')
if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Requires Windows x64')

const root = await realpath(new URL('..', import.meta.url))
const seven = process.env.SEVEN_ZIP || join(process.env.ProgramFiles, '7-Zip/7z.exe')
const git = (...args) => execFileSync('git', ['-C', root, ...args], { windowsHide: true, encoding: 'utf8' }).trim()
async function revision() {
  if (relative(root, await realpath(git('rev-parse', '--show-toplevel'))) || git('status', '--porcelain', '--untracked-files=normal'))
    throw Error('Build from a clean public Git checkout')
  return git('rev-parse', 'HEAD')
}
const sha = data => createHash('sha256').update(data).digest('hex')
async function digest(file) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(file)) hash.update(bytes)
  return hash.digest('hex')
}
function expect(actual, expected, name) {
  if (actual !== expected) throw Error('Unexpected or missing ' + name)
}

// Re-review these together on upgrades. Component hashes cover sorted *.sha256 lines, including licenses.
const ffmpeg = 'CueTori-ffmpeg-source-electron-44.9.1-2b68d2ba.zip'
const sourceHash = '1e9bafab7268571ca2ee6e2c250d656e0d920b30a582c577f3f6b269fa3ff99e'
const approved = {
  cosy: values['cosy-sha256']?.toLowerCase() ?? '58c482e7ac99c58844ea0958b5e524f4cc7561f38e4c549ee767a3ca56662377',
  python: values['python-sha256']?.toLowerCase() ?? '5c0a52895e8dc6ac4e35be22d47fd18e17d719c20c1e6e07499b691ba183d3d8',
}
const app = 'resources/app/'
const lines = entries => Array.from(entries, ([key, hash]) => hash + '  ' + key).sort().join('\n') + '\n'

async function checkDesktop(files) {
  const required = new Set([...supportFiles, 'desktop/main.mjs', 'desktop/rehearsal.mjs',
    'desktop/rehearsal-preload.cjs', 'desktop/rehearsalSpeech.mjs', 'contracts/rehearsal.mjs',
    'desktop/setupCheck.mjs', 'web/dist/index.html', 'web/dist/rehearsal.html', 'web/dist/playground.html',
    'tools/prepare-assets.mjs', 'configs/emotions.extended.example.json', 'LICENSE', 'NOTICE', 'THIRD_PARTY.md',
    'LICENSES/Apache-2.0.txt', 'LICENSES/blivedm-MIT.txt', 'LICENSES/cosyvoice.cpp-MIT.txt', 'LICENSES/Web-Licenses.txt'])
  for await (const { key } of runtimeSources(root)) required.add(key)
  const guidesAndLaunchers = ['README.zh-CN.md', 'README.en.md', 'Interactive-Test.cmd', 'Import-Model.cmd', 'Make-Voice.cmd', 'VTS.cmd', 'VTS.zh-CN.md']
  const runtime = [], modules = []
  for (const entry of files) {
    const [key] = entry
    if (!key.startsWith(app)) {
      if (key !== 'data/config.example.json' && !guidesAndLaunchers.includes(key)) runtime.push(entry)
      continue
    }
    const name = key.slice(app.length)
    if (name.startsWith('node_modules/')) modules.push(entry)
    else if (!required.delete(name) && !/^web\/dist\/assets\/[^/]+\.(?:css|js|svg)$/u.test(name))
      throw Error('Unexpected application file: ' + name)
  }
  if (required.size) throw Error('Missing application files: ' + [...required].join(', '))
  for (const key of guidesAndLaunchers) if (!files.has(key)) throw Error('Missing ' + key)
  expect(files.get('ffmpeg.dll'), '0b7b23d16bf1ef722fb3c132e1e5a9f0973db0c287630f96122acd6660dc8f27', 'ffmpeg.dll')
  expect(files.get('data/config.example.json'), portableConfigSha256, 'public configuration')
  expect(sha(lines(runtime)), '42b0d5b9083e6e834f308faa7d3e04d301e5390d73615450effdcab764442ea2', 'Electron files')
  expect(sha(lines(modules)), 'b0ad76148cfacc55c08eda6b8eb506ce5a05713d93bbf80fd5fbcb5feec6b49e', 'Node dependencies')
}

async function checkPages(top, files) {
  for (const page of ['index.html', 'rehearsal.html', 'playground.html']) {
    const html = await readFile(join(top, app, 'web/dist', page), 'utf8')
    const refs = [...html.matchAll(/\b(?:src|href)=["'](?:\.?\/)?(assets\/[^"'?#]+)["']/gu)]
    if (page !== 'index.html') {
      const script = /<script>([\s\S]+)<\/script>/u.exec(html)?.[1]
      if (!script || refs.length || !html.includes("script-src 'sha256-" + createHash('sha256').update(script).digest('base64') + "'"))
        throw Error('Invalid self-contained page ' + page)
    } else if (!refs.some(([, path]) => path.endsWith('.js'))) throw Error('No bundled script in ' + page)
    for (const [, path] of refs) if (!files.has(app + 'web/dist/' + path)) throw Error('Missing ' + path)
  }
}

async function checkInput(component, directory) {
  const entries = new Map()
  for await (const { key, file } of runtimeFiles(directory, 'input')) {
    const path = key.slice('input/'.length)
    // blivedm's models/ contains four protocol modules, not user assets. They
    // remain pinned by both the dependency inventory and the component hash.
    const protocol = component === 'python' &&
      /^\.venv\/Lib\/site-packages\/blivedm\/models\/(?:__init__|open_live|pb|web)\.py$/u.test(path)
    if ((!protocol && /(?:^|\/)(?:\.env[^/]*|config(?:\.[^/]*)?\.json|runtime|recordings|desktop-profile|rehearsal-profile|(?:operator-token|desktop-token|vts-token|vts(?:-profiles)?\.json)(?:[.-][^/]*)?|models|weights|voices|private|secrets|dependencies|live2d|__pycache__|[^/]*\.local\.[^/]*)(?:\/|$)/iu.test(path)) ||
        /\.(?:gguf|onnx|safetensors|pth|pt|ckpt|moc3|model3\.json|pngtuber\.json|png|jpe?g|webp|wav|mp[34]|flac|ogg|pcm|pem|key|log|jsonl|pyc|[cm]?js|tsx?|html?)$/iu.test(path))
      throw Error('Refusing to package: ' + path)
    let target
    if (component === 'cosy' && /^bin\/[^/]+\.(?:exe|dll)$/u.test(path)) target = 'build/cosy-native/' + path
    else if (component === 'cosy' && /^licenses\/[^/]+\.(?:md|txt)$/u.test(path)) target = 'LICENSES/cosy/' + basename(path)
    else if (component === 'python' && /^\.venv\/(?:Scripts|Lib)\//u.test(path)) target = path
    else throw Error('Unexpected ' + component + ' input: ' + path)
    entries.set(app + target, await digest(file))
  }
  expect(sha(lines(entries)), approved[component], component + ' input tree')
  if (component === 'python') {
    const inventory = JSON.parse(await readFile(values['python-inventory'], 'utf8'))
    const declared = Object.entries(inventory).map(([key, value]) => [app + key, value.sha256])
    expect(lines(declared), lines(entries), 'Python inventory')
    for (const path of ['Scripts/python312.dll', 'Scripts/LICENSE.txt', 'Lib/site-packages/_sounddevice_data/portaudio-binaries/libportaudio64bit.dll',
      'Lib/site-packages/_sounddevice_data/portaudio-binaries/LICENSE.txt'])
      if (!entries.has(app + '.venv/' + path)) throw Error('Missing ' + path)
  }
}

function archive(args, cwd) {
  execFileSync(seven, [...args, '-bd', '-bso0'], { cwd, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true })
}
async function verify(restore, expected, prefix = 'archive/CueTori/') {
  const pending = new Map(expected)
  for await (const { key, file } of runtimeFiles(restore, 'archive')) {
    if (!key.startsWith(prefix)) throw Error('Unexpected archive root: ' + key)
    const path = key.slice(prefix.length)
    expect(await digest(file), pending.get(path), path)
    pending.delete(path)
  }
  if (pending.size) throw Error('Archive missing: ' + [...pending.keys()].join(', '))
}

async function checkReleaseDirectory(dir, zip) {
  const entries = await readdir(dir, { withFileTypes: true })
  if (entries.length !== 3 || entries.some(e => !e.isFile() || ![zip, ffmpeg, 'SHA256SUMS.txt'].includes(e.name)))
    throw Error('Expected only the release ZIP, FFmpeg source and SHA256SUMS.txt')
}

const head = await revision()
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
expect(pkg.devDependencies.electron, '44.9.1', 'Electron version')
const version = portableVersion(pkg, JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8')))
const tag = 'v' + version
const bundle = 'CueTori-' + tag + '-win-x64.zip'
if (full) {
  expect(pkg.name, 'cuetori', 'package name')
  expect(pkg.productName, 'CueTori', 'product name')
  if (git('tag', '--list', tag)) expect(git('rev-parse', 'refs/tags/' + tag + '^{commit}'), head, tag)
}
const parent = await realpath(dirname(resolve(destination)))
const out = join(parent, basename(resolve(destination)))
const inputs = { desktop: electron }
for (const name of ['cosy', 'python']) if (values[name]) inputs[name] = values[name]
for (const dir of [root, ...Object.values(inputs)]) {
  const rel = relative(await realpath(dir), out)
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw Error('Output overlaps sources')
}
const existing = await lstat(out).catch(error => { if (error.code !== 'ENOENT') throw error })
if (checking) {
  if (!existing?.isDirectory()) throw Error('Expected an existing release directory, not a link')
  await checkReleaseDirectory(out, bundle)
} else if (existing) throw Error('Output already exists')
expect(await digest(source), sourceHash, ffmpeg)
for (const [name, input] of Object.entries(inputs)) if (name !== 'desktop') await checkInput(name, input)

const scratch = await mkdtemp(join(parent, '.cuetori-'))
const ready = checking ? out : join(scratch, 'ready')
const combined = join(scratch, 'combined')
const members = new Map()
const hashes = new Map()
const installed = new Set()
try {
  if (!checking) {
    await mkdir(ready)
    await copyFile(source, join(ready, ffmpeg), constants.COPYFILE_EXCL)
  }
  expect(await digest(join(ready, ffmpeg)), sourceHash, 'copied FFmpeg source')
  archive(['t', join(ready, ffmpeg)], scratch)
  hashes.set(ffmpeg, sourceHash)
  if (checking) {
    hashes.set(bundle, await digest(join(ready, bundle)))
    expect(await readFile(join(ready, 'SHA256SUMS.txt'), 'utf8'), lines(hashes), 'SHA256SUMS.txt')
  }

  // Both modes stage fresh components. Never use a ZIP's own manifests as the source of truth.
  async function pack(stage, name, format, files) {
    const filename = full ? bundle : 'CueTori-' + name + '-win-x64-' + head.slice(0, 7) + '.' + format
    const path = join(ready, filename)
    if (!checking) {
      archive(['a', '-t' + format, '-mx=7', '-mmt=4', '-mtm=off', '-mta=off', '-mtc=off', path, 'CueTori'], stage)
      hashes.set(filename, await digest(path))
    }
    if (full) {
      const listing = execFileSync(seven, ['l', '-tzip', '-slt', '-ba', '-sccUTF-8', path],
        { encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
      checkZipMembers(listing, files.keys())
    }
    const restore = join(scratch, 'check-' + name + '-' + format)
    await mkdir(restore)
    archive(['x', '-t' + format, '-o' + restore, path], scratch)
    await verify(restore, files)
  }

  for (const [name, input] of Object.entries(inputs)) {
    const stage = join(scratch, name)
    const args = [join(root, 'tools/stage-portable.mjs'), name, stage, input]
    if (name === 'python') args.push(values['python-inventory'])
    execFileSync(process.execPath, args, { stdio: 'inherit', windowsHide: true })
    const manifest = name + '.sha256'
    const text = await readFile(join(stage, 'CueTori', manifest), 'utf8')
    const files = new Map(text.trimEnd().split('\n').map(line => [line.slice(66), line.slice(0, 64)]))
    expect(lines(files), text, manifest)
    if (name === 'desktop') {
      const packaged = JSON.parse(await readFile(join(stage, 'CueTori', app, 'package.json'), 'utf8'))
      expect(packaged.version, version, 'packaged version')
      expect(packaged.revision, head, 'packaged revision')
      await checkDesktop(files)
      await checkPages(join(stage, 'CueTori'), files)
    } else expect(sha(text), approved[name], manifest)
    files.set(manifest, sha(text))
    for (const key of files.keys()) {
      if (installed.has(key.toLowerCase())) throw Error('Component collision: ' + key)
      installed.add(key.toLowerCase())
      if (full) {
        members.set(key, files.get(key))
        if (!checking) {
          const dest = join(combined, 'CueTori', key)
          await mkdir(dirname(dest), { recursive: true })
          await rename(join(stage, 'CueTori', key), dest)
        }
      }
    }
    if (!full) {
      for (const format of values.zip ? ['7z', 'zip'] : ['7z']) await pack(stage, name, format, files)
    }
  }
  if (full) await pack(combined, 'full', 'zip', members)
  const sums = lines(hashes)
  if (!checking) await writeFile(join(ready, 'SHA256SUMS.txt'), sums, { flag: 'wx' })
  if (full) await checkReleaseDirectory(ready, bundle)
  await verify(ready, new Map(hashes).set('SHA256SUMS.txt', sha(sums)), 'archive/')
  expect(await revision(), head, 'source revision')
  if (!checking) await rename(ready, out)
} finally {
  // Never remove user-specified paths, prior builds, or a replacement junction.
  if (dirname(scratch) !== parent || await realpath(scratch) !== scratch) throw Error('Temporary directory changed')
  await rm(scratch, { recursive: true, maxRetries: 3 })
}
console.log(JSON.stringify({
  version, revision: head, directory: out, mode: checking ? 'check' : full ? 'release' : 'components',
  files: installed.size, hashes: Object.fromEntries(hashes),
}))
