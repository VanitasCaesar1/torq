import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page, type Route } from '@playwright/test'

// The live page of a sim host, against tests/sim-gate.ts: the design's nine states in both themes at phone and desktop
// width, with axe on each, and what a person does with the keyboard and the pointer.
const SHOTS = process.env.TORQ_SIM_SHOTS
const themes = ['light', 'dark'] as const

const STATES: { name: string; id: string; title: string; viewport?: { width: number; height: number } }[] = [
  { name: 'agent', id: 'agnt', title: 'The agent is driving' },
  { name: 'you', id: 'drvr', title: 'You are driving' },
  { name: 'checking', id: 'chck', title: 'Checking the update' },
  { name: 'watching', id: 'wtch', title: 'The agent is driving' },
  { name: 'back', id: 'back', title: 'The agent is driving' },
  { name: 'lost', id: 'lost', title: 'Connection lost' },
  { name: 'starting', id: 'strt', title: 'The sim is starting' },
  { name: 'ended', id: 'endd', title: 'This session has ended' },
  { name: 'link-ended', id: 'link', title: 'This link has ended' },
  { name: 'long-result', id: 'brkn', title: 'The agent is driving' },
  { name: 'landscape', id: 'wide', title: 'The agent is driving' },
  { name: 'sideways', id: 'agnt', title: 'The agent is driving', viewport: { width: 844, height: 390 } },
]

/** Everything the policy refused or the page threw. */
function watched(page: Page): string[] {
  const problems: string[] = []
  page.on('pageerror', (error) => problems.push(error.message))
  page.on('console', (message) => {
    // A refused upgrade and a used link are what some tests are about.
    // `interactive-widget` is for Chrome and Firefox. WebKit on Linux says that it does not know it, and goes on.
    if (
      message.type() === 'error' &&
      !/WebSocket|status of (401|409|502|503)|Load failed|network connection|server unexpectedly|Blocked by Web Inspector|"interactive-widget" not recognized/.test(
        message.text(),
      )
    )
      problems.push(message.text())
  })
  return problems
}

const heading = (page: Page, name: string) => page.getByRole('heading', { level: 1, name })
const drawn = (page: Page) => expect(page.locator('canvas.sim-canvas[data-drawn]')).toBeVisible()
const received = async (page: Page, id: string): Promise<{ t: string; [key: string]: unknown }[]> =>
  ((await (await page.request.get('/_test/received')).json()) as { received: Record<string, never[]> }).received[id] ??
  []

/** A picture for whoever reviews the change, when TORQ_SIM_SHOTS names a folder. */
async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS === undefined) return
  mkdirSync(SHOTS, { recursive: true })
  // The sheet and the small pictures come a moment after the press.
  await page.waitForTimeout(600)
  await page.screenshot({ path: join(SHOTS, `${name}.png`), caret: 'initial' })
}

const onPhone = (): boolean => test.info().project.name.includes('phone')

const connections = async (page: Page, id: string): Promise<number> =>
  ((await (await page.request.get('/_test/received')).json()) as { connections: Record<string, number> }).connections[
    id
  ] ?? 0

const tell = async (page: Page, message: object): Promise<void> => {
  await page.request.post('/_test/say', { data: message })
}

const away = async (page: Page, on: boolean): Promise<void> => {
  await page.request.get(`/_test/away?on=${on ? 1 : 0}`)
}

async function drive(page: Page, id = 'drvr'): Promise<void> {
  await open(page, id, 'The agent is driving')
  await drawn(page)
  await page.getByRole('button', { name: 'Take over' }).click()
  await expect(heading(page, 'You are driving')).toBeVisible()
  // The button has just changed what it does, and ignores presses for a moment.
  await page.waitForTimeout(650)
}

/** On a phone the facts and the buttons of the session are in a sheet. */
async function details(page: Page): Promise<void> {
  if (onPhone()) await page.getByRole('button', { name: /Update and log/ }).click()
}

async function open(page: Page, id: string, title: string): Promise<void> {
  await page.goto(`/s/${id}#w.secret`)
  await expect(heading(page, title)).toBeVisible()
}

test.beforeEach(async ({ request }) => {
  await request.get('/_test/reset')
})

