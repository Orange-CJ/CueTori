// @ts-check
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'vite'

const root = fileURLToPath(new URL('.', import.meta.url))

// Build one self-contained document without reading Vite env files or copying web/public.
export async function rehearsalHtml() {
  const result = await build({
    root,
    configFile: false, envDir: false, publicDir: false, logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      write: false, target: 'es2022',
      lib: { entry: 'src/rehearsal/index.tsx', name: 'CueToriRehearsal', formats: ['iife'] },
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
<title>CueTori · 离线试播</title><style>${css.source}</style></head>
<body><div id="app"></div><script>${script}</script></body></html>`
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await mkdir(join(root, 'dist'), { recursive: true })
  await writeFile(join(root, 'dist/rehearsal.html'), await rehearsalHtml())
  console.log('web/dist/rehearsal.html')
}
