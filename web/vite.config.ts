import { defineConfig } from 'vite'
import { rehearsalHtml } from './rehearsalPage.mjs'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [react(), tailwindcss(), {
    name: 'cuetori-offline-rehearsal',
    apply: 'build',
    async generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'rehearsal.html', source: await rehearsalHtml() })
      this.emitFile({ type: 'asset', fileName: 'playground.html', source: await rehearsalHtml(true) })
    },
  }],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    fs: { allow: ['.', '../contracts'] },
    proxy: {
      '/ws': { target: 'ws://127.0.0.1:8787', ws: true, changeOrigin: true },
      '/session': 'http://127.0.0.1:8787',
      '/health': 'http://127.0.0.1:8787',
      '/stage-config': 'http://127.0.0.1:8787',
      '/stage-ready': 'http://127.0.0.1:8787',
      '/demo': 'http://127.0.0.1:8787',
      '/plugins': 'http://127.0.0.1:8787',
      '/metrics': 'http://127.0.0.1:8787',
      '/models': 'http://127.0.0.1:8787',
      '/live2d/': 'http://127.0.0.1:8787',
    },
  },
  build: {
    target: 'es2022',
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'pixi', test: /node_modules[\\/](pixi\.js|@pixi)[\\/]/, priority: 30 },
            { name: 'react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 20 },
            { name: 'icons', test: /node_modules[\\/]lucide-react[\\/]/, priority: 10 },
          ],
        },
      },
    },
  },
})