for (const state of STATES)
  for (const theme of themes)
    test(`${state.name}, ${theme}: shows, keeps the policy and has no axe violations`, async ({ page }, info) => {
      const problems = watched(page)
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      if (state.viewport !== undefined) await page.setViewportSize(state.viewport)
      await page.goto(`/s/${state.id}#w.secret`)
      if (state.name === 'you') await page.getByRole('button', { name: 'Take over' }).click()
      await expect(heading(page, state.title)).toBeVisible()
      // The secret leaves the address bar at once.
      expect(new URL(page.url()).hash).toBe('')
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      if (!['starting', 'ended', 'link-ended'].includes(state.name)) await drawn(page)
      // Before the screenshot and axe, which add styles of their own that the policy refuses.
      const own = [...problems]
      if (SHOTS !== undefined) {
        mkdirSync(SHOTS, { recursive: true })
        // The small pictures of the tape come a moment after the screen.
        await page.waitForTimeout(600)
        const size = info.project.name.replace('sim-', '')
        await page.screenshot({ path: join(SHOTS, `${state.name}-${size}-${theme}.png`), caret: 'initial' })
      }
      const axe = await new AxeBuilder({ page }).analyze()
      expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([])
      const sideways = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
      expect(sideways).toBe(false)
      expect(own).toEqual([])
    })

/** Presses Tab until the focus is on what is asked for. */
async function tabTo(page: Page, name: RegExp): Promise<void> {
  for (let presses = 0; presses < 30; presses++) {
    // WebKit on a Mac moves between buttons with Alt and Tab.
    await page.keyboard.press(page.context().browser()?.browserType().name() === 'webkit' ? 'Alt+Tab' : 'Tab')
    const label = await page.evaluate(
      () => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? '',
    )
    if (name.test(label.trim())) return
  }
  throw new Error(`nothing named ${String(name)} got the focus`)
}

test('take over, type and hand back with the keyboard alone', async ({ page }) => {
  await open(page, 'drvr', 'The agent is driving')
  await drawn(page)
  await tabTo(page, /^Take over$/)
  await page.keyboard.press('Enter')
  await expect(heading(page, 'You are driving')).toBeVisible()
  await expect(page).toHaveTitle('You are driving · Tidewater')
  // The focus stays on the button, which now hands back.
  await expect(page.getByRole('button', { name: 'Hand back' })).toBeFocused()
  await tabTo(page, /Keys go to it/)
  await page.keyboard.press('a')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('button', { name: 'Hand back' })).toBeFocused()
  await page.waitForTimeout(650)
  await page.keyboard.press('Enter')
  await expect(heading(page, 'Nobody is driving')).toBeVisible()
  expect(await received(page, 'drvr')).toEqual([
    { t: 'take' },
    { t: 'text', text: 'a' },
    { t: 'key', key: 'enter' },
    { t: 'key', key: 'tab' },
    { t: 'give' },
  ])
})

test('the pointer and the wheel reach the sim only while driving', async ({ page }) => {
  await open(page, 'drvr', 'The agent is driving')
  await drawn(page)
  const screen = page.locator('.sim-screen')
  await screen.click()
  expect(await received(page, 'drvr')).toEqual([])
  await page.getByRole('button', { name: 'Take over' }).click()
  await expect(heading(page, 'You are driving')).toBeVisible()
  const box = (await screen.boundingBox()) as { x: number; y: number; width: number; height: number }
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 4, { steps: 3 })
  await page.mouse.up()
  await expect
    .poll(async () => (await received(page, 'drvr')).map((m) => m.phase ?? m.t).join())
    .toMatch(/^take,down,(move,)+up$/)
  // A phone's emulation has no wheel.
  if (!test.info().project.name.includes('phone')) {
    await page.mouse.wheel(0, 200)
    await expect.poll(async () => (await received(page, 'drvr')).at(-1)).toMatchObject({ t: 'scroll', dy: 2 })
  }
})

test('a tap shows as a ring that does not grow with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await open(page, 'agnt', 'The agent is driving')
  await drawn(page)
  await page.request.post('/_test/say', { data: { t: 'touch', x: 0.5, y: 0.5, by: 'agent' } })
  const ring = page.locator('.sim-ring.agent')
  await expect(ring).toBeAttached()
  expect(await ring.evaluate((element) => getComputedStyle(element).animationName)).toBe('none')
  await expect(ring).toHaveCount(0)
})

