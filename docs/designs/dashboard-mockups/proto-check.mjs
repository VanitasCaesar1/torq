// Walks the clickable prototype (prototype.html) through T1 to T12 in WebKit, never Chrome, and fails unless every assertion under
// "Checks" in docs/designs/dashboard.md ("The clickable prototype") holds:
//   A1  every running animation changes only transform and opacity (getAnimations()), and under reduced motion only opacity
//   A2  each enter and exit has its token's duration, and each exit is 70% of its enter (within 1 ms); a drag-to-close lasts
//       max(80, min(182, 4.5 x remaining / speed)) ms
//   A3  at 375 px the sheet's confirm button box equals the ActionBar button's box, within 1 px, for D1 and D2
//   A4  every element marked data-stable has the same box before and after the skeleton swap
//   A5  after T8 focus is on the h1, and after T6 it is on the opener
//   A6  a tap on the ActionBar within --tap-guard of its button changing (T8, T11) does nothing and shows no press
//   A7  the toast lasts 8 s with its action and 4 s without
// It runs 375 and 1,280 px, light and dark, with and without reduced motion (8 runs, two at a time). The walk uses latency=900 so
// the in-flight state can be inspected; one extra pass per run uses fail=pause for T8f.
//   node proto-check.mjs                   all eight runs
//   node proto-check.mjs 375 dark          only runs whose name has these words (375, 1280, light, dark, motion, reduced)
//   node proto-check.mjs --serial          one run at a time
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Playwright is pinned in this folder's package.json (bun install). PLAYWRIGHT_DIR points at another install, if set.
const { webkit } = await (process.env.PLAYWRIGHT_DIR
  ? import(pathToFileURL(join(process.env.PLAYWRIGHT_DIR, 'node_modules/playwright/index.mjs')).href)
  : import('playwright'))

