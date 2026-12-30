import { mkdtemp, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pluginApiVersion } from '../contracts/plugin'
import { validateConfig } from '../server/config'
import { parseOptions } from '../server/config-source.mjs'
import { loadPluginSettings } from '../server/plugins/config'

async function check() {
  const args = parseOptions(process.argv.slice(2), ['--plugins-config', '--python'], ['--with-builtin-plugins'])
  const file = args.get('--plugins-config')
  if (!file) throw new Error('Expected --plugins-config FILE [--with-builtin-plugins] [--python PATH]')
  const includeBuiltins = args.has('--with-builtin-plugins')
  // Match main.ts without loading config.local.json or changing this process's cwd.
  const path = resolve(import.meta.dirname, '..', file)
  const python = args.get('--python') ?? (await validateConfig({ port: 8787 })).python
  // The normal loader can migrate old opt-outs. Never point it at an operator's runtime.
  const runtime = await mkdtemp(join(tmpdir(), 'cuetori-preflight-'))
  try {
    const { definitions, preferences } = await loadPluginSettings(path, runtime, { includeBuiltins, python, count() {} })
    const plugins = definitions.map(({ id, granted, tools, admin }) => ({
      id, granted, tools: tools?.map(tool => tool.name), adminActions: admin?.actions,
    }))
    const { errors } = preferences
    console.log(JSON.stringify({
      check: 'configuration-only', apiVersion: pluginApiVersion, includeBuiltins, plugins, errors,
    }, null, 2))
    if (errors.length) process.exitCode = 1
  } finally {
    await rmdir(runtime)
  }
}

check().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