test('a narrow window keeps the facts in a sheet that closes with Escape and by a swipe', async ({ page }, info) => {
  test.skip(!info.project.name.includes('phone'), 'a phone screen')
  await open(page, 'agnt', 'The agent is driving')
  const opener = page.getByRole('button', { name: /Update and log/ })
  const sheet = page.getByRole('dialog', { name: 'Update and log' })
  await opener.focus()
  await page.keyboard.press('Enter')
  await expect(sheet.getByRole('heading', { name: 'Healthy' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()
  await expect(opener).toBeFocused()
  await opener.click()
  await expect(sheet).toBeVisible()
  // It has arrived before it is dragged.
  await page.waitForTimeout(400)
  const handle = (await sheet.locator('.handle').boundingBox()) as { x: number; y: number; width: number }
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 12)
  await page.mouse.down()
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 420, { steps: 6 })
  await page.mouse.up()
  await expect(sheet).toBeHidden()
})

test('the log is filtered, and a watcher gets none', async ({ page }, info) => {
  test.skip(info.project.name.includes('phone'), 'in the sheet on a phone')
  await open(page, 'agnt', 'The agent is driving')
  await page.getByRole('searchbox', { name: 'Find in the log' }).fill('slow')
  await expect(page.getByRole('log').locator('div')).toHaveCount(1)
  await page.getByRole('searchbox').fill('nothing like this')
  await expect(page.getByText('No line has “nothing like this”.')).toBeVisible()
  await open(page, 'wtch', 'The agent is driving')
  await expect(page.getByRole('log')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Take over' })).toHaveCount(0)
})

test('without a decoder it shows one picture a second, and control still works', async ({ page }) => {
  await page.addInitScript(() => Reflect.deleteProperty(window, 'VideoDecoder'))
  let pictures = 0
  page.on('request', (request) => request.url().endsWith('/picture') && pictures++)
  await open(page, 'drvr', 'The agent is driving')
  await drawn(page)
  await expect.poll(() => pictures, { timeout: 4000 }).toBeGreaterThan(1)
  await page.getByRole('button', { name: 'Take over' }).click()
  await expect(heading(page, 'You are driving')).toBeVisible()
  if (!test.info().project.name.includes('phone'))
    await expect(page.getByText('This browser shows one picture a second')).toBeVisible()
})

test('a lost connection is tried again, at once when asked', async ({ page }) => {
  await open(page, 'lost', 'Connection lost')
  await expect(page.getByText(/Last picture, \d+ seconds? ago/)).toBeVisible()
  const count = async () =>
    ((await (await page.request.get('/_test/received')).json()) as { connections: Record<string, number> }).connections
      .lost ?? 0
  await expect.poll(count).toBeGreaterThan(1)
  const before = await count()
  await page.getByRole('button', { name: 'Try now' }).click()
  await expect.poll(count, { timeout: 900 }).toBeGreaterThan(before)
})

test('a full host and an ended session say so, and the report opens', async ({ page }) => {
  await open(page, 'full', '10 people are watching already')
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible()
  await open(page, 'endd', 'This session has ended')
  await expect(page.getByText('It ran for 14 minutes, and the update was healthy.')).toBeVisible()
  // An ended session is not connected to again.
  await page.waitForTimeout(500)
  const counts = (await (await page.request.get('/_test/received')).json()) as { connections: Record<string, number> }
  expect(counts.connections.endd).toBe(1)
  await page.getByRole('button', { name: 'Open the report' }).click()
  await page.waitForURL('**/v1/health')
})

test('an ended session without a report offers none', async ({ page }) => {
  await open(page, 'shrt', 'Nobody is driving')
  const endedAt = new Date().toISOString()
  const session = { id: 'shrt', state: 'ended', kind: 'check', app: { name: 'Tidewater' }, endedBy: 'stopped' }
  const rest = { result: null, createdAt: endedAt, endedAt, evidenceUntil: endedAt, watchers: 0, report: false }
  await tell(page, { t: 'session', session: { ...session, ...rest } })
  await expect(heading(page, 'This session has ended')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Open the report' })).toHaveCount(0)
  await expect(page.getByText('The report is kept until')).toHaveCount(0)
})

test('the time left shows near the end, and a stop can be taken back for 5 seconds', async ({ page }) => {
  await page.clock.install()
  await open(page, 'shrt', 'Nobody is driving')
  if (!onPhone()) await expect(page.getByText(/^Ends in \d minutes?$/)).toBeVisible()
  await details(page)
  const button = page.getByRole('button', { name: /^(Stop( the sim)?|Undo)$/ })
  const said = page.getByRole('status').filter({ hasText: 'Stopping in 5 seconds' })
  await button.click()
  await expect(said).toBeInViewport({ ratio: 1 })
  await expect(button).toHaveText('Undo')
  // The second press of a double press does not undo.
  await button.click()
  await expect(button).toHaveText('Undo')
  await shot(page, onPhone() ? 'stopping-phone' : 'stopping-desktop')
  await page.clock.runFor(700)
  await button.click()
  await expect(said).toHaveCount(0)
  await page.clock.runFor(6000)
  expect(await received(page, 'shrt')).toEqual([])
  await button.click()
  await page.clock.runFor(4000)
  expect(await received(page, 'shrt')).toEqual([])
  await page.clock.runFor(1500)
  await expect.poll(() => received(page, 'shrt')).toEqual(['stop'])
})

test('a stop that waits is sent as the page is left, and dropped when the session ends first', async ({ page }) => {
  await page.clock.install()
  await open(page, 'shrt', 'Nobody is driving')
  await details(page)
  const stop = page.getByRole('button', { name: /^Stop( the sim)?$/ })
  await stop.click()
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
  await expect.poll(() => received(page, 'shrt')).toEqual(['stop'])
  await page.request.get('/_test/reset')
  await page.clock.runFor(700)
  await stop.click()
  if (onPhone()) {
    // With the sheet shut the Undo stays in reach.
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: 'Undo stop' })).toBeVisible()
  }
  const endedAt = new Date().toISOString()
  const session = { id: 'shrt', state: 'ended', kind: 'check', app: { name: 'Tidewater' }, endedBy: 'stopped' }
  await tell(page, {
    t: 'session',
    session: { ...session, result: null, createdAt: endedAt, endedAt, evidenceUntil: endedAt, watchers: 0 },
  })
  await expect(heading(page, 'This session has ended')).toBeFocused()
  await page.clock.runFor(6000)
  expect(await received(page, 'shrt')).toEqual([])
})

