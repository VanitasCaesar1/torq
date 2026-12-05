import type { Plugin } from 'vite'

/**
 * The console's Content-Security-Policy has no `style-src 'unsafe-inline'`, so a `<style>` element made at run time is
 * refused. Sonner makes one for its own stylesheet when it loads, which left the toaster unstyled in a build: toasts
 * sat at the bottom of the page instead of the corner of the window. `src/styles/index.css` imports that stylesheet as
 * a file instead, and this turns off the injection, so the browser has nothing to refuse.
 */
export function sonnerCss(): Plugin {
  return {
    name: 'torq-sonner-css',
    apply: 'build',
    transform(code, id) {
      if (!/[\\/]sonner[\\/]dist[\\/]index\.m?js$/.test(id)) return null
      const head = 'function __insertCSS(code) {'
      if (!code.includes(head)) throw new Error('sonner changed: __insertCSS is gone, update plugins/sonner-css.ts')
      return { code: code.replace(head, `${head}\n  return`), map: null }
    },
  }
}
