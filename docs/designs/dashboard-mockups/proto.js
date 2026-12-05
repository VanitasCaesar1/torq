/*
  prototype.html: the clickable prototype of the Pause path (docs/designs/dashboard.md, "The clickable prototype").
  Plain JavaScript, no dependency. One state object ({ paused }) plus what is open decides what every screen shows.
  Durations, curves and amounts are read from the motion tokens in tokens.css; nothing is hard-coded here.

  Review switches (query parameters):
    latency=600   ms before a "server" answer (default 500)
    fail=pause    the first Pause fails once with a 503
    cold=1        skip the cache, so the release page shows its skeletons
    theme=dark    dark mode
*/
;(() => {
  'use strict'
  const $ = (s, r = document) => r.querySelector(s)
  const $$ = (s, r = document) => [...r.querySelectorAll(s)]
  const root = document.documentElement
  const body = document.body

  /* ---------- Tokens and flags ---------- */
  const cs = getComputedStyle(root)
  const tok = (n) => cs.getPropertyValue(n).trim()
  const ms = (n) => {
    const v = tok(n)
    return v.endsWith('ms') ? parseFloat(v) : v.endsWith('s') ? parseFloat(v) * 1000 : parseFloat(v)
  }
  const px = (n) => parseFloat(tok(n))
  const params = new URLSearchParams(location.search)
  const FLAGS = {
    latency: params.has('latency') ? Math.max(0, Number(params.get('latency')) || 0) : 500,
    failPause: params.get('fail') === 'pause',
    cold: params.get('cold') === '1',
  }
  const reducedQ = matchMedia('(prefers-reduced-motion: reduce)')
  const phoneQ = matchMedia('(max-width: 639px)')
  const wideQ = matchMedia('(min-width: 1024px)')
  const sleep = (t) => new Promise((r) => setTimeout(r, t))

  /* ---------- State: one object, plus what is open ---------- */
  const state = { paused: false, open: null, inflight: false }
  let failsLeft = FLAGS.failPause ? 1 : 0
  let cacheAt = 0 // when the release last loaded; fresh for 30 s
  let cameFromInbox = false
  let current = { name: 'S1' }
  const layers = []
  const T = (window.__torq = { state, flags: FLAGS, log: [], toasts: [], lastRelease: null, route: () => current, layers })
  const log = (what, extra) => T.log.push({ t: performance.now(), what, ...extra })

  /* ---------- Small helpers ---------- */
  const visible = (el) => !!el && el.getClientRects().length > 0
  const pageH1 = () => $$('main h1').find((h) => visible(h) && !h.closest('.p-skel'))
  $$('h1').forEach((h) => (h.tabIndex = -1))
  // Resolves when every finite animation under `el` has ended (a spinner never does, so it is left out).
  const settled = (el) =>
    Promise.allSettled(
      el
        .getAnimations({ subtree: true })
        .filter((a) => a.effect && a.effect.getComputedTiming().endTime !== Infinity)
        .map((a) => a.finished),
    )
  const BG = ['.topbar', '.frame', '.p-bar', '.p-bar-skel', '.toasts']
  const setInert = (on) => BG.forEach((s) => $$(s).forEach((e) => (e.inert = on)))

  /* ---------- The ActionBar ---------- */
  const bar = $('.p-bar')
  const barBtn = $('.p-bar > .btn')
  const barSkel = $('.p-bar-skel')
  let guardTimer = 0
  const barSpec = () =>
    state.paused
      ? { act: 'actions', label: 'Actions…', primary: false }
      : { act: 'pause', label: 'Pause rollout…', primary: true }
  // Whenever the button's label or action changes, taps are ignored for --tap-guard from the frame the new label is painted.
  // Ignored taps show no press (pointer-events: none) and are not queued.
  function paintBar(spec, guard) {
    const changed = barBtn.dataset.act !== spec.act
    barBtn.dataset.act = spec.act
    barBtn.textContent = spec.label
    barBtn.classList.toggle('btn-primary', spec.primary)
    barBtn.classList.toggle('btn-secondary', !spec.primary)
    barBtn.setAttribute('aria-haspopup', 'dialog')
    if (changed && guard) {
      clearTimeout(guardTimer)
      barBtn.setAttribute('data-guard', '')
      log('guard-start')
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          guardTimer = setTimeout(() => {
            barBtn.removeAttribute('data-guard')
            log('guard-end')
          }, ms('--tap-guard'))
        }),
      )
    }
  }
  function syncBar(guard = false) {
    const r = current
    const phase = $('.p-region').dataset.phase
    const onRelease = r.name === 'S3'
    const onAlert = r.name === 'S2' && r.n === 12
    const loading = onRelease && (phase === 'wait' || phase === 'skeleton')
    const showReal = (onRelease || onAlert) && !loading
    bar.hidden = !showReal
    barSkel.hidden = !(onRelease && phase === 'skeleton')
    body.classList.toggle('has-actionbar', onRelease || onAlert)
    body.classList.toggle('p-has-bar', (onRelease || onAlert) && phoneQ.matches)
    if (showReal) paintBar(barSpec(), guard)
  }

  /* ---------- Routes ---------- */
  function parse() {
    const h = location.hash.replace(/^#/, '')
    let m
    if ((m = h.match(/^\/inbox\/([\w-]+)\/(\d+)$/))) return { name: 'S2', slug: m[1], n: Number(m[2]) }
    if (h === '/r/01JG8Q2M') return { name: 'S3' }
    return { name: 'S1' }
  }
  const rows = $$('.irow')
  const details = $$('.detail')
  const split = $('#p-split')
  const region = $('.p-region')
  const content = $('.p-content')
  let loadTimer = 0
  let skelTimer = 0

  function setPhase(p) {
    region.dataset.phase = p
    region.setAttribute('aria-busy', p === 'wait' || p === 'skeleton' ? 'true' : 'false')
    content.inert = p === 'wait' || p === 'skeleton'
    log('phase', { p })
  }
  // Loading to loaded: content and skeleton share one grid cell and crossfade over --dur-base; under --skeleton-delay no skeleton shows.
  function enterRelease() {
    clearTimeout(loadTimer)
    clearTimeout(skelTimer)
    const fresh = !FLAGS.cold && cacheAt && performance.now() - cacheAt < 30000
    if (fresh) return setPhase('done')
    setPhase('wait')
    skelTimer = setTimeout(() => {
      if (region.dataset.phase === 'wait') {
        setPhase('skeleton')
        syncBar()
      }
    }, ms('--skeleton-delay'))
    loadTimer = setTimeout(async () => {
      clearTimeout(skelTimer)
      cacheAt = performance.now()
      const was = region.dataset.phase
      if (was === 'skeleton') {
        setPhase('swap')
        syncBar()
        await settled(region)
        if (region.dataset.phase === 'swap') setPhase('done')
      } else setPhase('done')
      syncBar()
      refreshScreenName()
    }, FLAGS.latency)
  }
  function leaveRelease() {
    clearTimeout(loadTimer)
    clearTimeout(skelTimer)
    if (region.dataset.phase === 'wait' || region.dataset.phase === 'skeleton') setPhase('done')
    if (region.dataset.phase === 'swap') setPhase('done')
  }
  function refreshScreenName() {
    const phase = region.dataset.phase
    let n = current.name
    if (n === 'S3') n = phase === 'wait' || phase === 'skeleton' ? 'L' : state.paused ? 'S3p' : 'S3'
    body.dataset.route = n
  }
  function render(to, from) {
    const onRelease = to.name === 'S3'
    if (from && from.name === 'S3' && !onRelease) leaveRelease()
    if (from && from.name === 'S2' && to.name === 'S3') cameFromInbox = true
    if (from && from.name === 'S1' && to.name === 'S3') cameFromInbox = true
    current = to
    $('[data-view=inbox]').hidden = onRelease
    $('[data-view=release]').hidden = !onRelease
    if (!onRelease) {
      const sel = to.name === 'S2' ? to.n : wideQ.matches ? 12 : null
      rows.forEach((r) => {
        const on = Number(r.dataset.n) === sel
        r.classList.toggle('sel', on)
        if (on) r.setAttribute('aria-current', 'true')
        else r.removeAttribute('aria-current')
      })
      details.forEach((d) => (d.hidden = sel === null || Number(d.dataset.detail) !== sel))
      split.classList.toggle('inbox-load', to.name === 'S1') // under 1,024 px, S1 is the list alone
      $('[data-back-inbox]').hidden = to.name === 'S1'
    } else {
      // The way back reads "Inbox" when this release was opened from an inbox item.
      const back = cameFromInbox ? { text: 'Inbox', href: '#/inbox/my-app/12' } : { text: 'ios/production', href: '#' }
      $$('[data-view=release] a.backlink').forEach((a) => {
        a.setAttribute('href', back.href)
        if (back.href === '#') a.setAttribute('data-inert', '')
        else a.removeAttribute('data-inert')
        a.innerHTML = `‹ ${back.href === '#' ? `<span class="mono">${back.text}</span>` : back.text}`
      })
      const crumb = $('.trail a.trail-part')
      if (crumb) {
        crumb.textContent = back.text
        crumb.setAttribute('href', back.href)
        crumb.classList.toggle('mono-id', back.href === '#')
      }
      if (!(from && from.name === 'S3')) enterRelease()
    }
    $('.trail').hidden = !onRelease
    $$('.toplink')[0].classList.toggle('active', !onRelease)
    body.dataset.paused = String(state.paused)
    refreshScreenName()
    syncBar()
    document.title =
      to.name === 'S1' ? '(8) Inbox · Torq prototype' : to.name === 'S2' ? `#${to.n} · Inbox · Torq prototype` : '01JG8Q2M · ios/production · Torq prototype'
    window.scrollTo(0, 0)
    log('render', { name: to.name })
  }

  // Page changes use the View Transitions API where the browser has it, and are instant elsewhere, from the keyboard, and for a
  // Back the browser already animated.
  const nav = { instant: false }
  addEventListener('popstate', (e) => (nav.instant = !!e.hasUAVisualTransition))
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a')
    if (!a) return
    const href = a.getAttribute('href')
    if (href === '#' || a.hasAttribute('data-inert')) return void e.preventDefault()
    if (e.detail === 0) nav.instant = true // Enter on a link
  })
  function go() {
    // Anything that isn't one of our routes (the skip link's #main) is not a page change.
    if (location.hash && !location.hash.startsWith('#/')) return
    const to = parse()
    const from = current
    const instant = nav.instant || !document.startViewTransition
    nav.instant = false
    const drill = !wideQ.matches && ((from.name === 'S1' && to.name === 'S2') || (from.name === 'S2' && to.name === 'S1'))
    if (instant || (from.name === to.name && from.n === to.n)) return render(to, from)
    root.dataset.vt = drill ? (to.name === 'S2' ? 'forward' : 'back') : 'fade'
    const t = document.startViewTransition(() => render(to, from))
    log('vt-start', { kind: root.dataset.vt })
    t.finished.finally(() => {
      delete root.dataset.vt
      log('vt-end')
    })
  }
  addEventListener('hashchange', go)

  // A row takes its selected fill at once; the pane then swaps with the page change.
  document.addEventListener('click', (e) => {
    const row = e.target.closest('.irow')
    if (!row) return
    rows.forEach((r) => r.classList.toggle('sel', r === row))
  })

  /* ---------- Layers: dialogs and sheets ---------- */
  const lockedNow = (info) => state.inflight || info.locked
  function focusables(el) {
    return $$('button, [href], input, select, [tabindex]:not([tabindex="-1"])', el).filter(
      (e) => !e.disabled && !e.hidden && e.getAttribute('aria-disabled') !== 'true' && visible(e),
    )
  }
  function openLayer(id, opener, { replaces = null } = {}) {
    closeMenu(true)
    const tpl = $('#t-' + id)
    const el = tpl.content.firstElementChild.cloneNode(true)
    const info = { id, el, opener, openerAct: opener && opener.dataset ? opener.dataset.act : undefined, closing: false, locked: false }
    // A layer that replaces another (Actions, then Unpause) keeps the scrim already on screen: two scrims would crossfade.
    if (replaces) {
      $('.scrim-bg', el).style.animation = 'none'
      $('.scrim-bg', replaces.el).style.visibility = 'hidden'
    }
    document.body.append(el)
    layers.push(info)
    state.open = id
    root.classList.add('p-open')
    setInert(true)
    const dlg = $('.dialog', el)
    const foot = $('.dialog-foot', el)
    info.confirm = $$('.btn', foot).find((b) => !b.classList.contains('cancel'))
    info.cancel = $('.cancel', foot)
    // A sheet's buttons keep their width: the confirm's min-width is the wider of its two labels, measured once.
    if (info.confirm && (id === 'd1' || id === 'd2')) {
      const rest = info.confirm.innerHTML
      const busy = id === 'd1' ? 'Pausing…' : 'Unpausing…'
      const w1 = info.confirm.offsetWidth
      info.confirm.innerHTML = `<svg class="spinner" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.571" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>${busy}`
      const w2 = info.confirm.offsetWidth
      info.confirm.innerHTML = rest
      info.confirm.style.minWidth = Math.max(w1, w2) + 'px'
      info.rest = rest
    }
    wire(info)
    // Focus moves in: Pause starts on its confirm (Enter confirms), the others on Cancel (or the first row).
    const first = id === 'd1' ? info.confirm : id === 'actions' ? $('.act-row', el) : info.cancel
    ;(first || dlg).focus({ preventScroll: true })
    log('open', { id })
    // Once a sheet is up, the bar's `…` steps aside so its button box is the confirm's box (hidden under the scrim).
    settled(el).then(() => {
      if (!info.closing && phoneQ.matches) body.classList.add('p-seated')
    })
    return info
  }
  function focusAfter(info, mode) {
    const o = info.opener
    const same = o && o.isConnected && visible(o) && o.dataset && o.dataset.act === info.openerAct
    if (mode === 'opener' && same) o.focus({ preventScroll: true })
    else if (mode !== 'none') pageH1()?.focus({ preventScroll: true })
  }
  // custom: a promise for an animation the caller runs itself (drag to close).
  async function closeLayer(info, { focus = 'opener', custom = null, keepBg = false } = {}) {
    if (info.closing) return
    info.closing = true
    const el = info.el
    el.dataset.state = custom ? 'dragged-out' : 'closed'
    log('close', { id: info.id })
    const i = layers.indexOf(info)
    if (i >= 0) layers.splice(i, 1)
    state.open = layers.length ? layers[layers.length - 1].id : null
    if (!layers.length && !keepBg) {
      setInert(false)
      root.classList.remove('p-open')
    }
    if (focus !== 'none') focusAfter(info, focus)
    // The bar's `…` returns while the sheet is still leaving over it, not after it is gone in plain view.
    if (!layers.length) body.classList.remove('p-seated')
    await (custom || settled(el))
    el.remove()
  }
  function dismiss(info, focus = 'opener') {
    if (lockedNow(info)) return
    closeLayer(info, { focus })
  }
  function lock(info, on) {
    info.locked = on
    const dlg = $('.dialog', info.el)
    if (on) dlg.dataset.locked = ''
    else delete dlg.dataset.locked
    if (info.confirm) {
      if (on) info.confirm.setAttribute('aria-busy', 'true')
      else info.confirm.removeAttribute('aria-busy')
    }
    if (info.cancel) {
      if (on) info.cancel.setAttribute('aria-disabled', 'true')
      else info.cancel.removeAttribute('aria-disabled')
    }
    const x = $('.dialog-close', info.el)
    if (x) {
      if (on) x.setAttribute('aria-disabled', 'true')
      else x.removeAttribute('aria-disabled')
    }
  }
  function wire(info) {
    const { el } = info
    const dlg = $('.dialog', el)
    const bg = $('.scrim-bg', el)
    // Outside click and the close button.
    el.addEventListener('click', (e) => {
      if (e.target === el || e.target === bg) dismiss(info)
    })
    $('.dialog-close', el)?.addEventListener('click', () => dismiss(info))
    info.cancel?.addEventListener('click', () => dismiss(info))
    if (info.id === 'd1') info.confirm.addEventListener('click', () => submit(info, 'pause'))
    if (info.id === 'd2') info.confirm.addEventListener('click', () => submit(info, 'unpause'))
    if (info.id === 'actions') {
      $$('.act-row', el).forEach((row) =>
        row.addEventListener('click', () => {
          if (row.dataset.act === 'unpause') {
            // The sheet leaves while the confirmation rises: the same box, one tap further.
            const d2 = openLayer('d2', info.opener, { replaces: info })
            closeLayer(info, { focus: 'none', keepBg: true })
            return d2
          }
          dismiss(info)
        }),
      )
    }
    // Focus is trapped in the layer: Tab and Shift+Tab move between its controls and wrap.
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return
      e.preventDefault()
      const f = focusables(dlg)
      if (!f.length) return
      const i = f.indexOf(document.activeElement)
      const next = e.shiftKey ? (i <= 0 ? f.length - 1 : i - 1) : i === f.length - 1 ? 0 : i + 1
      f[next].focus({ preventScroll: true })
    })
    wireDrag(info, dlg, bg)
  }

  /* ---------- Drag to dismiss, on the bottom sheet (numbers from "Motion") ---------- */
  function wireDrag(info, dlg, bg) {
    const handle = $('.handle', dlg)
    if (!handle) return
    let d = null
    const resist = (up) => px('--sheet-overdrag') * (1 - 1 / (1 + up / 48)) // never more than 16 px
    handle.addEventListener('pointerdown', (e) => {
      if (!phoneQ.matches || lockedNow(info) || (e.pointerType === 'mouse' && e.button !== 0) || info.closing) return
      // A drag that starts during the 260 ms rise takes over from it: the running animation would override the inline transform.
      dlg.getAnimations().forEach((a) => a.finish())
      handle.setPointerCapture(e.pointerId)
      d = { id: e.pointerId, y0: e.clientY, h: dlg.offsetHeight, dy: 0, s: [{ t: e.timeStamp, y: e.clientY }] }
    })
    handle.addEventListener('pointermove', (e) => {
      if (!d || e.pointerId !== d.id) return
      d.dy = e.clientY - d.y0
      d.s.push({ t: e.timeStamp, y: e.clientY })
      while (d.s.length > 2 && e.timeStamp - d.s[0].t > 100) d.s.shift()
      // 1:1 with the finger, no transition; the scrim is 1 minus the share dragged. Upward, the sheet resists.
      const ty = d.dy >= 0 ? d.dy : -resist(-d.dy)
      dlg.style.transform = `translateY(${ty}px)`
      bg.style.opacity = String(1 - Math.max(0, d.dy) / d.h)
    })
    const release = async (e, cancelled) => {
      if (!d || e.pointerId !== d.id) return
      const g = d
      d = null
      // The finger's speed at the moment of release: the last 100 ms of movement. A finger that has rested has none.
      const recent = g.s.filter((p) => e.timeStamp - p.t <= 100)
      const a = recent[0]
      const b = recent[recent.length - 1]
      const speed = recent.length > 1 && b.t > a.t ? (b.y - a.y) / (b.t - a.t) : 0 // px per ms, downward positive
      const dist = Math.max(0, g.dy)
      const ty = g.dy >= 0 ? g.dy : -resist(-g.dy)
      const op = 1 - dist / g.h
      // Past 30% closes, unless the finger is already coming back up.
      const closeIt = !cancelled && (speed > px('--sheet-dismiss-speed') || (speed >= 0 && dist > px('--sheet-dismiss-distance') * g.h))
      if (closeIt) {
        let run
        if (reducedQ.matches) {
          // A dragged sheet still follows the finger; on release it fades out where it is.
          const t = ms('--dur-base-exit')
          const f1 = dlg.animate([{ opacity: 1 }, { opacity: 0 }], { duration: t, easing: tok('--ease-fade'), fill: 'forwards' })
          const f2 = bg.animate([{ opacity: op }, { opacity: 0 }], { duration: t, easing: tok('--ease-fade'), fill: 'forwards' })
          f1.id = f2.id = 'p-drag-close'
          T.lastRelease = { reduced: true, duration: t, speed, dist, h: g.h }
          run = Promise.all([f1.finished, f2.finished])
        } else {
          // To close: translateY goes to 100% with --ease-enter over --dur-slow-exit or 4.5 x remaining / speed, whichever is
          // shorter, and never under 80 ms.
          const remaining = g.h - dist
          const duration = Math.max(80, Math.min(ms('--dur-slow-exit'), speed > 0 ? (4.5 * remaining) / speed : Infinity))
          const f1 = dlg.animate([{ transform: `translateY(${ty}px)` }, { transform: 'translateY(100%)' }], { duration, easing: tok('--ease-enter'), fill: 'forwards' })
          // The scrim follows the sheet it tracked 1:1, on the sheet's own curve, so it never lags the sheet.
          const f2 = bg.animate([{ opacity: op }, { opacity: 0 }], { duration, easing: tok('--ease-enter'), fill: 'forwards' })
          f1.id = f2.id = 'p-drag-close'
          T.lastRelease = { reduced: false, duration, speed, dist, remaining, h: g.h }
          run = Promise.all([f1.finished, f2.finished])
        }
        log('drag-close', T.lastRelease)
        closeLayer(info, { focus: 'opener', custom: run })
      } else {
        // To stay: back to 0 over --dur-base with --ease-enter (at once under reduced motion).
        if (reducedQ.matches || (ty === 0 && op === 1)) {
          dlg.style.transform = ''
          bg.style.opacity = ''
          T.lastRelease = { stay: true, reduced: reducedQ.matches, duration: 0 }
          return
        }
        const t = ms('--dur-base')
        const f1 = dlg.animate([{ transform: `translateY(${ty}px)` }, { transform: 'translateY(0)' }], { duration: t, easing: tok('--ease-enter'), fill: 'forwards' })
        const f2 = bg.animate([{ opacity: op }, { opacity: 1 }], { duration: t, easing: tok('--ease-enter'), fill: 'forwards' })
        f1.id = f2.id = 'p-drag-stay'
        T.lastRelease = { stay: true, duration: t, speed, dist }
        await Promise.all([f1.finished, f2.finished])
        dlg.style.transform = ''
        bg.style.opacity = ''
        f1.cancel()
        f2.cancel()
      }
    }
    handle.addEventListener('pointerup', (e) => release(e, false))
    handle.addEventListener('pointercancel', (e) => release(e, true))
  }

  /* ---------- Pause and Unpause ---------- */
  const spinner = `<svg class="spinner" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.571" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>`
  async function submit(info, kind) {
    if (state.inflight) return
    const fail = $('.p-fail', info.el)
    state.inflight = true
    lock(info, true)
    if (fail) fail.hidden = true
    info.confirm.innerHTML = `${spinner}${kind === 'pause' ? 'Pausing…' : 'Unpausing…'}`
    log('submit', { kind })
    await sleep(FLAGS.latency)
    state.inflight = false
    if (kind === 'pause' && failsLeft > 0) {
      // The sheet stays open; a critical row says what happened and the button reads `Try again`.
      failsLeft--
      lock(info, false)
      info.confirm.textContent = 'Try again'
      if (fail) fail.hidden = false
      log('fail')
      return
    }
    // Success: the new state shows in place in the same frame; the dialog leaves; the toast enters as its exit ends.
    lock(info, false)
    state.paused = kind === 'pause'
    body.dataset.paused = String(state.paused)
    refreshScreenName()
    syncBar(true)
    log('state', { paused: state.paused })
    await closeLayer(info, { focus: 'opener' })
    if (kind === 'pause') {
      pushToast('Paused at 10%.', { label: 'Unpause…', run: () => openFromToast() })
    } else pushToast('Unpaused at 10%.')
  }
  function openFromToast() {
    // `Unpause…` on the toast: the toast leaves at once and the dialog opens, together. The opener is gone, so focus goes to the h1 after.
    const rec = toasts.find((t) => t.action)
    if (rec) closeToast(rec)
    if (state.paused) openLayer('d2', null)
  }

  /* ---------- Menus ---------- */
  const menuRoot = $('.p-menu-root')
  let menu = null
  function openMenu(trigger) {
    closeMenu(true)
    const phone = !!trigger.closest('.p-bar')
    const tpl = $(`#t-menu-${phone ? 'phone' : 'desk'}-${state.paused ? 'paused' : 'rolling'}`)
    const el = tpl.content.firstElementChild.cloneNode(true)
    el.dataset.state = 'open'
    menuRoot.append(el)
    const r = trigger.getBoundingClientRect()
    const w = el.offsetWidth
    const h = el.offsetHeight
    const left = Math.max(8, Math.min(innerWidth - w - 8, r.right - w))
    el.style.left = left + 'px'
    if (phone) {
      el.style.top = r.top - 8 - h + 'px'
      el.style.transformOrigin = 'bottom right'
    } else {
      el.style.top = r.bottom + 8 + 'px'
      el.style.transformOrigin = 'top right'
    }
    trigger.setAttribute('aria-expanded', 'true')
    menu = { el, trigger }
    ;(el.querySelector('.menu-item') || el).focus({ preventScroll: true })
    log('menu-open')
  }
  async function closeMenu(instant = false, focusTrigger = false) {
    if (!menu) return
    const m = menu
    menu = null
    m.trigger.setAttribute('aria-expanded', 'false')
    if (focusTrigger) m.trigger.focus({ preventScroll: true })
    if (instant) return void m.el.remove()
    m.el.dataset.state = 'closed'
    log('menu-close')
    await settled(m.el)
    m.el.remove()
  }
  document.addEventListener('pointerdown', (e) => {
    if (menu && !menu.el.contains(e.target) && !menu.trigger.contains(e.target)) closeMenu()
  })
  // A fixed menu would stay put while its trigger scrolls away, so scrolling the page closes it.
  document.addEventListener(
    'scroll',
    (e) => {
      if (menu && !(e.target instanceof Node && menu.el.contains(e.target))) closeMenu()
    },
    { capture: true, passive: true },
  )
  menuRoot.addEventListener('click', (e) => {
    if (e.target.closest('.menu-item')) closeMenu(false, true) // the items do nothing
  })
  menuRoot.addEventListener('keydown', (e) => {
    const items = $$('.menu-item', menu?.el ?? menuRoot)
    const i = items.indexOf(document.activeElement)
    if (e.key === 'ArrowDown') (e.preventDefault(), items[(i + 1) % items.length].focus())
    else if (e.key === 'ArrowUp') (e.preventDefault(), items[(i - 1 + items.length) % items.length].focus())
    else if (e.key === 'Home') (e.preventDefault(), items[0].focus())
    else if (e.key === 'End') (e.preventDefault(), items[items.length - 1].focus())
    else if (e.key === 'Tab') closeMenu()
  })

  /* ---------- Toasts ---------- */
  const toastBox = $('.toasts')
  const toasts = []
  function pushToast(text, action) {
    const el = document.createElement('div')
    el.className = 'toast'
    el.setAttribute('role', 'status')
    el.dataset.state = 'open'
    el.tabIndex = -1
    const span = document.createElement('span')
    span.textContent = text
    el.append(span)
    const rec = { el, text, action: !!action, life: ms(action ? '--toast-life-action' : '--toast-life'), at: performance.now(), closed: false, hold: 0 }
    if (action) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 't-action'
      b.textContent = action.label
      b.addEventListener('click', () => action.run())
      el.append(b)
    }
    toastBox.append(el)
    toasts.push(rec)
    T.toasts.push({ text, life: rec.life, at: rec.at, action: !!action })
    // At most three show: the oldest leaves.
    const open = toasts.filter((t) => !t.closed)
    if (open.length > 3) closeToast(open[0])
    rec.remaining = rec.life
    const arm = () => {
      rec.started = performance.now()
      rec.timer = setTimeout(() => closeToast(rec), rec.remaining)
    }
    const pause = () => {
      if (rec.closed || rec.hold++ > 0) return
      clearTimeout(rec.timer)
      rec.remaining -= performance.now() - rec.started
    }
    const resume = () => {
      if (rec.closed || --rec.hold > 0) return
      rec.hold = 0
      arm()
    }
    // All of them stay while hovered or focused.
    el.addEventListener('pointerenter', (e) => e.pointerType === 'mouse' && pause())
    el.addEventListener('pointerleave', (e) => e.pointerType === 'mouse' && resume())
    el.addEventListener('focusin', pause)
    el.addEventListener('focusout', (e) => !el.contains(e.relatedTarget) && resume())
    // On touch a toast swipes sideways: it follows the finger 1:1, and leaves past 40% of its width or on a quick flick.
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' || rec.closed || e.target.closest('.t-action')) return
      const g = { id: e.pointerId, x0: e.clientX, dx: 0, last: e.clientX, lt: e.timeStamp, v: 0, drag: false }
      pause()
      const onMove = (m) => {
        if (m.pointerId !== g.id) return
        g.dx = m.clientX - g.x0
        if (!g.drag && Math.abs(g.dx) < 6) return
        if (!g.drag) {
          g.drag = true
          try {
            el.setPointerCapture(g.id)
          } catch {} // a pointer that has already gone can't be captured; the swipe still works from the events it sent
        }
        g.v = (m.clientX - g.last) / Math.max(1, m.timeStamp - g.lt)
        g.last = m.clientX
        g.lt = m.timeStamp
        el.style.transform = `translateX(${g.dx}px)`
        el.style.opacity = String(1 - Math.min(1, Math.abs(g.dx) / el.offsetWidth))
      }
      const onEnd = async (u) => {
        if (u.pointerId !== g.id) return
        el.removeEventListener('pointermove', onMove)
        el.removeEventListener('pointerup', onEnd)
        el.removeEventListener('pointercancel', onEnd)
        const w = el.offsetWidth
        const away = u.type === 'pointerup' && g.drag && (Math.abs(g.dx) > 0.4 * w || Math.abs(g.v) > px('--sheet-dismiss-speed'))
        const op = Number(el.style.opacity || 1)
        if (!away) {
          resume()
          if (!g.drag) return
          el.style.transform = ''
          el.style.opacity = ''
          if (!reducedQ.matches) el.animate([{ transform: `translateX(${g.dx}px)`, opacity: op }, { transform: 'none', opacity: 1 }], { duration: ms('--dur-base'), easing: tok('--ease-enter'), id: 'p-toast-return' })
          return
        }
        el.dataset.swiped = ''
        const dir = g.dx < 0 ? -1 : 1
        const to = reducedQ.matches ? { transform: `translateX(${g.dx}px)`, opacity: 0 } : { transform: `translateX(${dir * w}px)`, opacity: 0 }
        const f = el.animate([{ transform: `translateX(${g.dx}px)`, opacity: op }, to], {
          duration: ms('--dur-base-exit'),
          easing: tok(reducedQ.matches ? '--ease-fade' : '--ease-exit'),
          fill: 'forwards',
          id: 'p-toast-swipe',
        })
        log('toast-swipe', { text: rec.text })
        await f.finished
        closeToast(rec)
      }
      el.addEventListener('pointermove', onMove)
      el.addEventListener('pointerup', onEnd)
      el.addEventListener('pointercancel', onEnd)
    })
    arm()
    log('toast', { text })
    return rec
  }
  async function closeToast(rec) {
    if (rec.closed) return
    rec.closed = true
    clearTimeout(rec.timer)
    const el = rec.el
    const sibs = $$('.toast', toastBox).filter((t) => t !== el && t.dataset.state !== 'closed')
    const before = new Map(sibs.map((t) => [t, t.getBoundingClientRect().top]))
    const r = el.getBoundingClientRect()
    // The leaving toast lets go of its place, and the ones above it close the gap over --dur-base.
    Object.assign(el.style, { position: 'fixed', top: r.top + 'px', left: r.left + 'px', width: r.width + 'px', bottom: 'auto' })
    el.dataset.state = 'closed'
    log('toast-out', { text: rec.text })
    if (!reducedQ.matches) {
      sibs.forEach((t) => {
        const dy = before.get(t) - t.getBoundingClientRect().top
        if (dy) t.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: ms('--dur-base'), easing: tok('--ease-enter'), id: 'p-toast-gap' })
      })
    }
    await settled(el)
    el.remove()
    toasts.splice(toasts.indexOf(rec), 1)
  }

  /* ---------- Tooltips on disabled buttons ---------- */
  let tip = null
  const hideTip = () => {
    tip?.remove()
    tip = null
  }
  const showTip = (el) => {
    hideTip()
    tip = document.createElement('span')
    tip.className = 'tip p-tip'
    tip.setAttribute('role', 'tooltip')
    tip.textContent = el.dataset.tip
    document.body.append(tip)
    const r = el.getBoundingClientRect()
    tip.style.top = r.bottom + 8 + 'px'
    tip.style.left = Math.max(8, Math.min(innerWidth - tip.offsetWidth - 8, r.left + r.width / 2 - tip.offsetWidth / 2)) + 'px'
  }
  document.addEventListener('pointerover', (e) => {
    const el = e.target.closest?.('[aria-disabled="true"][data-tip]')
    if (el && e.pointerType === 'mouse') showTip(el)
  })
  document.addEventListener('pointerout', (e) => e.target.closest?.('[aria-disabled="true"][data-tip]') && hideTip())
  document.addEventListener('focusin', (e) => e.target.matches?.('[aria-disabled="true"][data-tip]') && showTip(e.target))
  document.addEventListener('focusout', hideTip)

  /* ---------- Clicks and keys ---------- */
  document.addEventListener('click', (e) => {
    const trig = e.target.closest('[data-menu]')
    if (trig && !trig.closest('.scrim')) {
      e.preventDefault()
      if (menu && menu.trigger === trig) closeMenu(false, true)
      else openMenu(trig)
      return
    }
    const b = e.target.closest('[data-act]')
    if (!b || b.closest('.scrim') || b.closest('.p-menu') || b.getAttribute('aria-disabled') === 'true') return
    if (b.hasAttribute('data-guard')) return // inside --tap-guard of its label changing: nothing happens
    const act = b.dataset.act
    if (act === 'pause' && !state.paused) openLayer('d1', b)
    else if (act === 'unpause' && state.paused) openLayer('d2', b)
    else if (act === 'actions' && state.paused) openLayer('actions', b)
    // Stop, Raise, Roll back, Acknowledge, Resolve, Assign and Tag are inert.
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (menu) return void closeMenu(false, true)
      const top = layers[layers.length - 1]
      if (top) dismiss(top)
      return
    }
    // Alt+T focuses the newest toast.
    if (e.altKey && e.code === 'KeyT') {
      const rec = [...toasts].reverse().find((t) => !t.closed)
      if (rec) {
        e.preventDefault()
        ;(rec.el.querySelector('.t-action') || rec.el).focus({ preventScroll: true })
      }
    }
  })
  const reflow = () => {
    closeMenu(true)
    render(current, current)
  }
  wideQ.addEventListener('change', reflow)
  phoneQ.addEventListener('change', reflow)

  /* ---------- Start ---------- */
  render(parse(), null)
})()