test('a link to watch is copied', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { write: () => Promise.resolve() } })
  })
  await open(page, 'agnt', 'The agent is driving')
  await details(page)
  await page.getByRole('button', { name: /^Share a link/ }).click()
  await expect(page.getByRole('button', { name: 'Link copied' })).toBeVisible()
})

test('a link that cannot be copied is shown where it can be used, in the sheet on a phone', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { write: () => Promise.reject(new Error('no')) } })
  })
  await open(page, 'agnt', 'The agent is driving')
  await details(page)
  await page.getByRole('button', { name: /^Share a link/ }).click()
  const box = page.getByRole('textbox', { name: 'Copy this link' })
  await expect(box).toHaveValue(/#w\.shared$/)
  // Something in front of it would take the click.
  await box.click({ timeout: 3000 })
  await expect(box).toBeFocused()
  if (onPhone()) await expect(page.getByRole('dialog').getByRole('textbox', { name: 'Copy this link' })).toBeVisible()
  await shot(page, onPhone() ? 'link-phone' : 'link-desktop')
  await page.getByRole('button', { name: 'Done' }).click()
  await expect(box).toHaveCount(0)
})

const SIZES = [
  [844, 390],
  [667, 375],
  [640, 400],
  [320, 568],
  [1280, 500],
  [1280, 800],
] as const

for (const [id, shape] of [
  ['drvr', 'upright'],
  ['wide', 'on its side'],
] as const)
  test(`a sim ${shape} is wholly in sight at every size, in the picture's own shape`, async ({ page }) => {
    await drive(page, id)
    for (const [width, height] of SIZES) {
      await page.setViewportSize({ width, height })
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const screen = document.querySelector('.sim-screen') as HTMLElement
              const canvas = document.querySelector('canvas.sim-canvas') as HTMLCanvasElement
              const box = screen.getBoundingClientRect()
              const inside =
                box.left >= 0 && box.top >= 0 && box.right <= innerWidth + 0.5 && box.bottom <= innerHeight + 0.5
              // Well inside the round corners, nothing lies over it.
              const reached = [
                [box.left + 30, box.top + 30],
                [box.right - 30, box.top + 30],
                [box.left + 30, box.bottom - 30],
                [box.right - 30, box.bottom - 30],
              ].every(([x, y]) => screen.contains(document.elementFromPoint(x as number, y as number)))
              const shape = Math.abs(box.width / box.height - canvas.width / canvas.height) < 0.01
              return { inside, reached, shape, big: Math.min(box.width, box.height) > 90 }
            }),
          { message: `${width} by ${height}` },
        )
        .toEqual({ inside: true, reached: true, shape: true, big: true })
      await expect(page.locator('.sim-tape')).toBeVisible({ visible: height > 500 })
      if (width === 844) await shot(page, `sideways-driving-${shape === 'upright' ? 'upright' : 'landscape'}`)
      if (width === 1280 && height === 800 && id === 'wide' && !onPhone()) await shot(page, 'landscape-desktop')
    }
  })

