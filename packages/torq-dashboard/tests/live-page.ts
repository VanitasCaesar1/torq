/**
 * The live page in a real browser on a real sim, for `scripts/sim-host-proof.ts`. It is no test of Playwright's: the
 * script brings the host, the session and the links, and looks at the sim itself afterwards.
 */
import { chromium, devices, type Browser, type BrowserType, type LaunchOptions, type Page } from '@playwright/test'
import { join } from 'node:path'

interface Spot {
  x: number
  y: number
}

export interface LivePageOptions {
  /** A link to drive, and one to watch. */
  drive: string
  watch: string
  /** What is tapped, as parts of the sim's screen, and what is typed after the last tap. */
  taps: Spot[]
  text: string
  /** Where the pictures of the page go. */
  folder: string
  browser?: BrowserType
  launch?: LaunchOptions
}

const WAIT = 20_000

/** Waits until the sim's screen is drawn, which has more than one colour. Returns how long it took. */
async function drawn(page: Page): Promise<number> {
  const since = performance.now()
  await page.waitForFunction(
    () => {
      const canvas = document.querySelector<HTMLCanvasElement>('.sim-screen canvas')
      if (canvas === null || canvas.width < 100) return false
      const small = new OffscreenCanvas(32, 64)
      const context = small.getContext('2d') as OffscreenCanvasRenderingContext2D
      context.drawImage(canvas, 0, 0, 32, 64)
      const { data } = context.getImageData(0, 0, 32, 64)
      const colours = new Set<number>()
      for (let at = 0; at < data.length; at += 4)
        if (data[at + 3] === 255)
          colours.add(((data[at] ?? 0) << 16) | ((data[at + 1] ?? 0) << 8) | (data[at + 2] ?? 0))
      return colours.size > 3
    },
    undefined,
    { timeout: WAIT, polling: 50 },
  )
  return Math.round(performance.now() - since)
}

const title = (page: Page, text: string): Promise<void> =>
  page.getByRole('heading', { name: text }).first().waitFor({ timeout: WAIT })

/** Plays the first video of a session's report, which the gate serves in a sandbox. Says what went wrong. */
export async function playReport(options: {
  url: string
  folder: string
  browser?: BrowserType
  launch?: LaunchOptions
}): Promise<string[]> {
  const problems: string[] = []
  const browser = await (options.browser ?? chromium).launch(options.launch)
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    page.on('console', (message) => {
      if (message.type() === 'error') problems.push(`the report: ${message.text()}`)
    })
    page.on('pageerror', (error) => problems.push(`the report: ${error.message}`))
    await page.goto(options.url)
    const played = await page
      .locator('video')
      .first()
      .evaluate(
        (video: HTMLVideoElement, wait) =>
          new Promise<string>((done) => {
            const say = (): void =>
              done(video.currentTime > 0 && video.videoWidth > 0 ? '' : `it stands at ${video.currentTime} s`)
            video.addEventListener('timeupdate', () => video.currentTime > 0.2 && say())
            video.addEventListener('error', () => done(`${video.error?.message}`))
            setTimeout(say, wait)
            video.play().catch((error: Error) => done(error.message))
          }),
        WAIT,
      )
    if (played !== '') problems.push(`the report's video does not play: ${played}`)
    // The screenshot's own stylesheet is refused by the policy, so what went wrong is taken before it.
    const found = [...problems]
    await page.screenshot({ path: join(options.folder, 'page-report.png') })
    return found
  } finally {
    await browser.close()
  }
}

/** Someone who drives through the page with a keyboard, a mouse and a clipboard of their own. */
export interface Typist {
  page: Page
  /** Takes over, when the page does not drive yet. */
  takeOver: () => Promise<void>
  handBack: () => Promise<void>
  tap: (spot: Spot) => Promise<void>
  /** One key after another, `ms` apart. A new line is Enter. */
  type: (text: string, ms: number) => Promise<void>
  /** Copies the text in the browser, and presses its shortcut to paste. */
  paste: (text: string) => Promise<void>
  close: () => Promise<void>
}

export async function openTypist(options: { drive: string; launch?: LaunchOptions }): Promise<Typist> {
  const browser: Browser = await chromium.launch(options.launch)
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const page = await context.newPage()
    await page.goto(options.drive)
    await drawn(page)
    return {
      page,
      async takeOver() {
        await page.getByRole('button', { name: 'Take over' }).click()
        await title(page, 'You are driving')
        // The button ignores presses for a moment after it changed.
        await page.waitForTimeout(700)
      },
      async handBack() {
        await page.getByRole('button', { name: 'Hand back' }).click()
        await title(page, 'Nobody is driving')
        await page.waitForTimeout(700)
      },
      async tap(spot) {
        const box = await page.locator('.sim-screen').boundingBox()
        if (box === null) throw new Error('the page shows no screen')
        await page.mouse.click(box.x + spot.x * box.width, box.y + spot.y * box.height)
      },
      type: (text, ms) => page.keyboard.type(text, { delay: ms }),
      async paste(text) {
        await page.evaluate((value) => navigator.clipboard.writeText(value), text)
        await page.keyboard.press('Control+V')
      },
      close: () => browser.close(),
    }
  } catch (error) {
    await browser.close()
    throw error
  }
}

export async function useLivePage(options: LivePageOptions): Promise<{ got: string; problems: string[] }> {
  const { folder, taps, text } = options
  const problems: string[] = []
  // Playwright adds a stylesheet of its own for a screenshot, which the policy refuses.
  let shooting = false
  const shoot = async (page: Page, name: string): Promise<void> => {
    shooting = true
    await page.screenshot({ path: join(folder, name) })
    shooting = false
  }
  const browser = await (options.browser ?? chromium).launch(options.launch)
  const open = async (link: string, who: string, phone: boolean): Promise<Page> => {
    const context = await browser.newContext(
      phone ? { ...devices['Pixel 7'] } : { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 },
    )
    const page = await context.newPage()
    // What the page's own policy refuses is told here too.
    page.on('console', (message) => {
      if (message.type() === 'error' && !shooting) problems.push(`${who}: ${message.text()}`)
    })
    page.on('pageerror', (error) => problems.push(`${who}: ${error.message}`))
    await page.goto(link)
    return page
  }
  try {
    const page = await open(options.drive, 'the page that drives', false)
    const first = await drawn(page)
    if (new URL(page.url()).hash !== '') problems.push('the secret stays in the address')
    if (!(await page.evaluate(() => 'VideoDecoder' in window))) problems.push('this browser has no decoder')
    await page.getByRole('button', { name: 'Take over' }).click()
    await title(page, 'You are driving')
    const screen = page.locator('.sim-screen')
    for (const spot of taps) {
      const box = await screen.boundingBox()
      if (box === null) throw new Error('the page shows no screen')
      await page.mouse.click(box.x + spot.x * box.width, box.y + spot.y * box.height)
      // Android's keyboard takes a moment to come up.
      await page.waitForTimeout(1500)
    }
    await page.keyboard.type(text)
    await page.waitForTimeout(1000)
    await shoot(page, 'page-driving.png')

    const watching = await open(options.watch, 'the page that watches', true)
    const late = await drawn(watching)
    if ((await watching.getByRole('button', { name: 'Take over' }).count()) > 0)
      problems.push('a watcher can take over')
    await shoot(watching, 'page-watching.png')

    await page.getByRole('button', { name: 'Hand back' }).click()
    await title(page, 'Nobody is driving')
    return { got: `first picture after ${first} ms, for a late phone ${late} ms`, problems }
  } finally {
    await browser.close()
  }
}
