// Pictures of the mock-up. PLAYWRIGHT_DIR=<folder with playwright in node_modules> node shoot.mjs <out dir> [state ...]
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const { webkit } = createRequire(join(process.env.PLAYWRIGHT_DIR ?? process.cwd(), 'x.js'))('@playwright/test')
const [out, ...states] = process.argv.slice(2)
const browser = await webkit.launch()
for (const shot of states) {
  // <state>[:dark][:phone][:sheet]
  const [state, ...flags] = shot.split(':')
  const phone = flags.includes('phone')
  const page = await browser.newPage({
    viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    deviceScaleFactor: phone ? 2 : 1.5,
  })
  page.on('pageerror', (error) => console.error(shot, String(error)))
  const file = pathToFileURL(join(import.meta.dirname, 'live.html')).href
  await page.goto(
    `${file}?state=${state}${flags.includes('dark') ? '&theme=dark' : ''}${flags.includes('sheet') ? '&sheet=1' : ''}`,
  )
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(400)
  await page.screenshot({ path: join(out, `${shot.replaceAll(':', '-')}.png`) })
  await page.close()
}
await browser.close()