test('pasted, composed and long text reaches the sim, and so does a delete', async ({ page }) => {
  await drive(page)
  const field = page.locator('textarea.sim-typing')
  await field.focus()
  await page.keyboard.insertText('hello@example.com')
  await page.keyboard.insertText('a'.repeat(400))
  await field.evaluate((element: HTMLTextAreaElement) => {
    element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    element.value = ' नमस'
    element.dispatchEvent(new InputEvent('input', { isComposing: true, bubbles: true }))
    element.value = ' नमस्ते'
    element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    // Safari sends the Enter that ends a composition after its end. It belongs to the input method, not to the sim.
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true }))
    element.value = ' two\nlines'
    element.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste', bubbles: true }))
    // A phone's keyboard names no key: the field is what changes.
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Unidentified', bubbles: true }))
    element.value = ''
    element.dispatchEvent(new InputEvent('input', { inputType: 'deleteContentBackward', bubbles: true }))
  })
  await expect
    .poll(async () => (await received(page, 'drvr')).slice(1).map((m) => (m.text as string | undefined) ?? m.key))
    .toEqual(['hello@example.com', 'a'.repeat(300), 'a'.repeat(100), 'नमस्ते', 'two\nlines', 'backspace'])
})

test('a touch screen has a Keyboard button, and a tap on the sim raises no keyboard', async ({ page }) => {
  await drive(page)
  const button = page.getByRole('button', { name: 'Keyboard' })
  const field = page.locator('textarea.sim-typing')
  await expect(page.locator('meta[name=viewport]')).toHaveAttribute('content', /interactive-widget=resizes-content/)
  if (!onPhone()) return expect(button).toHaveCount(0)
  await page.locator('.sim-screen').tap()
  await expect(field).not.toBeFocused()
  const size = (await button.boundingBox()) as { width: number; height: number }
  expect(Math.min(size.width, size.height)).toBeGreaterThanOrEqual(44)
  await shot(page, 'keyboard-button-phone')
  await button.tap()
  await expect(field).toBeFocused()
  // A keyboard that covers the page, as on iOS.
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => 420 })
    window.visualViewport?.dispatchEvent(new Event('resize'))
  })
  await expect(page.locator('.sim-page')).toHaveCSS('height', '420px')
  await expect(page.locator('.sim-tape')).toBeHidden()
  await field.blur()
  await expect(page.locator('.sim-tape')).toBeVisible()
})

test('the focus on the sim says how to leave it', async ({ page }) => {
  await drive(page)
  const hint = page.getByText('Press Escape to leave the sim')
  await expect(hint).toBeHidden()
  await page.locator('textarea.sim-typing').focus()
  if (onPhone()) await expect(hint).toBeHidden()
  else await expect(hint).toBeVisible()
})

test('a double press or a held Enter takes over once, and does not hand back', async ({ page }) => {
  await open(page, 'drvr', 'The agent is driving')
  const button = page.locator('[data-control]')
  await button.click()
  await expect(button).toHaveText('Hand back')
  await button.click()
  await page.waitForTimeout(200)
  expect(await received(page, 'drvr')).toEqual([{ t: 'take' }])
  await page.waitForTimeout(500)
  await button.focus()
  // The second and later downs of a key that is down are repeats.
  await page.keyboard.down('Enter')
  await expect(button).toHaveText('Take over')
  await page.waitForTimeout(700)
  await page.keyboard.down('Enter')
  await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await page.waitForTimeout(200)
  expect(await received(page, 'drvr')).toEqual([{ t: 'take' }, { t: 'give' }])
})

test('a short loss of the connection keeps the keyboard on the sim', async ({ page }) => {
  await drive(page)
  const field = page.locator('textarea.sim-typing')
  await field.focus()
  await page.keyboard.type('ab')
  await away(page, true)
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))
  await expect(heading(page, 'Connection lost')).toBeVisible()
  await expect(page.locator('[data-control]')).toHaveAttribute('aria-disabled', 'true')
  await expect(page.locator('[data-control]')).toHaveText('Hand back')
  await expect(field).toBeFocused()
  await away(page, false)
  await page.getByRole('button', { name: 'Try now' }).dispatchEvent('click')
  await expect(heading(page, 'You are driving')).toBeVisible()
  await expect(field).toBeFocused()
  await page.keyboard.type('cd')
  await expect.poll(async () => (await received(page, 'drvr')).map((m) => m.text ?? m.t).join()).toBe('take,a,b,c,d')
})

