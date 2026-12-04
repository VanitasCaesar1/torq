import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'

const HASH_PLACEHOLDER = '__THEME_SCRIPT_HASH__'

/**
 * What the console needs from its HTML and its headers, in one plugin:
 *  - inlines theme-init.js into index.html (replacing `<!-- theme-script -->`), so the theme is applied before the
 *    first paint;
 *  - writes _headers with the Content-Security-Policy hash of that exact script;
 *  - preloads the two fonts the first screen uses (Inter 400 and 500).
 */
export function torqHtml(root: string): Plugin {
  const script = readFileSync(join(root, 'theme-init.js'), 'utf8').trim()
  const hash = `sha256-${createHash('sha256').update(script).digest('base64')}`
  return {
    name: 'torq-html',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        let out = html.replace('<!-- theme-script -->', `<script>${script}</script>`)
        // `bun run dev` loads Retouche's instrument before React (src/main.dev.tsx); a build never does.
        if (ctx.server && process.env.TORQ_RETOUCHE !== 'off') out = out.replace('/src/main.tsx', '/src/main.dev.tsx')
        const tags: { tag: string; attrs: Record<string, string | boolean>; injectTo: 'head' }[] = []
        for (const name of Object.keys(ctx.bundle ?? {})) {
          if (/inter-latin-(400|500)-normal-[\w-]+\.woff2$/.test(name)) {
            tags.push({
              tag: 'link',
              attrs: { rel: 'preload', as: 'font', type: 'font/woff2', crossorigin: '', href: `/${name}` },
              injectTo: 'head',
            })
          }
        }
        return { html: out, tags }
      },
    },
    generateBundle() {
      const template = readFileSync(join(root, '_headers'), 'utf8')
      if (!template.includes(HASH_PLACEHOLDER)) this.error('_headers has no __THEME_SCRIPT_HASH__ placeholder')
      this.emitFile({ type: 'asset', fileName: '_headers', source: template.replace(HASH_PLACEHOLDER, hash) })
    },
  }
}
