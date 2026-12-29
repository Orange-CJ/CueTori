// @ts-check
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const scriptPath = realpathSync.native(fileURLToPath(import.meta.url))
const root = dirname(scriptPath)

// Build one self-contained document without reading Vite env files or copying web/public.
export async function rehearsalHtml(playground = false) {
  const result = await build({
    root,
    configFile: false, envDir: false, publicDir: false, logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      write: false, target: 'es2022',
      lib: { entry: playground ? 'src/playground/index.tsx' : 'src/rehearsal/index.tsx', name: 'CueToriOffline', formats: ['iife'] },
    },
  })
  const [bundle] = Array.isArray(result) ? result : [result]
  if (!('output' in bundle)) throw new Error('Missing offline output')
  const js = bundle.output.find(file => file.type === 'chunk')
  const css = bundle.output.find(file => file.type === 'asset' && file.fileName.endsWith('.css'))
  if (!js || css?.type !== 'asset' || bundle.output.length !== 2) throw new Error('Unexpected offline assets')
  const script = js.code.replaceAll(/<\/script/giu, '<\\/script').replaceAll('\r\n', '\n')
  const hash = createHash('sha256').update(script).digest('base64')
  const policy = `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CueTori · ${playground ? 'Interactive test' : '离线试播'}</title><style>${css.source}</style></head>
<body><div id="app"></div><script>${script}</script></body></html>`
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync.native(process.argv[1]) === scriptPath) {
  await mkdir(join(root, 'dist'), { recursive: true })
  await writeFile(join(root, 'dist/rehearsal.html'), await rehearsalHtml())
  await writeFile(join(root, 'dist/playground.html'), await rehearsalHtml(true))
  console.log('web/dist/rehearsal.html, web/dist/playground.html')
}