for (const [how, answer] of [
  ['a 502', (route: Route) => route.fulfill({ status: 502, body: 'away' })],
  ['no answer', (route: Route) => route.abort()],
] as const)
  test(`a link whose first request gets ${how} is not ended, and is tried again`, async ({ page }) => {
    let asked = 0
    await page.route('**/v1/enter', (route) => (++asked === 1 || asked === 2 ? answer(route) : route.continue()))
    await page.goto('/s/agnt#w.secret')
    await expect(heading(page, 'Connection lost')).toBeVisible()
    await expect(heading(page, 'The agent is driving')).toBeVisible()
    expect(asked).toBe(3)
  })

test('a full host that answers 409 keeps its page', async ({ page }) => {
  await page.route('**/v1/enter', (route) => route.fulfill({ status: 409, body: '{}' }))
  await page.goto('/s/agnt#w.secret')
  await expect(heading(page, '10 people are watching already')).toBeVisible()
  await page.waitForTimeout(500)
  expect(await connections(page, 'agnt')).toBe(0)
  await expect(page).toHaveTitle('10 people are watching already')
})

test('a new link opened in the same tab is used, and leaves the address', async ({ page }) => {
  await page.goto('/s/link#w.used')
  await expect(heading(page, 'This link has ended')).toBeFocused()
  await expect(page).toHaveTitle('This link has ended')
  const asked = page.waitForRequest('**/v1/enter')
  await page.evaluate(() => (location.hash = 'w.another'))
  expect((await asked).postDataJSON()).toEqual({ session: 'link', secret: 'w.another' })
  await expect.poll(() => new URL(page.url()).hash).toBe('')
})

/** A decoder that reports an error at its first picture: `times` of them, over the whole page. */
const broken = (page: Page, times: number) =>
  page.addInitScript((count) => {
    let left = count
    const Real = window.VideoDecoder
    window.VideoDecoder = class extends Real {
      report: (error: DOMException) => void
      constructor(init: VideoDecoderInit) {
        super(init)
        this.report = init.error
      }
      override decode(chunk: EncodedVideoChunk): void {
        if (left-- > 0) queueMicrotask(() => this.report(new DOMException('broken')))
        else super.decode(chunk)
      }
    }
  }, times)

test('after one decoder error it connects again, and the picture comes', async ({ page }) => {
  await broken(page, 1)
  await open(page, 'agnt', 'The agent is driving')
  await drawn(page)
  expect(await connections(page, 'agnt')).toBe(2)
})

test('after a second decoder error it shows one picture a second', async ({ page }) => {
  await broken(page, 1000)
  let pictures = 0
  page.on('request', (request) => request.url().endsWith('/picture') && pictures++)
  await open(page, 'agnt', 'The agent is driving')
  await drawn(page)
  await expect.poll(() => pictures, { timeout: 4000 }).toBeGreaterThan(1)
  expect(await connections(page, 'agnt')).toBe(2)
})

test('a browser without a decoder asks for no video', async ({ page }) => {
  await page.addInitScript(() => Reflect.deleteProperty(window, 'VideoDecoder'))
  const socket = page.waitForEvent('websocket')
  await open(page, 'agnt', 'The agent is driving')
  expect((await socket).url()).toContain('pictures=0')
})

test('a computer that slept connects again', async ({ page }) => {
  await page.clock.install()
  await open(page, 'agnt', 'The agent is driving')
  await page.clock.runFor(30_000)
  expect(await connections(page, 'agnt')).toBe(1)
  await page.clock.fastForward(20_000)
  await expect.poll(() => connections(page, 'agnt')).toBe(2)
})

test('a gate that says nothing is given up after 10 seconds', async ({ page }) => {
  await page.clock.install()
  await page.goto('/s/mute#w.secret')
  await expect.poll(() => connections(page, 'mute')).toBe(1)
  await page.clock.runFor(9000)
  expect(await connections(page, 'mute')).toBe(1)
  await page.clock.runFor(2000)
  await expect.poll(() => connections(page, 'mute')).toBe(2)
})

test('the network going and coming is heard at once, and the age counts from the loss', async ({ page }) => {
  await page.clock.install()
  await open(page, 'agnt', 'The agent is driving')
  await drawn(page)
  await page.clock.runFor(60_000)
  await away(page, true)
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))
  await expect(heading(page, 'Connection lost')).toBeVisible()
  await expect(page.getByText(/^Last picture, [0-2] seconds? ago$/)).toBeVisible()
  // Well into the waits of 4 and 5 seconds.
  for (let waits = 0; waits < 4; waits++) {
    await page.clock.runFor(2000)
    await page.waitForTimeout(100)
  }
  // With the clock stopped, no wait of its own can connect.
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 100)
  const before = await connections(page, 'agnt')
  await away(page, false)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(heading(page, 'The agent is driving')).toBeVisible()
  expect(await connections(page, 'agnt')).toBe(before + 1)
})

