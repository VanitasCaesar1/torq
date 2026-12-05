// Renders every mockup screen with Playwright WebKit (never Chrome or Chromium) and saves lossless WebP.
//   node shoot.mjs               all screens, light and dark
//   node shoot.mjs release raise only these screens
// Output (in ./shots): <screen>-<light|dark>-1280.webp (full page; the dialog screens at window size), -375.webp (viewport), -375-full.webp (full page)
// Each screenshot is taken as a PNG, converted with `cwebp -lossless`, and the PNG is deleted. Needs cwebp (brew install webp).
import { createServer } from 'node:http'
import { readFile, mkdir, rm } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Playwright is pinned in this folder's package.json (bun install). PLAYWRIGHT_DIR points at another install, if set.
const { webkit } = await (process.env.PLAYWRIGHT_DIR
  ? import(pathToFileURL(join(process.env.PLAYWRIGHT_DIR, 'node_modules/playwright/index.mjs')).href)
  : import('playwright'))
const CWEBP = process.env.CWEBP ?? (existsSync('/opt/homebrew/bin/cwebp') ? '/opt/homebrew/bin/cwebp' : 'cwebp')

const here = dirname(fileURLToPath(import.meta.url))
const screens = JSON.parse(readFileSync(join(here, 'screens.json'), 'utf8'))
const only = process.argv.slice(2)
const list = only.length ? screens.filter((s) => only.includes(s)) : screens
// Dialog pages sit under a scrim the height of the window, so they are shot at the window size.
const dialogs = new Set([
  'raise',
  'pause',
  'unpause',
  'stop',
  'reenable',
  'rollback',
  'erase',
  'announcement-publish',
  'settings-token-created',
  'shortcuts',
  'phone-menu',
  'release-actions-sheet',
])
// Some screens exist at one width only: the shortcuts overlay and the account menu have no phone form (touch has no keyboard, and the
// top bar's links are in the phone menu), and the phone menu sheet has no desktop form.
const desktopOnly = new Set(['shortcuts', 'account-menu'])
// The Actions… screens are the phone ActionBar's: the bar shows under 640 px only.
const phoneOnly = new Set(['phone-menu', 'release-actions', 'release-actions-sheet'])
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml' }

// A tiny static server, so fonts and images load the same way they would on a site.
const server = createServer(async (req, res) => {
  const path = join(here, decodeURIComponent(new URL(req.url, 'http://x').pathname))
  if (!path.startsWith(here) || !existsSync(path)) return res.writeHead(404).end()
  res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(await readFile(path))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`
await mkdir(join(here, 'shots'), { recursive: true })

// Screenshot as PNG, convert to lossless WebP (three at a time), delete the PNG.
const pending = new Set()
const toWebp = (png) => {
  const task = new Promise((resolve, reject) => {
    execFile(CWEBP, ['-lossless', '-quiet', png, '-o', png.replace(/\.png$/, '.webp')], (err) => (err ? reject(err) : resolve()))
  }).then(() => rm(png))
  pending.add(task)
  task.finally(() => pending.delete(task))
  return task
}
// WebP is at most 16,383 px a side. A page taller than that at 2x (only the kit is) is shot at 1x instead.
const WEBP_MAX = 16383
const snap = async (page, name, opts) => {
  const png = join(here, 'shots', `${name}.png`)
  let scale = 'device'
  const h = opts?.fullPage ? await page.evaluate(() => document.documentElement.scrollHeight) : page.viewportSize().height
  if (h * 2 > WEBP_MAX) scale = 'css'
  if (h > WEBP_MAX) throw new Error(`${name} is ${h} px tall, over the WebP limit`)
  await page.screenshot({ path: png, animations: 'disabled', scale, ...opts })
  toWebp(png)
  while (pending.size >= 3) await Promise.race(pending)
}

const browser = await webkit.launch()
const settle = async (page) => {
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(150)
}
for (const theme of ['light', 'dark']) {
  const q = theme === 'dark' ? '?theme=dark' : ''
  // Desktop, 1,280 × 900, full page
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, locale: 'en-GB', timezoneId: 'UTC' })
    const page = await ctx.newPage()
    for (const s of list.filter((x) => !phoneOnly.has(x))) {
      await page.goto(`${base}/${s}.html${q}`)
      await settle(page)
      await snap(page, `${s}-${theme}-1280`, { fullPage: !dialogs.has(s) })
    }
    // The ruled column and its sparks only appear from 1,328 px, so the overview gets one wider shot.
    if (list.includes('projects')) {
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto(`${base}/projects.html${q}`)
      await settle(page)
      await snap(page, `projects-${theme}-1440`, { fullPage: true })
    }
    await ctx.close()
  }
  // Phone, 375 × 667: viewport shot, then the full page (the viewport grows to the page so fixed bars sit at its foot)
  {
    const ctx = await browser.newContext({ viewport: { width: 375, height: 667 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-GB', timezoneId: 'UTC' })
    const page = await ctx.newPage()
    for (const s of list.filter((x) => !desktopOnly.has(x))) {
      await page.setViewportSize({ width: 375, height: 667 })
      await page.goto(`${base}/${s}.html${q}`)
      await settle(page)
      await snap(page, `${s}-${theme}-375`)
      const h = await page.evaluate(() => Math.max(document.documentElement.scrollHeight, 667))
      await page.setViewportSize({ width: 375, height: h })
      await settle(page)
      await snap(page, `${s}-${theme}-375-full`)
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      if (overflow > 0) console.warn(`${s} (${theme}): ${overflow}px of sideways overflow at 375 px`)
    }
    await ctx.close()
  }
  console.log(`rendered ${theme}`)
}
await browser.close()
await Promise.all(pending)
server.close()
