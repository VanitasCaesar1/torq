// The live page of a sim host (docs/designs/sim-host.md, "The live page"): a second build beside the console, into
// dist-sim/. The gate serves it with a policy that allows no inline script or style.
import { createHash } from 'node:crypto'
import { readFileSync, renameSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const root = fileURLToPath(new URL('.', import.meta.url))
const out = fileURLToPath(new URL('./dist-sim', import.meta.url))

/** The theme script is a file of its own here, and the page is served as the index. */
function simHtml(): Plugin {
  const script = readFileSync(`${root}theme-init.js`, 'utf8')
  const name = `assets/theme-${createHash('sha256').update(script).digest('hex').slice(0, 8)}.js`
  return {
    name: 'torq-sim-html',
    apply: 'build',
    transformIndexHtml: (html) => html.replace('<!-- theme-script -->', `<script src="/${name}"></script>`),
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: name, source: script })
    },
    writeBundle() {
      renameSync(`${out}/sim.html`, `${out}/index.html`)
    },
  }
}

export default defineConfig({
  base: '/',
  publicDir: false,
  plugins: [react(), tailwindcss(), simHtml()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: {
    outDir: 'dist-sim',
    assetsDir: 'assets',
    emptyOutDir: true,
    sourcemap: false,
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    rollupOptions: { input: fileURLToPath(new URL('./sim.html', import.meta.url)) },
  },
})