test('a driver whose connection goes silent is told within 13 seconds', async ({ page }) => {
  await page.clock.install()
  await open(page, 'agnt', 'The agent is driving')
  await tell(page, { t: 'control', by: 'person', you: true, stopping: false })
  await expect(heading(page, 'You are driving')).toBeVisible()
  await page.request.get('/_test/silent')
  await page.clock.runFor(10_000)
  await expect(heading(page, 'You are driving')).toBeVisible()
  await page.clock.runFor(4000)
  await expect(heading(page, 'Connection lost')).toBeVisible()
})

test('a watcher whose connection goes silent is told within 36 seconds, and not before 30', async ({ page }) => {
  await page.clock.install()
  await open(page, 'agnt', 'The agent is driving')
  await page.request.get('/_test/silent')
  await page.clock.runFor(30_000)
  await expect(heading(page, 'The agent is driving')).toBeVisible()
  await page.clock.runFor(7000)
  await expect(heading(page, 'Connection lost')).toBeVisible()
})

test('control that ended for idleness says so, on a phone too', async ({ page }) => {
  await drive(page)
  const text = 'The person did nothing for 2 minutes'
  await tell(page, { t: 'mark', mark: { n: 99, at: 140_000, kind: 'control', text, tone: null } })
  await tell(page, { t: 'control', by: 'nobody', you: false, stopping: false })
  await expect(
    page.getByText('You did nothing for 2 minutes, so the sim is free again.').filter({ visible: true }),
  ).toBeVisible()
})

test('a refused press says why', async ({ page }) => {
  await open(page, 'agnt', 'The agent is driving')
  await tell(page, { t: 'refused', what: 'take', why: 'someone_drives' })
  await expect(page.getByRole('status').filter({ hasText: 'Someone else is driving.' })).toBeVisible()
})

test('text that did not reach the sim is told', async ({ page }) => {
  await drive(page)
  await tell(page, { t: 'refused', what: 'text', why: 'too_much' })
  await expect(page.getByRole('status').filter({ hasText: 'The sim got only the first part.' })).toBeVisible()
})

test('a watcher sees no Share and no Stop', async ({ page }) => {
  await open(page, 'wtch', 'The agent is driving')
  await details(page)
  await expect(page.getByRole('heading', { name: 'Healthy' })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Share a link/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Stop/ })).toHaveCount(0)
  await expect(page.locator('.sim-screen')).toHaveAttribute('role', 'img')
})

test('Running names the update only when it runs, and a new result is told', async ({ page }) => {
  await open(page, 'brkn', 'The agent is driving')
  if (onPhone()) await expect(page.getByRole('status').filter({ hasText: 'The app was broken' })).toBeAttached()
  await details(page)
  const facts = page.locator(onPhone() ? '.sim-sheet dl' : '.sim-facts dl')
  await expect(facts.locator('div', { hasText: 'Running' })).toHaveText('RunningThe code in the build')
  await expect(facts.locator('div', { hasText: /^Update/ })).toHaveText('Update01KD3VQ8')
  await expect(page.getByRole('status').getByRole('heading', { name: /broken before/ })).toBeVisible()
  await open(page, 'strt', 'The sim is starting')
  await details(page)
  await expect(facts.locator('div', { hasText: 'Running' })).toHaveCount(0)
})

for (const width of [375, 320])
  test(`a long result leaves the app's name and the button whole at ${width} px`, async ({ page }) => {
    test.skip(!onPhone(), 'a phone screen')
    await page.setViewportSize({ width, height: 700 })
    await open(page, 'brkn', 'The agent is driving')
    const button = page.getByRole('button', { name: /Update and log/ })
    await expect(button).toHaveText('Broken before')
    const box = (await button.boundingBox()) as { x: number; width: number }
    expect(box.x + box.width).toBeLessThanOrEqual(width)
    const name = (await page.locator('.sim-header .where strong').boundingBox()) as { width: number }
    expect(name.width).toBeGreaterThan(40)
    await shot(page, `broken-before-phone-${width}`)
  })

