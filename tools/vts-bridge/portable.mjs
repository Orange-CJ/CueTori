// Use the packaged Electron runtime and the desktop's data directory. No system Node or npm.
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { portableDataDir } from '../../server/config-source.mjs'

const command = process.argv[2]
if (!portableDataDir) throw Error('Run VTS.cmd from the extracted CueTori folder.')
if (command !== 'pair' && command !== 'inspect' && command !== 'check') {
  console.error('Usage: VTS.cmd pair|inspect [--vts-port PORT] [--runtime-dir DIR] or VTS.cmd check --source NAME [--sender NAME] [--port PORT]')
  process.exitCode = 1
} else {
  const file = command === 'pair' ? 'main.ts' : command === 'inspect' ? 'inspect.ts' : 'check-spout.ts'
  const entry = new URL(file, import.meta.url)
  const args = process.argv.slice(3)
  if (command !== 'check' && !args.some(arg => /^--runtime-dir(?:=|$)/u.test(arg))) {
    args.push('--runtime-dir', join(portableDataDir, 'runtime'))
  }
  if (command === 'pair') args.unshift('--pair')
  process.argv = [process.execPath, fileURLToPath(entry), ...args]
  await import(entry.href)
}
