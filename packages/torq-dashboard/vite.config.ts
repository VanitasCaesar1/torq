import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { retouche } from 'retouche-dev/vite'
import { defineConfig } from 'vite'
import { sonnerCss } from './plugins/sonner-css'
import { torqHtml } from './plugins/torq-html'

const root = fileURLToPath(new URL('.', import.meta.url))

// Retouche marks type overrides and nested corners while you work. It runs only in `bun run dev`, never in a build,
// and never when TORQ_RETOUCHE=off (CI, the screenshot tests).
const withRetouche = process.env.TORQ_RETOUCHE !== 'off'

export default defineConfig(({ command }) => ({
  // Dev servers that run at once in one checkout each need their own (scripts/e2e-lanes.ts).
  cacheDir: process.env.TORQ_VITE_CACHE ?? 'node_modules/.vite',
  plugins: [
    react(),
    tailwindcss(),
    torqHtml(root),
    sonnerCss(),
    ...(command === 'serve' && withRetouche ? [retouche()] : []),
  ],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: {
    outDir: 'dist',
    // The built files go under /static/ so _headers can mark them immutable, and so they never sit beside a route.
    assetsDir: 'static',
    manifest: true,
    sourcemap: false,
    // The font files are small; inlining them would put them behind the CSP's data: rule instead of img-src.
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 300,
  },
  server: { port: 5273, strictPort: true },
  preview: { port: 5274, strictPort: true },
}))