const here = dirname(fileURLToPath(import.meta.url))
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml' }
const server = createServer(async (req, res) => {
  const path = join(here, decodeURIComponent(new URL(req.url, 'http://x').pathname))
  if (!path.startsWith(here) || !existsSync(path)) return res.writeHead(404).end()
  res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(await readFile(path))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

/* ---------- Runs ---------- */
const args = process.argv.slice(2)
const serial = args.includes('--serial')
const words = args.filter((a) => !a.startsWith('--'))
const RUNS = []
for (const w of [375, 1280]) for (const theme of ['light', 'dark']) for (const rm of [false, true]) RUNS.push({ w, theme, rm, name: `${w} ${theme} ${rm ? 'reduced' : 'motion'}` })
const runs = RUNS.filter((r) => words.every((x) => r.name.includes(x)))

/* ---------- The recorder: every animation that runs, with what it changes ---------- */
const recorder = () => {
  window.__rec = []
  const seen = new WeakSet()
  const SKIP = new Set(['offset', 'easing', 'composite', 'computedOffset'])
  const grab = () => {
    for (const a of document.getAnimations()) {
      if (seen.has(a)) continue
      seen.add(a)
      const e = a.effect
      let props = []
      let kfEasing = ''
      try {
        const kf = e.getKeyframes()
        props = [...new Set(kf.flatMap((k) => Object.keys(k).filter((p) => !SKIP.has(p))))]
        kfEasing = kf[0]?.easing ?? ''
      } catch {}
      const t = e.getComputedTiming()
      const tg = e.target
      window.__rec.push({
        kind: a.constructor.name,
        name: a.animationName ?? a.transitionProperty ?? '',
        id: a.id,
        props,
        duration: t.duration,
        endTime: t.endTime,
        easing: a.animationName ? kfEasing : e.getTiming().easing,
        target: tg ? (typeof tg.className === 'string' ? tg.className : tg.tagName) : '',
        pseudo: e.pseudoElement ?? '',
      })
    }
  }
  const tick = () => {
    grab()
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  for (const ev of ['animationstart', 'transitionrun', 'transitionstart']) document.addEventListener(ev, grab, true)
}

/* ---------- Assertions ---------- */
// Node has no DOMMatrix: read a computed transform by hand.
const mA = (tr) => (tr === 'none' ? 1 : parseFloat(tr.match(/\(([^,)]+)/)[1]))
const mY = (tr) => (tr === 'none' ? 0 : parseFloat(tr.replace(/.*\(|\)/g, '').split(',')[5]))
const close = (a, b, tol) => Math.abs(a - b) <= tol
const boxEq = (a, b, tol = 1) => a && b && close(a.x, b.x, tol) && close(a.y, b.y, tol) && close(a.w, b.w, tol) && close(a.h, b.h, tol)
const fmt = (b) => (b ? `${b.x.toFixed(1)},${b.y.toFixed(1)} ${b.w.toFixed(1)}x${b.h.toFixed(1)}` : 'none')

async function runOne(browser, cfg) {
  const phone = cfg.w === 375
  const res = { name: cfg.name, checks: {}, fails: [], n: 0 }
  const ok = (id, cond, label, detail = '') => {
    res.n++
    res.checks[id] ??= { pass: 0, fail: 0 }
    if (cond) res.checks[id].pass++
    else {
      res.checks[id].fail++
      res.fails.push(`${id}: ${label}${detail ? ` (${detail})` : ''}`)
    }
  }
  const ctx = await browser.newContext({
    viewport: { width: cfg.w, height: phone ? 667 : 900 },
    deviceScaleFactor: 1,
    isMobile: phone,
    hasTouch: phone,
    reducedMotion: cfg.rm ? 'reduce' : 'no-preference',
    locale: 'en-GB',
    timezoneId: 'UTC',
  })
  await ctx.addInitScript(recorder)
  const page = await ctx.newPage()
  page.on('pageerror', (e) => ok('run', false, `page error: ${e.message}`))
  page.on('console', (m) => m.type() === 'error' && ok('run', false, `console error: ${m.text()}`))
  const allRec = []
  const url = (q = '', hash = '#/inbox') => `${base}/prototype.html?${cfg.theme === 'dark' ? 'theme=dark&' : ''}${q}${hash}`

  /* helpers bound to the page */
  const wf = (fn, arg, timeout = 8000) => page.waitForFunction(fn, arg, { timeout, polling: 'raf' })
  const rect = (sel) =>
    page.evaluate((s) => {
      const e = [...document.querySelectorAll(s)].find((x) => x.getClientRects().length)
      if (!e) return null
      const r = e.getBoundingClientRect()
      return { x: r.x, y: r.y, w: r.width, h: r.height }
    }, sel)
  const text = (sel) => page.evaluate((s) => [...document.querySelectorAll(s)].filter((x) => x.getClientRects().length).map((x) => x.textContent.trim().replace(/\s+/g, ' ')), sel)
  const exists = (sel) => page.evaluate((s) => [...document.querySelectorAll(s)].some((x) => x.getClientRects().length), sel)
  const tokens = await (async () => {
    await page.goto(url())
    return page.evaluate(() => {
      const cs = getComputedStyle(document.documentElement)
      const g = (n) => cs.getPropertyValue(n).trim()
      const ms = (n) => parseFloat(g(n))
      return {
        fast: ms('--dur-fast'), base: ms('--dur-base'), slow: ms('--dur-slow'), fastX: ms('--dur-fast-exit'), baseX: ms('--dur-base-exit'), slowX: ms('--dur-slow-exit'),
        enter: g('--ease-enter'), exit: g('--ease-exit'), fade: g('--ease-fade'),
        guard: ms('--tap-guard'), life: ms('--toast-life'), lifeA: ms('--toast-life-action'), skel: ms('--skeleton-delay'),
      }
    })
  })()
  const norm = (s) => s.replace(/\s+/g, '').replace('ease-out', 'cubic-bezier(0,0,0.58,1)')
  const route = () => page.evaluate(() => document.body.dataset.route)
  const settle = () => wf(() => !document.documentElement.dataset.vt)
  const tap = async (x, y) => (phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y))
  const press = async (sel) => {
    const r = await rect(sel)
    if (!r) throw new Error(`nothing to press: ${sel}`)
    await tap(r.x + r.w / 2, r.y + r.h / 2)
  }
  const layerUp = async (id) => {
    await wf((i) => {
      const s = document.querySelector(`.scrim[data-layer=${i}]`)
      return s && !s.dataset.state && s.getAnimations({ subtree: true }).every((a) => a.playState === 'finished' || a.effect.getComputedTiming().endTime === Infinity)
    }, id)
    if (phone) await wf(() => document.body.classList.contains('p-seated'))
  }
  const layerGone = (id) => wf((i) => !document.querySelector(`.scrim[data-layer=${i}]`), id)
  const active = () => page.evaluate(() => ({ tag: document.activeElement?.tagName, text: document.activeElement?.textContent?.trim().slice(0, 40), cls: document.activeElement?.className, act: document.activeElement?.dataset?.act }))
  const openerSel = phone ? '.p-bar > .btn' : '[data-view=release] .actions [data-act=pause]'
  const openD1 = async () => {
    await press(openerSel)
    await layerUp('d1')
  }
  const stable = () =>
    page.evaluate(() => {
      const r = (e) => {
        const b = e.getBoundingClientRect()
        return { x: b.x + scrollX, y: b.y + scrollY, w: b.width, h: b.height }
      }
      const skel = [...document.querySelectorAll('.p-skel [data-stable]')].filter((e) => e.getClientRects().length).map(r)
      const wrap = [...document.querySelectorAll('.p-content > [data-when]')].find((e) => e.getClientRects().length)
      const cont = wrap ? [...wrap.querySelectorAll('[data-stable]')].filter((e) => e.getClientRects().length).map(r) : []
      return { skel, cont }
    })
  const drag = async (handle, steps, dt, holdMs = 0) => {
    await page.mouse.move(handle.x, handle.y)
    await page.mouse.down()
    let y = handle.y
    for (const s of steps) {
      y += s
      await page.mouse.move(handle.x, y)
      await page.waitForTimeout(dt)
    }
    if (holdMs) await page.waitForTimeout(holdMs)
    return y
  }

  /* T1  Opens the prototype: S1 */
  await page.goto(url('latency=900'))
  await wf(() => document.body.dataset.route === 'S1')
  ok('walk', (await route()) === 'S1', 'T1 opens on S1')
  ok('walk', (await text('.irow')).length === 8, 'T1 lists eight open items')
  if (phone) {
    ok('walk', !(await exists('.p-bar')), 'T1 (375) no ActionBar on the list')
    ok('walk', !(await exists('.irow.sel')), 'T1 (375) no row selected, the list alone')
  } else {
    ok('walk', await exists('.irow.sel[data-n="12"]'), 'T1 (1280) #12 is selected on load')
    ok('walk', (await text('.detail:not([hidden]) h2')).some((t) => t.includes('Failure rate above threshold')), 'T1 (1280) the detail pane shows #12')
  }

  /* T2  Clicks a row (1,280) or taps row #12 (375) */
  if (!phone) {
    await press('.irow[data-n="7"]')
    ok('walk', await page.evaluate(() => document.querySelector('.irow[data-n="7"]').classList.contains('sel')), 'T2 the row takes the selected fill at once')
    await wf(() => document.body.dataset.route === 'S2' && !document.documentElement.dataset.vt)
    ok('walk', (await text('.detail:not([hidden]) .l0')).some((t) => t.includes('#7')), 'T2 the detail pane swaps')
    const dis = await rect('.detail:not([hidden]) .head-actions [aria-disabled=true]')
    await page.mouse.move(dis.x + dis.w / 2, dis.y + dis.h / 2)
    await wf(() => document.querySelector('.p-tip'))
    ok('walk', (await text('.p-tip'))[0] === 'Already acknowledged.', 'tooltips on disabled buttons are live')
    await page.mouse.move(640, 700)
  }
  await press('.irow[data-n="12"]')
  await wf(() => document.body.dataset.route === 'S2' && !document.documentElement.dataset.vt)
  ok('walk', (await route()) === 'S2' && (await page.evaluate(() => location.hash)) === '#/inbox/my-app/12', 'T2 opens alert #12 (S2)')
  if (phone) {
    ok('walk', !(await exists('.ilist')), 'T2 (375) S2 is a screen of its own')
    ok('walk', (await text('.p-bar > .btn'))[0] === 'Pause rollout…', 'T2 (375) Pause rollout… is in the ActionBar')
  }

  /* T3  Chooses the release id in the release block: L, then S3 */
  await press('.detail:not([hidden]) .rel-block a.rid')
  await wf(() => document.body.dataset.route === 'L', undefined, 3000).catch(() => {})
  ok('walk', (await route()) === 'L', 'T3 the first visit shows the skeleton (L)')
  ok('walk', await page.evaluate(() => document.querySelector('.p-region').getAttribute('aria-busy') === 'true'), 'T3 the region is aria-busy while loading')
  await wf(() => document.querySelector('.p-region').dataset.phase === 'swap' || document.querySelector('.p-region').dataset.phase === 'done')
  // Boxes before the swap are read from the skeleton layer, and after it from the content layer, in one grid cell.
  const before = await stable()
  await wf(() => document.querySelector('.p-region').dataset.phase === 'done')
  const after = await stable()
  const sk = before.skel.length ? before.skel : after.skel
  ok('A4', sk.length > 0 && sk.length === after.cont.length, 'data-stable elements pair up', `${sk.length} in the skeleton, ${after.cont.length} in the content`)
  sk.forEach((b, i) => ok('A4', boxEq(b, after.cont[i], 1), `data-stable #${i} keeps its box across the swap`, `${fmt(b)} vs ${fmt(after.cont[i])}`))
  ok('walk', (await route()) === 'S3', 'T3 then S3')
  await settle()

  /* The `…` menu opens and closes; its items do nothing */
  const moreSel = phone ? '.p-bar [data-menu]' : '[data-view=release] .actions [data-menu]'
  await press(moreSel)
  await wf(() => document.querySelector('.p-menu'))
  ok('walk', (await text('.p-menu .menu-item')).join('|') === (phone ? 'Stop release…|Raise rollout…|Roll back…|Copy release id' : 'Raise rollout…|Roll back…|Copy release id'), 'the … menu lists the rest of the actions')
  await page.waitForTimeout(260) // let the enter finish: an Escape inside its first frame would cancel it before the recorder sees it
  await page.keyboard.press('Escape')
  await wf(() => !document.querySelector('.p-menu'))
  ok('walk', await page.evaluate(() => document.activeElement?.dataset?.menu === 'more'), 'Escape closes the menu and returns focus to its button')

  /* T4  Presses Pause rollout…: D1 opens, complete, focus on Pause rollout */
  await press(openerSel)
  await layerUp('d1')
  const t4 = await page.evaluate(() => ({ title: document.querySelector('.scrim .dialog h2').textContent, body: document.querySelector('.scrim .dialog-body').textContent.replace(/\s+/g, ' ').trim(), active: document.activeElement.textContent.trim() }))
  ok('walk', t4.title === 'Pause rollout at 10%?' && /About 412 devices keep it\. No new device gets it\./.test(t4.body), 'T4 D1 opens complete', t4.body)
  ok('A5', t4.active === 'Pause rollout', 'T4 focus starts on Pause rollout', t4.active)
  const tabs = []
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press('Tab')
    if (process.env.DEBUG) tabs.push(await page.evaluate(() => `${document.activeElement.tagName}.${document.activeElement.className}`))
  }
  if (process.env.DEBUG) console.log('tabs', tabs)
  ok('walk', await page.evaluate(() => !!document.querySelector('.scrim .dialog')?.contains(document.activeElement)), 'T4 focus is trapped in D1')
  await page.keyboard.press('Shift+Tab')
  ok('walk', await page.evaluate(() => !!document.querySelector('.scrim .dialog')?.contains(document.activeElement)), 'T4 focus is trapped in D1 (backwards)')
  if (phone) {
    const c = await rect('.scrim .dialog-foot .btn:not(.cancel)')
    const b = await rect('.p-bar > .btn')
    ok('A3', boxEq(c, b, 1), 'D1: the sheet confirm is the ActionBar button box', `${fmt(c)} vs ${fmt(b)}`)
    ok('A3', c && close(c.h, 48, 0.5), 'D1: the confirm is 48 px high', fmt(c))
  }

  /* T5  (375) drags the handle a little and lets go: the sheet returns */
  if (phone) {
    const hd = await rect('.scrim .handle')
    const h = { x: hd.x + hd.w / 2, y: hd.y + hd.h / 2 }
    const hh = (await rect('.scrim .dialog')).h
    let y = await drag(h, [20, 20], 20)
    const mid = await page.evaluate(() => ({ t: new DOMMatrix(getComputedStyle(document.querySelector('.scrim .dialog')).transform).m42, o: Number(getComputedStyle(document.querySelector('.scrim-bg')).opacity) }))
    ok('walk', close(mid.t, 40, 1), 'T5 the sheet follows the finger 1:1', `ty ${mid.t}`)
    ok('walk', close(mid.o, 1 - 40 / hh, 0.02), 'T5 the scrim is 1 minus the share dragged', `opacity ${mid.o}`)
    await page.mouse.move(h.x, y - 140)
    const up = await page.evaluate(() => new DOMMatrix(getComputedStyle(document.querySelector('.scrim .dialog')).transform).m42)
    const want = -16 * (1 - 1 / (1 + 100 / 48))
    ok('walk', close(up, want, 0.6) && up >= -16, 'T5 an upward drag resists, at most 16 px', `ty ${up.toFixed(2)}, expected ${want.toFixed(2)}`)
    await page.mouse.move(h.x, y)
    await page.waitForTimeout(160) // let the finger rest, so it is a slow release under 30%
    await page.mouse.up()
    await wf(() => window.__torq.lastRelease?.stay)
    await page.waitForTimeout(cfg.rm ? 50 : tokens.base + 80)
    const rel = await page.evaluate(() => ({ lr: window.__torq.lastRelease, tr: getComputedStyle(document.querySelector('.scrim .dialog')).transform, open: !!document.querySelector('.scrim:not([data-state])') }))
    ok('walk', rel.open && (rel.tr === 'none' || mY(rel.tr) === 0), 'T5 the sheet returns to rest and stays open', rel.tr)
    ok('A2', cfg.rm ? rel.lr.duration === 0 : close(rel.lr.duration, tokens.base, 0.5), 'T5 "to stay" lasts --dur-base (at once under reduced motion)', String(rel.lr.duration))
  }

  /* T6  Closes it five ways; focus returns to the opener each time */
  const closers = []
  if (phone) {
    closers.push(['flick the handle down', async () => {
      const hd = await rect('.scrim .handle')
      await drag({ x: hd.x + hd.w / 2, y: hd.y + hd.h / 2 }, [45, 45, 45, 45, 45], 16)
      await page.mouse.up()
      const lr = await page.evaluate(() => window.__torq.lastRelease)
      if (cfg.rm) ok('A2', lr.reduced && close(lr.duration, tokens.baseX, 0.5), 'T6 flick under reduced motion fades out over --dur-base-exit', JSON.stringify(lr))
      else {
        const want = Math.max(80, Math.min(tokens.slowX, 4.5 * lr.remaining / lr.speed))
        ok('A2', close(lr.duration, want, 0.5) && lr.duration >= 80 && lr.duration <= tokens.slowX, 'T6 flick lasts max(80, min(182, 4.5 x remaining / speed)) ms', `${lr.duration.toFixed(1)} vs ${want.toFixed(1)} (remaining ${lr.remaining.toFixed(0)} px, speed ${lr.speed.toFixed(2)} px/ms)`)
        ok('A2', lr.speed > 0.5, 'T6 flick: faster than 0.5 px/ms', lr.speed.toFixed(2))
      }
    }])
    closers.push(['drag past 30%', async () => {
      const hd = await rect('.scrim .handle')
      const dh = (await rect('.scrim .dialog')).h
      await drag({ x: hd.x + hd.w / 2, y: hd.y + hd.h / 2 }, [Math.ceil(dh * 0.18), Math.ceil(dh * 0.18)], 40, 180)
      await page.mouse.up()
      const lr = await page.evaluate(() => window.__torq.lastRelease)
      if (cfg.rm) ok('A2', lr.reduced && close(lr.duration, tokens.baseX, 0.5), 'T6 a slow drag past 30% fades out over --dur-base-exit', JSON.stringify(lr))
      else ok('A2', lr.dist > 0.3 * lr.h && lr.speed <= 0.5 && close(lr.duration, tokens.slowX, 0.5), 'T6 a slow drag past 30% closes over --dur-slow-exit', `${lr.duration.toFixed(1)} ms, speed ${lr.speed.toFixed(2)}, dist ${lr.dist}/${lr.h}`)
    }])
  }
  closers.push(['Cancel', () => press('.scrim .cancel')])
  closers.push(['Escape', () => page.keyboard.press('Escape')])
  closers.push(['the scrim', () => (phone ? tap(187, 70) : tap(80, 450))])
  for (const [how, fn] of closers) {
    await fn()
    await layerGone('d1')
    const a = await active()
    ok('A5', a.tag === 'BUTTON' && a.act === 'pause', `T6 (${how}) closes D1 and focus returns to the opener`, JSON.stringify(a))
    await openD1()
  }

  /* T7  Presses Pause rollout: Pausing…, same width, the sheet can't be dismissed */
  const w0 = (await rect('.scrim .dialog-foot .btn:not(.cancel)')).w
  await page.keyboard.press('Enter') // Enter confirms: focus is on the button
  await wf(() => window.__torq.state.inflight)
  const t7 = await page.evaluate(() => {
    const b = document.querySelector('.scrim .dialog-foot .btn:not(.cancel)')
    return { text: b.textContent.trim(), busy: b.getAttribute('aria-busy'), spin: !!b.querySelector('.spinner'), w: b.getBoundingClientRect().width }
  })
  ok('walk', t7.text === 'Pausing…' && t7.busy === 'true' && t7.spin, 'T7 the button reads Pausing… with a spinner', JSON.stringify(t7))
  ok('walk', close(t7.w, w0, 1), 'T7 the button keeps its width', `${w0} vs ${t7.w}`)
  await page.keyboard.press('Escape')
  await tap(phone ? 187 : 80, phone ? 70 : 450)
  if (phone) {
    const hd = await rect('.scrim .handle')
    await drag({ x: hd.x + hd.w / 2, y: hd.y + hd.h / 2 }, [60, 60], 16)
    await page.mouse.up()
  }
  ok('walk', await exists('.scrim[data-layer=d1]:not([data-state])'), 'T7 Escape, the scrim and a drag do nothing while in flight')

  /* T8  The answer arrives */
  await wf(() => window.__torq.state.paused)
  // Read the focus now: the tap below (A6) lands on a button that ignores it, which moves focus to the body like any click on a non-focusable spot.
  const focus8 = await page.evaluate(() => ({ tag: document.activeElement.tagName, vis: document.activeElement.getClientRects().length > 0 }))
  if (phone) {
    // A6: a tap on the bar inside --tap-guard of its button changing does nothing and shows no press.
    const bb = await rect('.p-bar > .btn')
    await page.mouse.move(bb.x + bb.w / 2, bb.y + bb.h / 2)
    await page.mouse.down()
    const pressed = await page.evaluate(() => {
      const b = document.querySelector('.p-bar > .btn')
      return { active: b.matches(':active'), tr: getComputedStyle(b).transform, guard: b.hasAttribute('data-guard'), label: b.textContent.trim() }
    })
    await page.mouse.up()
    await page.touchscreen.tap(bb.x + bb.w / 2, bb.y + bb.h / 2)
    await page.waitForTimeout(60)
    ok('A6', pressed.label === 'Actions…' && pressed.guard, 'T8 (375) the bar button now reads Actions… and ignores taps', JSON.stringify(pressed))
    ok('A6', !pressed.active && (pressed.tr === 'none' || mA(pressed.tr) === 1), 'T8 (375) an ignored tap shows no press', JSON.stringify(pressed))
    ok('A6', !(await exists('.scrim[data-layer=actions]')), 'T8 (375) the quick second tap opens nothing')
  }
  await wf(() => document.querySelector('.toast'))
  const t8 = await page.evaluate(() => {
    const L = window.__torq.log
    const last = (w) => [...L].reverse().find((e) => e.what === w)
    const lastCloseD1 = [...L].reverse().find((e) => e.what === 'close' && e.id === 'd1')
    return { state: last('state')?.t, close: lastCloseD1?.t, toast: last('toast')?.t, active: { tag: document.activeElement.tagName, vis: document.activeElement.getClientRects().length > 0 }, toastText: document.querySelector('.toast')?.textContent.trim() }
  })
  ok('walk', /^Paused at 10%\.\s*Unpause…$/.test(t8.toastText), 'T8 the toast "Paused at 10%." enters with Unpause…', t8.toastText)
  ok('walk', t8.close - t8.state <= 20, 'T8 the new state shows in the same frame as the dialog starts to leave', `${(t8.close - t8.state).toFixed(1)} ms`)
  const exitMs = cfg.rm ? tokens.baseX : tokens.slowX
  ok('walk', t8.toast - t8.close >= exitMs - 20, 'T8 the toast enters as the dialog exit ends', `${(t8.toast - t8.close).toFixed(0)} ms after the close, exit is ${exitMs}`)
  ok('A5', focus8.tag === 'H1' && focus8.vis, 'T8 focus is on the page h1', JSON.stringify(focus8))
  const rel8 = await text('[data-view=release] .ph .badge')
  ok('walk', rel8.some((t) => /Paused at 10%/.test(t)), 'T8 the badge reads Paused at 10%', rel8.join('|'))
  ok('walk', await page.evaluate(() => !!document.querySelector('[data-when=paused] .meter.warn') && [...document.querySelectorAll('[data-when=paused] .meter.warn')].some((m) => m.getClientRects().length)), 'T8 the meter takes the warning fill')
  if (!phone) {
    ok('walk', (await text('[data-view=release] .actions .btn')).join('|') === 'Stop release…|Raise rollout…|Unpause rollout…|…' || (await text('[data-view=release] .actions .btn')).slice(0, 3).join('|') === 'Stop release…|Raise rollout…|Unpause rollout…', 'T8 the actions change: Stop release…, Raise rollout…, Unpause rollout…')
    ok('walk', !(await exists('[data-view=release] .actions .btn-primary')), 'T8 none is filled (an alert is open)')
  }
  const chips = await page.evaluate(() => [...document.querySelectorAll('[data-view=release] .ch-chip-n')].filter((e) => e.getClientRects().length).map((e) => e.textContent.trim()))
  ok('walk', chips.length > 0 && chips.every((c) => c === '3'), "T8 today's chip counts one more (3)", chips.join(','))

  /* T9  Waits 8 s: the toast leaves */
  await page.mouse.move(cfg.w / 2, 120)
  await wf(() => !document.querySelector('.toast[data-state=open]'), undefined, 12000)
  const t9 = await page.evaluate(() => {
    const L = window.__torq.log
    const a = L.find((e) => e.what === 'toast' && e.text === 'Paused at 10%.')
    const b = L.find((e) => e.what === 'toast-out' && e.text === 'Paused at 10%.')
    return { life: b.t - a.t, cfg: window.__torq.toasts[0] }
  })
  ok('A7', t9.cfg.action && close(t9.cfg.life, tokens.lifeA, 0) && t9.life >= tokens.lifeA - 5 && t9.life <= tokens.lifeA + 150, 'T9 the toast with an action lasts 8 s', `${t9.life.toFixed(0)} ms`)

  /* T10  Presses Unpause rollout… on the page: D2 opens, focus on Cancel */
  if (phone) {
    await wf(() => !document.querySelector('.p-bar > .btn').hasAttribute('data-guard'))
    await press('.p-bar > .btn')
    await layerUp('actions')
    const rows = await text('.scrim .act-row')
    ok('walk', rows.join('|') === 'Stop release…|Raise rollout…|Unpause rollout…', 'T10 (375) Actions… lists the allowed actions in table order (Roll back… and Copy release id live in the … beside it)', rows.join('|'))
    ok('walk', (await text('.p-bar > .btn'))[0] === 'Actions…', 'Stop release… is never the bar’s own button')
    await press('.scrim .act-row[data-act=unpause]')
  } else await press('[data-view=release] .actions [data-act=unpause]')
  await layerUp('d2')
  const t10 = await page.evaluate(() => ({ title: document.querySelector('.scrim[data-layer=d2] h2').textContent, body: document.querySelector('.scrim[data-layer=d2] .dialog-body').textContent.replace(/\s+/g, ' ').trim(), active: document.activeElement.textContent.trim() }))
  ok('walk', t10.title === 'Unpause rollout at 10%?' && /Up to about 169 more devices can get this release on their next launch\./.test(t10.body), 'T10 D2 opens complete', t10.body)
  ok('A5', t10.active === 'Cancel', 'T10 focus starts on Cancel', t10.active)
  if (phone) {
    const c = await rect('.scrim[data-layer=d2] .dialog-foot .btn:not(.cancel)')
    const b = await rect('.p-bar > .btn')
    ok('A3', boxEq(c, b, 1), 'D2: the sheet confirm is the ActionBar button box', `${fmt(c)} vs ${fmt(b)}`)
  }

  /* T11  Presses Unpause rollout */
  await press('.scrim[data-layer=d2] .dialog-foot .btn:not(.cancel)')
  await wf(() => window.__torq.state.inflight)
  ok('walk', (await text('.scrim[data-layer=d2] .dialog-foot .btn:not(.cancel)'))[0] === 'Unpausing…', 'T11 the button reads Unpausing…')
  await wf(() => !window.__torq.state.paused)
  if (phone) {
    const bb = await rect('.p-bar > .btn')
    await page.mouse.move(bb.x + bb.w / 2, bb.y + bb.h / 2)
    await page.mouse.down()
    const pressed = await page.evaluate(() => {
      const b = document.querySelector('.p-bar > .btn')
      return { active: b.matches(':active'), tr: getComputedStyle(b).transform, guard: b.hasAttribute('data-guard'), label: b.textContent.trim() }
    })
    await page.mouse.up()
    await page.touchscreen.tap(bb.x + bb.w / 2, bb.y + bb.h / 2)
    await page.waitForTimeout(60)
    ok('A6', pressed.label === 'Pause rollout…' && pressed.guard, 'T11 (375) the bar button is Pause rollout… again and ignores taps', JSON.stringify(pressed))
    ok('A6', !pressed.active && (pressed.tr === 'none' || mA(pressed.tr) === 1), 'T11 (375) an ignored tap shows no press', JSON.stringify(pressed))
    ok('A6', !(await exists('.scrim[data-layer=d1]')), 'T11 (375) the quick tap meant for Pause opens nothing')
  }
  await wf(() => document.querySelector('.toast'))
  const badge11 = await text('[data-view=release] .ph .badge')
  ok('walk', badge11.some((t) => /Rolling out 10%/.test(t)), 'T11 the badge returns to Rolling out 10%', badge11.join('|'))
  if (!phone) ok('walk', (await text('[data-view=release] .actions .btn')).slice(0, 2).join('|') === 'Stop release…|Pause rollout…' && (await exists('[data-view=release] .actions .btn-primary')), "T11 the actions return to S3's")
  await page.mouse.move(cfg.w / 2, 120)
  await wf(() => !document.querySelector('.toast[data-state=open]'), undefined, 8000)
  const t11 = await page.evaluate(() => {
    const L = window.__torq.log
    const a = L.find((e) => e.what === 'toast' && e.text === 'Unpaused at 10%.')
    const b = L.find((e) => e.what === 'toast-out' && e.text === 'Unpaused at 10%.')
    return { life: b.t - a.t, cfg: window.__torq.toasts.find((t) => t.text === 'Unpaused at 10%.') }
  })
  ok('A7', !t11.cfg.action && t11.life >= tokens.life - 5 && t11.life <= tokens.life + 150, 'T11 the toast without an action lasts 4 s', `${t11.life.toFixed(0)} ms`)
  if (phone) await wf(() => !document.querySelector('.p-bar > .btn').hasAttribute('data-guard'))

  /* Round B: pause again, see S2 and S3p draw from the same state, use the toast's Unpause…, hold a toast with hover or focus */
  await openD1()
  await press('.scrim .dialog-foot .btn:not(.cancel)')
  await wf(() => window.__torq.state.paused)
  await wf(() => document.querySelector('.toast'))
  await page.goBack()
  await wf(() => document.body.dataset.route === 'S2' && !document.documentElement.dataset.vt)
  const relS2 = await text('.detail:not([hidden]) .rel-block .badge')
  ok('walk', relS2.some((t) => /Paused at 10%/.test(t)), 'pausing from S3 then opening S2 shows the paused release block', relS2.join('|'))
  if (phone) ok('walk', (await text('.p-bar > .btn'))[0] === 'Actions…', 'S2 (375) draws the bar from the same state')
  ok('walk', (await exists('.toast[data-state=open]')), 'the toast stays through the page change')
  await page.goForward()
  await wf(() => document.body.dataset.route === 'S3p' && !document.documentElement.dataset.vt, undefined, 4000).catch(() => {})
  ok('walk', (await route()) === 'S3p', 'pausing from S2 and then opening S3 shows S3p (no skeleton: cached)', await route())
  // T10 from the toast: it leaves at once and D2 opens, focus on Cancel.
  await page.keyboard.press('Alt+KeyT')
  const altT = await active()
  ok('walk', altT.cls?.includes('t-action'), 'Alt+T focuses the newest toast', JSON.stringify(altT))
  await press('.toast .t-action')
  await layerUp('d2')
  const toastGone = await page.evaluate(() => !document.querySelector('.toast[data-state=open]'))
  ok('walk', toastGone, 'T10 the toast leaves at once when Unpause… is pressed')
  ok('A5', (await active()).text === 'Cancel', 'T10 (toast) D2 opens with focus on Cancel')
  await press('.scrim[data-layer=d2] .dialog-foot .btn:not(.cancel)')
  await wf(() => !window.__torq.state.paused)
  await wf(() => document.querySelector('.toast'))
  ok('A5', (await active()).tag === 'H1', 'after T11 focus is on the h1 (the opener is gone)', JSON.stringify(await active()))
  // Hold: hovered (pointer) or focused (keyboard) a toast stays past its 4 s.
  const tb = await rect('.toast')
  if (phone) await page.keyboard.press('Alt+KeyT')
  else await page.mouse.move(tb.x + tb.w / 2, tb.y + tb.h / 2)
  await page.waitForTimeout(tokens.life + 900)
  ok('A7', await exists('.toast[data-state=open]'), `a toast stays while ${phone ? 'focused' : 'hovered'}`)
  if (phone) await page.evaluate(() => document.activeElement.blur())
  else await page.mouse.move(cfg.w / 2, 120)
  await wf(() => !document.querySelector('.toast[data-state=open]'), undefined, 8000)
  ok('A7', true, 'a toast leaves once it is let go')

  /* T12  Goes back */
  await page.goBack()
  await wf(() => document.body.dataset.route === 'S2' && !document.documentElement.dataset.vt)
  const relBack = await text('.detail:not([hidden]) .rel-block .badge')
  ok('walk', relBack.some((t) => /Rolling out 10%/.test(t)), 'T12 back shows the release’s current state in the release block', relBack.join('|'))
  if (phone) {
    await press('.detail:not([hidden]) .rel-block a.rid').catch(() => {})
    await wf(() => document.body.dataset.route !== 'S2').catch(() => {})
    await settle()
    await press('[data-view=release] a.backlink')
    await wf(() => document.body.dataset.route === 'S2' && !document.documentElement.dataset.vt)
    ok('walk', (await route()) === 'S2', 'T12 ‹ Inbox from the release goes back to S2')
    await press('.back-link')
    await wf(() => document.body.dataset.route === 'S1' && !document.documentElement.dataset.vt)
    ok('walk', (await route()) === 'S1' && (await exists('.ilist')), 'T12 ‹ Inbox from S2 goes back to the list (drill-in reversed)')
  }

  /* T8f  fail=pause: D1 stays, a critical row says why, the button reads Try again */
  allRec.push(...(await page.evaluate(() => window.__rec.splice(0))))
  await page.goto(url('fail=pause&latency=600', '#/r/01JG8Q2M'))
  await wf(() => document.querySelector('.p-region').dataset.phase === 'done')
  await openD1()
  await press('.scrim .dialog-foot .btn:not(.cancel)')
  await wf(() => document.querySelector('.p-fail:not([hidden])'))
  const f = await page.evaluate(() => ({ row: document.querySelector('.p-fail').textContent.trim(), btn: document.querySelector('.scrim .dialog-foot .btn:not(.cancel)').textContent.trim(), paused: window.__torq.state.paused, open: !!document.querySelector('.scrim[data-layer=d1]:not([data-state])') }))
  ok('walk', /^Couldn.t pause\. The server answered with 503\.$/.test(f.row) && f.btn === 'Try again' && !f.paused && f.open, 'T8f D1 stays with the critical row and a Try again button', JSON.stringify(f))
  await press('.scrim .dialog-foot .btn:not(.cancel)')
  await wf(() => window.__torq.state.paused)
  ok('walk', true, 'T8f Try again succeeds')

  /* Collected animations */
  allRec.push(...(await page.evaluate(() => window.__rec.splice(0))))
  analyse(allRec, cfg, tokens, norm, ok)
  await ctx.close()
  return res
}

/* A1 and A2 over every animation the run recorded */
function analyse(rec, cfg, tk, norm, ok) {
  if (process.env.DEBUG) console.log(cfg.name, 'animations:', JSON.stringify(Object.entries(rec.reduce((m, a) => ((m[`${a.name || a.id}:${a.duration}`] = (m[`${a.name || a.id}:${a.duration}`] ?? 0) + 1), m), {}))))
  const allowed = cfg.rm ? ['opacity'] : ['transform', 'opacity']
  const spin = (a) => a.name === 'tq-spin'
  const seen = {}
  for (const a of rec) {
    if (spin(a)) continue
    const who = `${a.name || a.id || a.kind} on ${String(a.target).split(' ')[0] || a.pseudo}`
    ok('A1', a.props.length > 0 && a.props.every((p) => allowed.includes(p) || (p === 'transitionProperty')), `only ${allowed.join(' and ')} animate`, `${who}: ${a.props.join(',')}`)
    ok('A1', !['linear', 'ease', 'ease-in', 'ease-in-out'].includes(a.easing), 'no ease, ease-in or linear outside the spinner', `${who}: ${a.easing}`)
    const n = a.name || a.id
    const dur = a.duration
    // Expected durations and curves by animation name; reduced motion turns everything into fades with the base durations.
    const inD = cfg.rm ? tk.base : null
    const T = {
      'p-scrim-in': [tk.slow, tk.fade], 'p-scrim-out': [tk.slowX, tk.fade],
      'p-dialog-in': [tk.slow, tk.enter], 'p-dialog-out': [tk.slowX, tk.exit],
      'p-sheet-in': [tk.slow, tk.enter], 'p-sheet-out': [tk.slowX, tk.exit],
      'p-menu-in': [tk.base, tk.enter], 'p-menu-out': [tk.baseX, tk.exit],
      'p-toast-in': [tk.base, tk.enter], 'p-toast-out': [tk.baseX, tk.exit],
      'p-fade-in': [tk.base, tk.fade], 'p-fade-out': [tk.baseX, tk.fade],
      'p-xfade-in': [tk.base, tk.fade], 'p-xfade-out': [null, tk.fade],
      'p-shift-in': [tk.base, tk.enter], 'p-shift-back': [tk.base, tk.enter],
      'p-drag-stay': [tk.base, tk.enter], 'p-toast-gap': [tk.base, tk.enter],
    }[n]
    if (a.kind === 'CSSTransition') {
      ok('A2', a.props.includes('transform') && dur <= tk.base + 0.5 && norm(a.easing) === norm(tk.enter), 'press: a button sinks over --dur-fast and returns over --dur-base (at most, when reversed) with --ease-enter', `${who}: ${dur} ${a.easing}`)
      continue
    }
    if (n === 'p-drag-close') continue // checked at the release, against its formula
    if (!T) {
      // View-transition pseudo-elements: the page crossfade (old out, new in) and the drill-in.
      if (a.pseudo.startsWith('::view-transition')) {
        ok('A1', true, 'view transition')
        continue
      }
      ok('A2', false, 'every animation is a known token animation', `${who} (${n})`)
      continue
    }
    const [wantD, wantE] = T
    if (n === 'p-xfade-out') ok('A2', close(dur, tk.base, 0.5) || close(dur, tk.baseX, 0.5), `${n} lasts --dur-base (skeleton swap) or --dur-base-exit (page change)`, `${who}: ${dur}`)
    else ok('A2', close(dur, wantD, 0.5), `${n} lasts its token`, `${who}: ${dur} vs ${wantD}`)
    ok('A2', norm(a.easing) === norm(wantE), `${n} uses its token's curve`, `${who}: ${a.easing} vs ${wantE}`)
    seen[n] = dur
  }
  // Each exit is 70% of its enter, within 1 ms.
  const pairs = cfg.rm
    ? [['p-fade-in', 'p-fade-out']]
    : [['p-dialog-in', 'p-dialog-out'], ['p-sheet-in', 'p-sheet-out'], ['p-scrim-in', 'p-scrim-out'], ['p-menu-in', 'p-menu-out'], ['p-toast-in', 'p-toast-out']]
  for (const [i, o] of pairs) {
    if (cfg.rm && o === 'p-fade-out' && !('p-fade-out' in seen)) continue
    const want = cfg.w === 375 || !['p-sheet-in', 'p-sheet-out'].includes(i)
    if (!want) continue
    if (i === 'p-sheet-in' && cfg.w !== 375) continue
    if (i === 'p-dialog-in' && cfg.w === 375) continue
    ok('A2', i in seen && o in seen && close(seen[o], 0.7 * seen[i], 1), `${o} is 70% of ${i}`, `${seen[o]} vs ${(0.7 * seen[i]).toFixed(1)}`)
  }
  ok('A2', close(tk.fastX, 0.7 * tk.fast, 1) && close(tk.baseX, 0.7 * tk.base, 1) && close(tk.slowX, 0.7 * tk.slow, 1), 'the exit tokens are 70% of the enter tokens', `${tk.fastX}/${tk.baseX}/${tk.slowX}`)
  // The swap from skeleton to content did crossfade.
  ok('A2', 'p-xfade-in' in seen, 'the skeleton swap crossfades over --dur-base', JSON.stringify(Object.keys(seen)))
}

/* ---------- Go ---------- */
const browser = await webkit.launch()
const results = []
const todo = [...runs]
const worker = async () => {
  while (todo.length) {
    const cfg = todo.shift()
    const t0 = Date.now()
    try {
      const r = await runOne(browser, cfg)
      r.s = ((Date.now() - t0) / 1000).toFixed(0)
      results.push(r)
      console.log(`${r.fails.length ? '✗' : '✓'} ${r.name.padEnd(20)} ${String(r.n).padStart(4)} checks, ${r.fails.length} failed (${r.s} s)`)
    } catch (e) {
      const at = [...e.stack.matchAll(/proto-check\.mjs:(\d+)/g)].map((m) => m[1]).join(' < ')
      results.push({ name: cfg.name, checks: {}, fails: [`run aborted at line ${at}: ${e.message.split('\n')[0]}`], n: 0 })
      console.log(`✗ ${cfg.name.padEnd(20)} aborted: ${e.message.split('\n')[0]}`)
    }
  }
}
await Promise.all(Array.from({ length: serial ? 1 : 2 }, worker))
await browser.close()
server.close()

const labels = { A1: 'only transform and opacity animate (opacity only under reduced motion)', A2: 'durations, curves, exits at 70%, drag-to-close formula', A3: 'sheet confirm box = ActionBar button box (D1, D2)', A4: 'data-stable boxes unchanged by the skeleton swap', A5: 'focus: h1 after T8, opener after T6', A6: 'tap guard: nothing happens, no press (T8, T11)', A7: 'toast lasts 8 s with its action, 4 s without', walk: 'the walk T1 to T12 (and T8f)', run: 'no page or console errors' }
const totals = {}
for (const r of results) for (const [k, v] of Object.entries(r.checks)) (totals[k] ??= { pass: 0, fail: 0 }, (totals[k].pass += v.pass), (totals[k].fail += v.fail))
console.log('\nSummary')
for (const k of Object.keys(labels)) if (totals[k]) console.log(`  ${totals[k].fail ? '✗' : '✓'} ${k.padEnd(4)} ${String(totals[k].pass).padStart(4)} passed, ${totals[k].fail} failed  ${labels[k]}`)
const bad = results.filter((r) => r.fails.length)
if (bad.length) {
  console.log('\nFailures')
  for (const r of bad) {
    console.log(`  ${r.name}`)
    const uniq = [...new Set(r.fails)]
    for (const f of uniq.slice(0, 25)) console.log(`    - ${f}`)
    if (uniq.length > 25) console.log(`    … ${uniq.length - 25} more`)
  }
  process.exit(1)
}
console.log(`\nproto-check passed: ${results.length} runs, ${results.reduce((n, r) => n + r.n, 0)} checks`)