test('the pointer is held to the sim, and lifts when the browser takes it away', async ({ page }) => {
  await drive(page)
  const screen = page.locator('.sim-screen')
  await expect(screen).toHaveCSS('touch-action', 'none')
  const box = (await screen.boundingBox()) as { x: number; y: number; width: number; height: number }
  const middle = [box.x + box.width / 2, box.y + box.height / 2] as const
  const phases = async (): Promise<string> => (await received(page, 'drvr')).map((m) => m.phase ?? m.t).join()
  await screen.evaluate((element) => {
    element.addEventListener('pointerdown', (event) => (element.dataset.id = String((event as PointerEvent).pointerId)))
  })
  // Let go outside the sim: the capture brings it here.
  await page.mouse.move(...middle)
  await page.mouse.down()
  await page.mouse.move(2, 2, { steps: 3 })
  await page.mouse.up()
  await expect.poll(phases).toMatch(/^take,down,(move,)+up$/)
  for (const type of ['pointercancel', 'lostpointercapture']) {
    await page.request.get('/_test/reset')
    await page.mouse.move(...middle)
    await page.mouse.down()
    await screen.evaluate((element, name) => {
      const pointerId = Number(element.dataset.id)
      element.dispatchEvent(new PointerEvent(name, { pointerId, bubbles: true }))
    }, type)
    await expect.poll(phases, { message: type }).toBe('down,up')
    await page.mouse.up()
  }
})

test('a finger that was down when control was lost is forgotten', async ({ page }) => {
  await drive(page)
  const box = (await page.locator('.sim-screen').boundingBox()) as {
    x: number
    y: number
    width: number
    height: number
  }
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await tell(page, { t: 'control', by: 'nobody', you: false, stopping: false })
  await expect(heading(page, 'Nobody is driving')).toBeVisible()
  await tell(page, { t: 'control', by: 'person', you: true, stopping: false })
  await expect(heading(page, 'You are driving')).toBeVisible()
  await page.mouse.up()
  await page.mouse.down()
  await page.mouse.up()
  await expect
    .poll(async () => (await received(page, 'drvr')).map((m) => `${String(m.phase ?? m.t)}${m.id ?? ''}`).join())
    .toBe('take,down0,down0,up0')
})

test('a pinch on a trackpad scrolls nothing on the sim', async ({ page }) => {
  await drive(page)
  await page.locator('.sim-screen').evaluate((element) => {
    const box = element.getBoundingClientRect()
    const at = { clientX: box.x + 20, clientY: box.y + 20, deltaY: 200, bubbles: true, cancelable: true }
    element.dispatchEvent(new WheelEvent('wheel', { ...at, ctrlKey: true }))
    element.dispatchEvent(new WheelEvent('wheel', { ...at, deltaY: 100 }))
  })
  await expect.poll(async () => (await received(page, 'drvr')).slice(1)).toMatchObject([{ t: 'scroll', dy: 1 }])
})

test('the marks of the tape are one tab stop, with the arrows between them', async ({ page }) => {
  await open(page, 'agnt', 'The agent is driving')
  const marks = page.locator('.sim-tape li button')
  await expect(page.locator('.sim-tape li button[tabindex="0"]')).toHaveCount(1)
  await expect(marks.last()).toHaveAttribute('tabindex', '0')
  await marks.last().focus()
  await page.keyboard.press('ArrowLeft')
  await expect(marks.nth((await marks.count()) - 2)).toBeFocused()
  await page.keyboard.press('Home')
  await expect(marks.first()).toBeFocused()
  await expect(marks.first()).toHaveAttribute('tabindex', '0')
  await page.keyboard.press('ArrowRight')
  await expect(marks.nth(1)).toBeFocused()
})

test('a small picture is kept at each mark', async ({ page }) => {
  await page.addInitScript(() => {
    const draw = CanvasRenderingContext2D.prototype.drawImage
    CanvasRenderingContext2D.prototype.drawImage = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
      if ((args[0] as Element).className === 'sim-canvas')
        document.body.dataset.kept = String(Number(document.body.dataset.kept ?? 0) + 1)
      return (draw as (...given: unknown[]) => void).apply(this, args)
    } as typeof draw
  })
  await open(page, 'agnt', 'The agent is driving')
  await drawn(page)
  const kept = async (): Promise<number> => Number((await page.locator('body').getAttribute('data-kept')) ?? 0)
  const before = await kept()
  await tell(page, { t: 'mark', mark: { n: 99, at: 140_000, kind: 'agent', text: 'press "Spots"', tone: null } })
  await expect.poll(kept, { timeout: 3000 }).toBe(before + 1)
})
