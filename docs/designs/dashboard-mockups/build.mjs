// Generates every mockup page (plain HTML + CSS) from one source, so the shell, badges and charts stay identical.
// Run: node build.mjs   (reads the brand SVGs from apps/docs, writes the .html files next to this script)
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..')
const out = (name, html) => writeFileSync(join(here, name), html)

/* ------------------------------------------------------------------ brand symbols */
const logoSvg = readFileSync(join(repo, 'apps/docs/public/logo.svg'), 'utf8')
const logoBody = logoSvg
  .replace(/^[\s\S]*?<\/title>/, '')
  .replace(/<\/svg>\s*$/, '')
  .replaceAll('#0b1020', 'currentColor')
  .replaceAll('#1d5cff', 'var(--tq-spark)')
// The real Torq wordmark (apps/docs/public/logo.svg), the same drawing the docs header uses.
const symbols = () =>
  `<svg width="0" height="0" style="position:absolute" aria-hidden="true" focusable="false"><defs>` +
  `<symbol id="logo" viewBox="-2 11.5 241.6 64.4">${logoBody}</symbol>` +
  `</defs></svg>`

/* ------------------------------------------------------------------ Lucide icons (ISC licence) */
const P = {
  'triangle-alert':
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  pause: '<rect x="14" y="3" width="5" height="18" rx="1"/><rect x="5" y="3" width="5" height="18" rx="1"/>',
  square: '<rect width="18" height="18" x="3" y="3" rx="2"/>',
  'circle-check': '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  box: '<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  'message-square': '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  'chevron-left': '<path d="m15 18-6-6 6-6"/>',
  'chevron-right': '<path d="m9 18 6-6-6-6"/>',
  'chevrons-up-down': '<path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/>',
  ellipsis: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  inbox:
    '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  menu: '<line x1="4" x2="20" y1="12" y2="12"/><line x1="4" x2="20" y1="6" y2="6"/><line x1="4" x2="20" y1="18" y2="18"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  'arrow-right': '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
  'chevron-up': '<path d="m18 15-6-6-6 6"/>',
  loader: '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>',
  command: '<path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3"/>',
  'trending-up': '<path d="M16 7h6v6"/><path d="m22 7-8.5 8.5-5-5L2 17"/>',
  search: '<path d="m21 21-4.34-4.34"/><circle cx="11" cy="11" r="8"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  'undo-2': '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  package:
    '<path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z"/><path d="M12 22V12"/><polyline points="3.29 7 12 12 20.71 7"/><path d="m7.5 4.27 9 5.15"/>',
  'wifi-off':
    '<path d="M12 20h.01"/><path d="M8.5 16.429a5 5 0 0 1 7 0"/><path d="M5 12.859a10 10 0 0 1 5.17-2.69"/><path d="M19 12.859a10 10 0 0 0-2.007-1.523"/><path d="M2 8.82a15 15 0 0 1 4.177-2.643"/><path d="M22 8.82a15 15 0 0 0-11.288-3.764"/><path d="m2 2 20 20"/>',
  'user-round': '<circle cx="12" cy="8" r="5"/><path d="M20 21a8 8 0 0 0-16 0"/>',
  keyboard:
    '<path d="M10 8h.01"/><path d="M12 12h.01"/><path d="M14 8h.01"/><path d="M16 12h.01"/><path d="M18 8h.01"/><path d="M6 8h.01"/><path d="M7 16h10"/><path d="M8 12h.01"/><rect width="20" height="16" x="2" y="4" rx="2"/>',
  'log-out': '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/>',
  'key-round':
    '<path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/>',
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
}
const ic = (n, s = 16, w = 1.5, cls = '') =>
  `<svg${cls ? ` class="${cls}"` : ''} width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${(
    (w * 24) /
    s
  ).toFixed(3)}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[n]}</svg>`
const arrow = (s = 12) => `<span class="arrow">${ic('arrow-right', s, 1.5)}</span>`

/* ------------------------------------------------------------------ sample data (5 Dec 2026) */
const TODAY = new Date(Date.UTC(2026, 11, 5))
const day = (back) => new Date(TODAY.getTime() - back * 86400000)
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const dShort = (d) => `${d.getUTCDate()} ${MON[d.getUTCMonth()]}`
const dLong = (d) => `${WD[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]} (UTC)`
const NBSP = ' '
const SVC = '<span class="mono-12">svc:github-actions</span>'
const CHI = (n) => `<span class="ch-inl">${n}</span>`

const ID = {
  new: '01JG8Q2M…',
  live: '01JF8K3P…',
  s3: '01JE4T6H…',
  s4: '01JD9X2B…',
  and: '01JF8K9T…',
  beta: '01JE2R5W…',
  betaNew: '01JH2V7C…',
}

function wilson(f, n, z = 1.96) {
  const p = f / n
  const d = 1 + (z * z) / n
  const c = (p + (z * z) / (2 * n)) / d
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d
  return [Math.max(0, c - h) * 100, (c + h) * 100]
}
const pct1 = (v) => v.toFixed(1) + '%'
const interval = (f, n) => {
  const [lo, hi] = wilson(f, n)
  return `(${lo.toFixed(1)}–${hi.toFixed(1)})`
}

/* ------------------------------------------------------------------ small components */
const esc = (s) => s
const ini = (name, size = '', t) => {
  const words = name.trim().split(/\s+/)
  const letters = (words.length > 1 ? words[0][0] + words[1][0] : name.slice(0, 2)).toUpperCase()
  const h = t ?? ([...name].reduce((a, c) => a + c.charCodeAt(0), 0) % 5) + 1
  return `<span class="ini${size ? ' s' + size : ''}" data-t="${h}" aria-hidden="true">${letters}</span>`
}
const ring = (pct) => {
  const c = 2 * Math.PI * 5.25
  return `<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><circle class="ring-track" cx="6" cy="6" r="5.25" stroke-width="1.5"/><circle class="ring-arc" cx="6" cy="6" r="5.25" stroke-width="1.5" stroke-dasharray="${((c * pct) / 100).toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 6 6)"/></svg>`
}
const badge = (kind, o = {}) => {
  const pct = o.pct
  const tag = o.href ? 'a' : 'span'
  const href = o.href ? ` href="${o.href}"` : ''
  const extra = o.cls ? ' ' + o.cls : ''
  const map = {
    stopped: ['b-neutral', ic('square', 12, 1.75), 'Stopped'],
    paused: ['b-warn', ic('pause', 12, 1.75), `Paused at${NBSP}${pct}%`],
    rolling: ['b-info', ring(pct), `Rolling out${NBSP}${pct}%`],
    live: ['b-good', ic('circle-check', 12, 1.75), 'Live'],
    embedded: ['b-neutral', ic('box', 12, 1.75), 'Embedded'],
    alert: ['b-crit', ic('triangle-alert', 12, 1.75), 'Alert'],
    reminder: ['b-neutral', ic('clock', 12, 1.75), 'Reminder'],
    report: ['b-info', ic('message-square', 12, 1.75), 'Report'],
  }
  const [c, i, label] = map[kind]
  return `<${tag} class="badge ${c}${extra}"${href}>${i}${o.label ?? label}</${tag}>`
}
const btn = (label, o = {}) => {
  const v = o.v ?? 'secondary'
  const cls = ['btn', 'btn-' + v, o.icon ? 'has-icon' : '', o.cls ?? ''].filter(Boolean).join(' ')
  const attrs = (o.attrs ?? '') + (o.disabled ? ' aria-disabled="true"' : '') + (o.busy ? ' aria-busy="true"' : '')
  const href = o.href ? ` href="${o.href}"` : ''
  const tag = o.href ? 'a' : 'button'
  const type = o.href ? '' : ' type="button"'
  return `<${tag} class="${cls}"${href}${type}${attrs}>${o.icon ?? ''}${label}</${tag}>`
}
const iconBtn = (name, label, o = {}) =>
  `<button type="button" class="btn btn-${o.v ?? 'ghost'} btn-icon ${o.cls ?? ''}" aria-label="${label}"${o.attrs ?? ''}>${ic(name, 16, 1.5)}</button>`
const rid = (id, o = {}) => {
  const body = `${id}`
  return o.link === false
    ? `<span class="rid">${body}</span>`
    : `<a class="rid" href="${o.href ?? 'release.html'}">${body}</a>${o.copy ? `<span class="rid-copy">${ic('copy', 12, 1.5)}</span>` : ''}`
}
const fr = (f, n) => {
  if (n < 20)
    return `<span class="fr small num" title="Small sample, ${f} of ${n}" aria-label="Small sample, ${f} of ${n}">${f}${NBSP}of${NBSP}${n}</span>`
  const rate = (f / n) * 100
  const [lo, hi] = wilson(f, n)
  return `<span class="fr num" title="${rate.toFixed(1)}%, 95% interval ${lo.toFixed(1)} to ${hi.toFixed(1)}, ${f} of ${n}"><b>${pct1(rate)}</b><i>(${lo.toFixed(1)}–${hi.toFixed(1)})</i></span>`
}
const back = (label, href) => `<a class="backlink" href="${href}">‹${NBSP}${label}</a>`
const sectionHead = (title, right = '', cls = '') =>
  `<div class="h-section${cls ? ' ' + cls : ''}"><h2 class="t-section">${title}</h2>${right}</div>`

/* ------------------------------------------------------------------ shell */
const OPEN_ITEMS = 8
// Open alert items per project, for the switcher: my-app has #12 and #3, field-app has #7.
const ALERTS_BY_PROJECT = { 'my-app': 2, 'field-app': 1 }
const kbdCmd = `<kbd>${ic('command', 10, 1.5)}</kbd>`
const accountMenu = ({ name = 'Chakra', role = 'Owner' } = {}) => `<div class="menu menu-pop acct-menu" role="menu" aria-label="Account">
  <div class="menu-head"><b>${name}</b>${role}</div>
  <div class="menu-sep"></div>
  <div class="menu-theme"><div class="tg" role="group" aria-label="Theme"><span class="th-l">Light</span><span class="th-d">Dark</span><span>System</span></div></div>
  <div class="menu-sep"></div>
  <div class="menu-item">${ic('keyboard', 16, 1.5)}Keyboard shortcuts<kbd>?</kbd></div>
  <div class="menu-item"><span class="gutter" aria-hidden="true"></span>Shortcuts<span class="switch on" role="switch" aria-checked="true" style="margin-left:auto"></span></div>
  <div class="menu-item">${ic('key-round', 16, 1.5)}Passkeys</div>
  <div class="menu-item">${ic('terminal', 16, 1.5)}Tokens</div>
  <div class="menu-sep"></div>
  <div class="menu-item">${ic('log-out', 16, 1.5)}Sign out</div>
</div>`
const switcherMenu = (current = 'my-app') => `<div class="menu menu-pop sw-menu" role="menu" aria-label="Projects">
  <div class="menu-item${current === '' ? ' hi' : ''}">All projects</div>
  <div class="menu-sep"></div>
  ${['my-app', 'field-app']
    .map(
      (p) =>
        `<div class="menu-item${p === current ? ' hi' : ''}"><span class="mi-name">${p}</span><span class="menu-end">${p === current ? ic('check', 12, 1.75) : ''}${ALERTS_BY_PROJECT[p] ? `<span class="count crit num">${ALERTS_BY_PROJECT[p]}</span>` : ''}</span></div>`,
    )
    .join('')}
</div>`
function topbar(active = '', o = {}) {
  const alerts = o.alerts ?? OPEN_ITEMS
  const link = (label, href, key, extra = '') =>
    `<a class="toplink${active === key ? ' active' : ''}" href="${href}">${label}${extra}</a>`
  const trail = (o.trail ?? [])
    .map(
      (t, i, a) =>
        `<span class="sep" aria-hidden="true"></span><a class="trail-part${t.mono ? ' mono-id' : ''}${i === a.length - 1 ? ' cur' : ''}" href="${t.href}">${t.label}</a>`,
    )
    .join('')
  const sw = o.menu === 'switcher'
  const ac = o.menu === 'account'
  return `<header class="topbar"><div class="topbar-in">
<a class="mark-link" href="projects.html" aria-label="Torq, projects"><svg class="mark" viewBox="-2 11.5 241.6 64.4" aria-hidden="true"><use href="#logo"/></svg></a><span class="sep" aria-hidden="true"></span>
<span class="anchor"><button type="button" class="btn btn-ghost switcher has-icon" aria-haspopup="menu" aria-expanded="${sw}" style="padding:0 8px 0 12px"><span>${o.project ?? 'All projects'}</span>${ic('chevrons-up-down', 12, 1.5)}</button>${sw ? switcherMenu(o.project ?? '') : ''}</span>${trail ? `<span class="trail">${trail}</span>` : ''}
<nav class="toplinks" aria-label="Main">${link('Inbox', 'inbox.html', 'inbox', alerts ? `<span class="count crit num">${alerts}</span>` : '')}${link('Feedback', 'feedback.html', 'feedback')}${link('Announcements', 'announcements.html', 'announcements')}${link('Settings', 'settings-projects.html', 'settings')}<span class="anchor acct-anchor"><button type="button" class="topright-ini" aria-label="Account" aria-haspopup="menu" aria-expanded="${ac}" style="display:flex;border-radius:14px">${ini(o.who ?? 'Chakra', '', 2)}</button>${ac ? accountMenu({ name: o.who ?? 'Chakra', role: o.role ?? 'Owner' }) : ''}</span></nav>
<div class="topbar-phone"><a class="iconbtn44" href="inbox.html" aria-label="Inbox, ${alerts} open">${ic('inbox', 20, 1.5)}${alerts ? `<span class="count crit num">${alerts}</span>` : ''}</a><button type="button" class="iconbtn44" aria-label="Menu">${ic('menu', 20, 1.5)}</button></div>
</div></header>`
}
const checksBanner = () =>
  `<div class="banner" role="status">${ic('triangle-alert', 16, 1.5)}<span>Checks haven’t run since${NBSP}10:42.</span><a href="settings-deployment.html">Deployment${ic('chevron-right', 12, 1.75)}</a></div>`
const offlineBanner = () =>
  `<div class="banner banner-off" role="status">${ic('wifi-off', 16, 1.5)}<span>You’re offline. Showing data from${NBSP}10:42.</span></div>`

const head = (title) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#f5f7fb">
<title>${title}</title>
<script>(function(){var t=new URLSearchParams(location.search).get('theme');if(t==='dark'){document.documentElement.setAttribute('data-theme','dark');var m=document.querySelector('meta[name=theme-color]');if(m)m.content='#0b1020'}})()</script>
<link rel="stylesheet" href="tokens.css">
<link rel="stylesheet" href="mockup.css">
</head>`

function page({ title, active, body, banner = false, extraBody = '', bodyClass = '', bar = '', alerts, project, trail, who, role, menu }) {
  return `${head(title)}
<body class="${bodyClass}">
<a class="skip btn btn-primary" href="#main">Skip to content</a>
${symbols()}
${topbar(active, { alerts, project, trail, who, role, menu })}
<div class="frame">
${banner === 'offline' ? offlineBanner() : banner ? checksBanner() : ''}
<main id="main" class="page">
${body}
</main>
</div>
${bar}
${extraBody}
</body>
</html>
`
}

/* ------------------------------------------------------------------ charts */
let chartN = 0
const SER_TEXT = {
  s1: 'var(--tq-series-1)',
  s2: 'var(--tq-series-2)',
  s3: 'var(--tq-series-3)',
  so: 'var(--tq-series-older)',
  ss: 'var(--muted-foreground)',
}
/* Chart events: the state badges' icons in their icon colours, marked in a 16 px lane above the plot. */
const EV = {
  rollout: { cls: 'ev-info', label: 'Rollout raised' },
  paused: { cls: 'ev-warn', icon: 'pause', label: 'Paused' },
  unpaused: { cls: 'ev-info', icon: 'play', label: 'Unpaused' },
  stopped: { cls: 'ev-neutral', icon: 'square', label: 'Stopped' },
  enabled: { cls: 'ev-info', icon: 'play', label: 'Re-enabled' },
  rollback: { cls: 'ev-neutral', icon: 'undo-2', label: 'Rolled back' },
  opened: { cls: 'ev-crit', icon: 'triangle-alert', label: 'Alert opened' },
  resolved: { cls: 'ev-neutral', icon: 'check', label: 'Alert resolved' },
}
const glyph = (kind, pct = 10) => {
  const g = EV[kind]
  return g.icon ? ic(g.icon, 12, 1.75, `ev-g ${g.cls}`) : ring(pct).replace('<svg ', `<svg class="ev-g ${g.cls}" `)
}
// A chip is Kbd-sized: 16 px high, the count in 11/16 500, with a critical triangle first when an alert opened.
const chipW = (n, alert) => Math.max(16, 2 + 8 + (alert ? 14 : 0) + String(n).length * 6.6)

function chart(o) {
  const id = `h${++chartN}`
  const { W, plotH, N, series = [], yMax, ticks, fmtY = (v) => v, still = 2, xIdx, xLab, aria, labels = false } = o
  const l = 40
  const r = o.r ?? 8
  const lane = 16
  const t = 8 + lane
  const H = t + plotH + 28
  const plotW = W - l - r
  const step = plotW / (N - 1)
  const X = (i) => l + i * step
  const Y = (v) => t + plotH * (1 - v / yMax)
  const base = t + plotH
  let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${aria}">`
  s += `<defs><pattern id="${id}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(12)"><line class="ch-hatch-line" x1="0.5" y1="0" x2="0.5" y2="6"/></pattern></defs>`
  // The band starts at the last complete day and ends at the plot's right edge, where the last point sits.
  const bx = X(N - still - 1)
  const right = l + plotW
  if (o.skeleton) {
    // A loading chart: the empty lane, then the plot rectangle with the hatch. No axis text, no line.
    s += `<rect class="ch-skel" x="${l}" y="${t}" width="${plotW}" height="${plotH}" rx="4"/><rect x="${l}" y="${t}" width="${plotW}" height="${plotH}" rx="4" fill="url(#${id})" opacity="0.5"/></svg>`
    return { svg: s, X, Y, W, H, base, t }
  }
  s += `<rect x="${bx.toFixed(1)}" y="${t}" width="${(right - bx).toFixed(1)}" height="${plotH}" fill="url(#${id})"/>`
  // On a narrow band the pad hangs off the right edge, so the words never leave the plot.
  const tight = right - bx < 80
  const showLabel = !(tight && o.hideTight)
  const padX = tight ? right - 74 : bx
  if (showLabel) s += `<rect class="ch-pad" x="${padX.toFixed(1)}" y="${t + 2}" width="74" height="14" rx="2"/>`
  s += `<line class="ch-edge" x1="${bx.toFixed(1)}" x2="${bx.toFixed(1)}" y1="${t}" y2="${base}"/>`
  if (showLabel)
    s += tight
      ? `<text class="ch-still" x="${(right - 4).toFixed(1)}" y="${t + 13}" text-anchor="end">Still arriving</text>`
      : `<text class="ch-still" x="${(bx + 6).toFixed(1)}" y="${t + 13}">Still arriving</text>`
  for (const v of ticks) {
    const y = Y(v)
    s += `<line class="ch-grid" x1="${l}" x2="${l + plotW}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}"/>`
    s += `<text class="ch-axis" x="${l - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end">${fmtY(v)}</text>`
  }
  s += `<line class="ch-base" x1="${l}" x2="${l + plotW}" y1="${base}" y2="${base}"/>`
  s += `<text class="ch-axis" x="${l - 8}" y="${base + 4}" text-anchor="end">0</text>`
  xIdx.forEach((i, k) => {
    const last = k === xIdx.length - 1
    s += `<text class="ch-axis" x="${(last ? right : X(i)).toFixed(1)}" y="${base + 20}" text-anchor="${last ? 'end' : 'middle'}">${xLab[k]}${last ? ' UTC' : ''}</text>`
  })
  // Event guides: one more gridline, from 2 px under the mark to the baseline. A hovered mark's guide is rule-strong.
  const days = new Map()
  for (const e of o.events ?? []) days.set(e.i, [...(days.get(e.i) ?? []), e])
  for (const [i] of days)
    s += `<line class="ch-guide${o.hoverDay === i ? ' on' : ''}" x1="${X(i).toFixed(1)}" x2="${X(i).toFixed(1)}" y1="${t - 2}" y2="${base}"/>`
  if (o.threshold != null) {
    const y = Y(o.threshold)
    s += `<line class="ch-threshold" x1="${l}" x2="${l + plotW}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}"/>`
  }
  // The previous release's level: a 1 px solid neutral line under the series and the band, over the grid.
  if (o.prevLevel != null && o.prevLevel <= yMax) {
    const y = Y(o.prevLevel)
    s += `<line class="ch-prev" x1="${l}" x2="${l + plotW}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}"/>`
  }
  if (o.band) {
    const pts = o.band.map((b, i) => (b ? [i, b[0], b[1]] : null)).filter(Boolean)
    const up = pts.map(([i, , hi]) => `${X(i).toFixed(1)},${Y(Math.min(hi, yMax)).toFixed(1)}`)
    const dn = pts.map(([i, lo]) => `${X(i).toFixed(1)},${Y(lo).toFixed(1)}`).reverse()
    s += `<polygon class="ch-f1" fill-opacity="0.1" points="${[...up, ...dn].join(' ')}"/>`
  }
  const ends = []
  for (const se of series) {
    const pts = se.data.map((v, i) => (v == null ? null : [i, v]))
    const solid = pts.filter((p) => p && p[0] < N - still)
    const dashedIdx = pts.filter((p) => p && p[0] >= N - still - 1)
    const path = (arr) => arr.map((p, k) => `${k ? 'L' : 'M'}${X(p[0]).toFixed(1)} ${Y(p[1]).toFixed(1)}`).join('')
    if (se.area) {
      const all = pts.filter(Boolean)
      s += `<path class="ch-f1" fill-opacity="0.08" d="${path(all)}L${X(all.at(-1)[0]).toFixed(1)} ${base}L${X(all[0][0]).toFixed(1)} ${base}Z"/>`
    }
    const dash = se.dashed ? ' ch-dash' : ''
    if (solid.length > 1) s += `<path class="ch-line ch-${se.k}${dash}" d="${path(solid)}"/>`
    if (dashedIdx.length > 1) s += `<path class="ch-line ch-${se.k} ch-dash" d="${path(dashedIdx)}"/>`
    const last = pts.filter(Boolean).at(-1)
    if (last) {
      s += `<circle class="ch-f${se.k.replace('s', '')} ch-ring" cx="${X(last[0]).toFixed(1)}" cy="${Y(last[1]).toFixed(1)}" r="3" style="paint-order:stroke"/>`
      if (labels && se.label) ends.push({ se, x: X(last[0]), y: Y(last[1]), text: se.label })
    }
  }
  if (ends.length) {
    const sorted = ends.sort((a, b) => a.y - b.y)
    const gap = 16
    sorted.forEach((e, i) => {
      e.ty = i ? Math.max(e.y, sorted[i - 1].ty + gap) : e.y
    })
    const limit = base - 6
    if (sorted.at(-1).ty > limit) {
      sorted.at(-1).ty = limit
      for (let i = sorted.length - 2; i >= 0; i--) sorted[i].ty = Math.min(sorted[i].ty, sorted[i + 1].ty - gap)
    }
    for (const e of sorted) {
      const lx = e.x + 12
      if (Math.abs(e.ty - e.y) > 1)
        s += `<line class="ch-leader" x1="${(e.x + 5).toFixed(1)}" y1="${e.y.toFixed(1)}" x2="${(lx - 3).toFixed(1)}" y2="${e.ty.toFixed(1)}"/>`
      s += `<line class="ch-line ch-${e.se.k}${e.se.dashed ? ' ch-dash' : ''}" x1="${lx.toFixed(1)}" x2="${(lx + 10).toFixed(1)}" y1="${e.ty.toFixed(1)}" y2="${e.ty.toFixed(1)}"/>`
      s += `<text class="ch-label" x="${(lx + 15).toFixed(1)}" y="${(e.ty + 4).toFixed(1)}" style="fill:${SER_TEXT[e.se.k]}">${e.text}</text>`
    }
  }
  if (o.cross != null) {
    const cx = X(o.cross)
    s += `<line class="ch-cross" x1="${cx.toFixed(1)}" x2="${cx.toFixed(1)}" y1="${t}" y2="${base}"/>`
    for (const se of series) {
      const v = se.data[o.cross]
      if (v != null)
        s += `<circle class="ch-f${se.k.replace('s', '')} ch-ring" cx="${cx.toFixed(1)}" cy="${Y(v).toFixed(1)}" r="3.5" style="paint-order:stroke"/>`
    }
  }
  // The marks, last, so no line or band covers one. Each sits in the lane, its centre 10 px above the top gridline.
  // On the first or last day the mark shifts inward so it stays inside the panel's content, and the guide stays on the day.
  for (const [i, list] of days) {
    const cy = t - 10
    if (list.length === 1) {
      const e = list[0]
      const gx = Math.min(Math.max(X(i), 6), W - 6)
      s += `<g class="ev" transform="translate(${(gx - 6).toFixed(1)} ${cy - 6})" role="img" aria-label="${e.aria}">${glyph(e.kind, e.pct)}</g>`
    } else {
      const alert = list.some((e) => e.kind === 'opened')
      const w = chipW(list.length, alert)
      const x = Math.min(Math.max(X(i) - w / 2, 0), W - w)
      s += `<g class="ev" role="img" aria-label="${list.length} events, ${dShort(day(N - 1 - i))}"><rect class="ch-chip-box" x="${(x + 0.5).toFixed(1)}" y="${cy - 8 + 0.5}" width="${(w - 1).toFixed(1)}" height="15" rx="3.5"/>`
      if (alert) s += `<g transform="translate(${(x + 5).toFixed(1)} ${cy - 6})">${ic('triangle-alert', 12, 1.75, 'ev-g ev-crit')}</g>`
      s += `<text class="ch-chip-n" x="${(x + 5 + (alert ? 14 : 0)).toFixed(1)}" y="${cy + 4}">${list.length}</text></g>`
    }
  }
  s += `</svg>`
  return { svg: s, X, Y, W, H, base, t }
}

/* release data: 7 days, 29 Nov to 5 Dec; the last two days are still arriving */
const RD = {
  n: [64, 88, 112, 126, 118, 96, 70],
  f: [1, 3, 6, 9, 12, 9, 5],
  downloads: [310, 220, 160, 130, 110, 60, 34],
  active: [98, 170, 246, 330, 412, 296, 168],
}
RD.rate = RD.n.map((n, i) => (RD.f[i] / n) * 100)
RD.band = RD.n.map((n, i) => wilson(RD.f[i], n))
RD.healthy = RD.n.map((n, i) => n - RD.f[i])
const relX = { xIdx: [0, 2, 4, 6], xLab: [dShort(day(6)), dShort(day(4)), dShort(day(2)), dShort(day(0))] }
const CROSS = 2
// The previous release, 01JF8K3P…: 22 failures in 5,512 launches over 14 days, so 0.4% (0.3–0.6). This release is 31 in 508,
// so its lower bound (4.3) is above the previous upper bound (0.6): "5.7 points higher".
const PREV = { f: 22, n: 5512 }
PREV.rate = (PREV.f / PREV.n) * 100
const PREV_ID8 = '01JF8K3P'
const ar = () => `${NBSP}${arrow()}${NBSP}`

/* The events of the story: rollout 1% → 5% on 3 Dec, then on 5 Dec the rollout to 10% and alert #12. After a pause or a stop
   the 5 Dec chip counts one more each. Times are UTC; the console's clock reads 10:56 on 5 Dec. */
const E = {
  r1: { i: 4, kind: 'rollout', pct: 5, sentence: `Rollout 1%${ar()}5%`, aria: 'Rollout 1% to 5%, Sam, Thursday 3 December, 16:20 UTC', who: 'Sam', time: '16:20' },
  r2: { i: 6, kind: 'rollout', pct: 10, sentence: `Rollout 5%${ar()}10%`, aria: 'Rollout 5% to 10%, Sam, Saturday 5 December, 09:48 UTC', who: 'Sam', time: '09:48' },
  op: { i: 6, kind: 'opened', sentence: 'Alert #12 opened', aria: 'Alert #12 opened, Failure-rate check, Saturday 5 December, 10:42 UTC', who: 'Failure-rate check', time: '10:42' },
  pa: { i: 6, kind: 'paused', pct: 10, sentence: 'Paused at 10%', aria: 'Paused at 10%, Failure-rate check, Saturday 5 December, 10:42 UTC', who: 'Failure-rate check', time: '10:42' },
  st: { i: 6, kind: 'stopped', sentence: 'Stopped', aria: 'Stopped, Sam, Saturday 5 December, 10:50 UTC', who: 'Sam', time: '10:50' },
}
// When this member pauses (the prototype), the pause is theirs, at 10:56.
const E_PA_YOU = { ...E.pa, aria: 'Paused at 10%, Chakra, Saturday 5 December, 10:56 UTC', who: 'Chakra', time: '10:56' }
const RELEASE_EVENTS = { rolling: [E.r1, E.r2, E.op], paused: [E.r1, E.r2, E.op, E.pa], stopped: [E.r1, E.r2, E.op, E.pa, E.st] }

const evRow = (e, rid8 = '') =>
  `<div class="evr">${glyph(e.kind, e.pct)}<div><div class="evs">${rid8 ? `<span class="mono-12 muted">${rid8}</span> ` : ''}${e.sentence}</div><div class="evw">${e.who}</div></div><span class="evt num">${e.time}</span></div>`

function releaseCharts({ story = 'rolling', alert = true, by, cross = CROSS, tipOn = 'downloads', hoverDay, noCross = false } = {}) {
  let events = alert ? RELEASE_EVENTS[story] : RELEASE_EVENTS[story].filter((e) => e.kind !== 'opened')
  if (by === 'you') events = events.map((e) => (e === E.pa ? E_PA_YOU : e))
  // y max: the largest of 2 x threshold, 1.2 x the highest rate, the highest upper bound and 1.2 x the previous release's rate,
  // capped at 4 x threshold
  const maxUp = Math.max(...RD.band.map((b) => b[1]))
  const yF = Math.ceil(Math.min(20, Math.max(10, 1.2 * Math.max(...RD.rate), maxUp, 1.2 * PREV.rate)) / 5) * 5
  if (maxUp > yF) console.warn(`failure band is clipped: upper ${maxUp.toFixed(1)} > ${yF}`)
  const mk = (title, o, tipRows) => {
    const wide = chart({ W: 576, plotH: 180, N: 7, ...relX, cross: noCross ? null : cross, events, hoverDay, ...o })
    const narrow = chart({ W: 311, plotH: 180, N: 7, ...relX, xIdx: [0, 3, 6], xLab: [dShort(day(6)), dShort(day(3)), dShort(day(0))], cross: noCross ? null : cross, events, hoverDay, ...o })
    return { title, wide, narrow, tipRows }
  }
  const last = (a) => a.at(-1)
  const dl = mk('Downloads', { series: [{ k: 's1', data: RD.downloads, area: true }], yMax: 360, ticks: [120, 240, 360], aria: `Downloads, 7 days, latest ${last(RD.downloads)}` }, [['Downloads', String(RD.downloads[cross])]])
  const hl = mk('Healthy first launches', { series: [{ k: 's1', data: RD.healthy, area: true }], yMax: 120, ticks: [40, 80, 120], aria: `Healthy first launches, 7 days, latest ${last(RD.healthy)}` }, [['Healthy launches', String(RD.healthy[cross])]])
  const ad = mk('Active devices', { series: [{ k: 's1', data: RD.active, area: true }], yMax: 480, ticks: [160, 320, 480], aria: `Active devices, 7 days, latest ${last(RD.active)}` }, [['Active devices', String(RD.active[cross])]])
  const fl = mk(
    'Failure rate',
    {
      series: [{ k: 's1', data: RD.rate }],
      band: RD.band,
      yMax: yF,
      ticks: Array.from({ length: yF / 5 }, (_, i) => (i + 1) * 5),
      fmtY: (v) => v + '%',
      threshold: 5,
      prevLevel: PREV.rate,
      aria: `Failure rate, 7 days, latest ${pct1(last(RD.rate))}. Previous release ${PREV_ID8} at ${pct1(PREV.rate)}.`,
    },
    [['Failure rate', pct1(RD.rate[cross])]],
  )
  // The crosshair and its dots show on every chart; the tooltip only on the one under the pointer. It sits 12 px right
  // of the crosshair, above the line, and flips to the left near the right edge. "n" belongs to a rate, so only a rate's
  // tooltip carries it. A day with events adds a rule and one row per event, at most five.
  const tip = (c, rows, n) => {
    const x = (c.X(cross) / c.W) * 100
    const top = ((c.t + 22) / c.H) * 100
    const flip = cross >= 5
    const here = events.filter((e) => e.i === cross)
    const evs = here.length
      ? `<div class="evsep"></div>${here.slice(0, 5).map((e) => evRow(e)).join('')}${here.length > 5 ? `<div class="evmore">and ${here.length - 5} more</div>` : ''}`
      : ''
    return `<div class="chart-tip${here.length ? ' has-ev' : ''}" style="left:calc(${x.toFixed(2)}% ${flip ? '-' : '+'} 12px);top:${top.toFixed(2)}%${flip ? ';transform:translateX(-100%)' : ''}"><div class="d num">${dLong(day(6 - cross))}</div>${rows.map(([a, b]) => `<div class="row"><i class="sw"></i><span>${a}</span><span class="v num">${b}</span></div>`).join('')}${n ? `<div class="n num">n = ${n}</div>` : ''}${evs}</div>`
  }
  const thrKey = `<span class="ckey thr"><svg width="12" height="2" viewBox="0 0 12 2" aria-hidden="true"><line class="ch-threshold" x1="0" x2="12" y1="1" y2="1"/></svg>Alert when the lower bound passes 5%</span>`
  const prevKey = `<a class="ckey prev" href="release.html"><svg width="12" height="2" viewBox="0 0 12 2" aria-hidden="true"><line class="ch-prev" x1="0" x2="12" y1="1" y2="1"/></svg>Previous release ${PREV_ID8}${NBSP}${pct1(PREV.rate)}</a>`
  const panel = (c, key, o = {}) => {
    const on = tipOn === key
    return `<section class="panel chart-panel" data-stable>${o.keys ? `<div class="ct-row"><h3 class="ct">${c.title}</h3><div class="ct-keys">${o.keys}</div></div>` : `<h3 class="ct">${c.title}</h3>`}<div class="chart-wrap"><div class="chart-wide">${c.wide.svg}${on ? tip(c.wide, c.tipRows, o.n) : ''}</div><div class="chart-narrow">${c.narrow.svg}${on ? tip(c.narrow, c.tipRows, o.n) : ''}</div></div></section>`
  }
  return `<div class="charts">${panel(dl, 'downloads')}${panel(hl, 'healthy')}${panel(ad, 'active')}${panel(fl, 'failure', { keys: prevKey + thrKey, n: RD.n[cross] })}</div>`
}

/* adoption by release: 14 days, 22 Nov to 5 Dec, 2 days still arriving. Labels show the latest complete day (3 Dec). */
const ADOPT = [
  ['s2', '01JF8K3P', [null, null, 4, 20, 40, 53, 59.5, 63.7, 67.2, 70.5, 72.9, 74.9, 74.0, 73.2]],
  ['s1', '01JG8Q2M', [null, null, null, null, null, null, null, 1.2, 3.6, 5.8, 6.9, 7.1, 7.0, 6.9]],
  ['s3', '01JE4T6H', [46, 48, 47, 34, 18, 9, 6.5, 5.6, 5.2, 4.9, 4.6, 4.3, 4.2, 4.1]],
  ['so', 'Older releases', [20, 19, 17, 15, 13, 11, 9, 7.5, 6, 4.8, 3.6, 2.8, 2.7, 2.6]],
  ['ss', 'Store build', [34, 33, 32, 31, 29, 27, 25, 22, 18, 14, 12, 10.9, 10.8, 10.6]],
]
// Events on the channel: each release's rollout steps, and alert #12 on the newest release.
const ADOPT_EVENTS = [
  { i: 3, kind: 'rollout', pct: 50, rid: '01JF8K3P', sentence: `Rollout 20%${ar()}50%`, aria: '01JF8K3P, rollout 20% to 50%, Sam, Wednesday 25 November, 11:05 UTC', who: 'Sam', time: '11:05' },
  { i: 5, kind: 'rollout', pct: 100, rid: '01JF8K3P', sentence: `Rollout 50%${ar()}100%`, aria: '01JF8K3P, rollout 50% to 100%, Sam, Friday 27 November, 15:30 UTC', who: 'Sam', time: '15:30' },
  { i: 11, kind: 'rollout', pct: 5, rid: '01JG8Q2M', sentence: `Rollout 1%${ar()}5%`, aria: '01JG8Q2M, rollout 1% to 5%, Sam, Thursday 3 December, 16:20 UTC', who: 'Sam', time: '16:20' },
  { i: 13, kind: 'rollout', pct: 10, rid: '01JG8Q2M', sentence: `Rollout 5%${ar()}10%`, aria: '01JG8Q2M, rollout 5% to 10%, Sam, Saturday 5 December, 09:48 UTC', who: 'Sam', time: '09:48' },
  { i: 13, kind: 'opened', rid: '01JG8Q2M', sentence: 'Alert #12 opened', aria: '01JG8Q2M, alert #12 opened, Failure-rate check, Saturday 5 December, 10:42 UTC', who: 'Failure-rate check', time: '10:42' },
]
function adoptionChart() {
  const N = 14
  const mkSeries = (withLabel) =>
    ADOPT.map(([k, name, data]) => ({ k, data, dashed: k === 'ss', label: withLabel ? `${name.replace('Older releases', 'Older releases')}${NBSP}${data[11].toFixed(1)}%` : null }))
  const common = {
    N,
    yMax: 100,
    ticks: [25, 50, 75, 100],
    fmtY: (v) => v + '%',
    aria:
      'Adoption by release, 14 days. Latest complete day: ' + ADOPT.map(([, n, d]) => `${n} ${d[11].toFixed(1)}%`).join(', '),
  }
  const xl = (idx) => ({ xIdx: idx, xLab: idx.map((i) => dShort(day(13 - i))) })
  const wide = chart({ W: 1200, plotH: 280, ...common, r: 150, labels: true, series: mkSeries(true), events: ADOPT_EVENTS, ...xl([0, 3, 6, 9, 13]) })
  const narrow = chart({ W: 311, plotH: 200, ...common, r: 8, labels: false, hideTight: true, series: mkSeries(false), events: ADOPT_EVENTS, ...xl([0, 6, 13]) })
  const legend = `<ul class="legend">${ADOPT.map(
    ([k, name, data]) =>
      `<li><svg width="16" height="8" aria-hidden="true"><line class="ch-line ch-${k}${k === 'ss' ? ' ch-dash' : ''}" x1="0" x2="16" y1="4" y2="4"/></svg><span>${name}</span><b class="num">${data[11].toFixed(1)}%</b></li>`,
  ).join('')}</ul>`
  const still = `<li><span class="sw-hatch" aria-hidden="true"></span><span>Still arriving</span><b class="num">${dShort(day(1)).split(' ')[0]}–${dShort(day(0))}</b></li>`
  return `<div class="chart-wide">${wide.svg}</div><div class="chart-narrow">${narrow.svg}${legend.replace('</ul>', still + '</ul>')}</div>`
}

/* ------------------------------------------------------------------ shared blocks */
const rolloutMeter = (pct, kind = '') =>
  `<div class="meter ${kind}" role="img" aria-label="Rollout ${pct}%"><div class="fill" style="width:${pct}%"></div></div>`
const footnote = `Based on active devices on 3${NBSP}Dec (UTC). Devices send counts late, so recent days change.`
const CH = (name) => `<span class="mono">${name}</span>`
const targetLine = `${ID.new}<span class="dot">·</span>ios/production`
const REL_TRAIL = [
  { label: 'ios/production', href: 'channel.html', mono: true },
  { label: ID.new, href: 'release.html', mono: true },
]

/* ------------------------------------------------------------------ release page (also the backdrop of the dialogs) */
// Three stories of the same release: rolling out (the default), paused (the failure-rate check paused it) and stopped.
const STORY = {
  rolling: { badge: () => badge('rolling', { pct: 10 }), meter: () => rolloutMeter(10) },
  paused: { badge: () => badge('paused', { pct: 10 }), meter: () => rolloutMeter(10, 'warn') },
  stopped: { badge: () => badge('stopped'), meter: () => rolloutMeter(10, 'stopped') },
}
const auditRow = (what, who, when) =>
  `<div class="audit-row"><span>${what}</span><span class="muted">${who}</span><span class="time muted num">${when}</span></div>`
const AUDIT_ROWS = {
  published: auditRow('Release published', SVC, `6${NBSP}days ago`),
  r1: auditRow(`Rollout 1%${ar()}5%`, 'Sam', `2${NBSP}days ago`),
  r2: auditRow(`Rollout 5%${ar()}10%`, 'Sam', `1${NBSP}hr. ago`),
  op: auditRow('Alert #12 opened', 'Failure-rate check', `14${NBSP}min. ago`),
  pa: auditRow('Paused at 10%', 'Failure-rate check', `14${NBSP}min. ago`),
  st: auditRow('Stopped', 'Sam', `6${NBSP}min. ago`),
}
const AUDIT_BY_STORY = {
  rolling: ['op', 'r2', 'r1', 'published'],
  paused: ['pa', 'op', 'r2', 'r1', 'published'],
  stopped: ['st', 'pa', 'op', 'r2', 'r1'],
}
// "You're offline." tooltip: shown on hover at desktop only (never on touch).
const offTip = (btnHtml) => `<span class="tipwrap">${btnHtml}<span class="tip tip-below" role="tooltip">You’re offline.</span></span>`
const releaseActions = (story, offline) => {
  const d = (k) => ({ disabled: offline, attrs: ` data-act="${k}"` })
  const lead = {
    rolling: `${btn('Stop release…', d('stop'))}${offline ? offTip(btn('Pause rollout…', { v: 'primary', ...d('pause') })) : btn('Pause rollout…', { v: 'primary', ...d('pause') })}`,
    // A paused release with an open alert has no filled button.
    paused: `${btn('Stop release…', d('stop'))}${btn('Raise rollout…', d('raise'))}${btn('Unpause rollout…', d('unpause'))}`,
    stopped: btn('Re-enable release…', d('reenable')),
  }[story]
  return `<span class="desk-btns">${lead}</span>${iconBtn('ellipsis', 'More actions', { v: 'secondary', attrs: ' data-menu="more" aria-haspopup="menu"' })}`
}
/* "Release actions by state": the allowed actions in table order, the primary (filled) one, and what the `…` menu holds.
   A phone's ActionBar holds the primary at 48 px; with no primary its box holds `Actions…`, which opens a sheet listing
   the allowed actions. `Stop release…` is never the bar's own button. `alert` is whether an alert is open. */
const ACT = {
  stop: ['square', 'Stop release…'],
  pause: ['pause', 'Pause rollout…'],
  raise: ['trending-up', 'Raise rollout…'],
  unpause: ['play', 'Unpause rollout…'],
  reenable: ['play', 'Re-enable release…'],
  rollback: ['undo-2', 'Roll back…'],
  copy: ['copy', 'Copy release id'],
}
const allowedActions = (story, alert) =>
  ({ rolling: alert ? ['stop', 'pause'] : ['stop', 'pause', 'raise'], paused: ['stop', 'raise', 'unpause'], stopped: ['reenable'], live: ['stop'] })[story]
const primaryAction = (story, alert) => (story === 'rolling' && alert ? 'pause' : story === 'paused' && !alert ? 'unpause' : null)
// What the `…` button holds on a phone: the rest of the allowed actions (Raise moves in beside an open alert), then Roll back and Copy.
const moreActions = (story, alert) => {
  const p = primaryAction(story, alert)
  const rest = p ? allowedActions(story, alert).filter((k) => k !== p) : []
  return [...rest, ...(story === 'rolling' && alert ? ['raise'] : []), 'rollback', 'copy']
}
const actRows = (keys) =>
  keys
    .map((k) => (k === '-' ? '<div class="menu-sep"></div>' : `<button type="button" class="act-row" role="menuitem" data-act="${k}">${ic(ACT[k][0], 16, 1.5)}<span>${ACT[k][1]}</span></button>`))
    .join('')
const releaseBar = (story = 'rolling', offline = false, alert = true) => {
  const p = primaryAction(story, alert)
  const lead = p
    ? btn(ACT[p][1], { v: 'primary', cls: 'btn-block', disabled: offline, attrs: ` data-act="${p}"` })
    : btn('Actions…', { cls: 'btn-block', disabled: offline, attrs: ' data-act="actions" aria-haspopup="dialog"' })
  return `<div class="actionbar" role="toolbar" aria-label="Release actions">${lead}${iconBtn('ellipsis', 'More actions', { v: 'secondary', attrs: ' data-menu="more" aria-haspopup="menu"' })}</div>`
}
// The sheet behind `Actions…`: the allowed actions in table order. Roll back and Copy release id live in the `…` beside it, so
// each action has one place. Cancel sits in the bar's box.
const actionsSheet = (story = 'rolling', alert = false) =>
  dialog({
    title: 'Actions',
    target: targetLine,
    body: `<div class="act-list" role="menu" aria-label="Release actions">${actRows(allowedActions(story, alert))}</div>`,
    foot: btn('Cancel', { cls: 'cancel is-focus' }),
  })
const staleRow = () =>
  `<div class="panel stale" role="status"><span>Couldn’t refresh. Showing data from${NBSP}10:42.</span>${btn('Retry', { cls: 'btn-sm' })}</div>`
const cmpLine = () =>
  `<div class="cmp num" aria-label="5.7 points higher than release ${PREV_ID8}, which is at ${pct1(PREV.rate)}, ${PREV.f} of ${PREV.n.toLocaleString('en-US')}."><b>5.7</b>${NBSP}points higher than <a class="rid" href="release.html">${ID.live}</a></div>`
const viewAll = `<a class="t-cell" style="color:var(--tq-link)" href="settings-audit.html">View all</a>`

function releaseBody({ story = 'rolling', offline = false, stale = false, alert = true, by, cross, tipOn, hoverDay, noCross } = {}) {
  const S = STORY[story]
  return `
${back(CH('ios/production'), 'channel.html')}
<div class="ph">
  <div>
    <h1 class="t-title">Release <span class="id">${ID.new}</span>${S.badge()}</h1>
    <p class="sub">Published 6${NBSP}days ago by ${SVC}</p>
  </div>
  <div class="actions hide-phone">${releaseActions(story, offline)}</div>
</div>
${stale ? staleRow() : ''}
${alert ? `<a class="panel alert-strip" data-stable href="inbox.html">${ic('triangle-alert', 16, 1.5)}<span class="at">Alert #12: failure rate above threshold</span><span class="st num"><span class="st-open">Open · </span>14${NBSP}min.${ic('chevron-right', 12, 1.5)}</span></a>` : ''}
<div class="tiles has-cmp">
  <section class="panel stat" data-stable><div class="lab">Rollout</div><div class="val num">10<span class="u">%</span></div>${S.meter()}</section>
  <section class="panel stat" data-stable><div class="lab">Adoption</div><div class="val num">7.1<span class="u">%</span></div><div class="fact">of active devices, 3${NBSP}Dec</div></section>
  <section class="panel stat" data-stable><div class="lab">Failure rate</div><div class="val num">6.1<span class="u">%</span></div><div class="fact num">95%${NBSP}interval 4.3–8.5</div>${cmpLine()}${alert ? badge('alert') : ''}</section>
  <section class="panel stat" data-stable><div class="lab">Active devices</div><div class="val num">412</div><div class="fact num">on 3${NBSP}Dec (UTC)</div></section>
</div>
<div class="section-gap"></div>
${sectionHead('Activity', `<div class="tg" role="group" aria-label="Range"><span class="on">7${NBSP}days</span><span>14${NBSP}days</span><span>30${NBSP}days</span><span>90${NBSP}days</span></div>`, 'has-tg')}
${releaseCharts({ story, alert, by, cross, tipOn, hoverDay, noCross })}
<div class="section-gap"></div>
<div class="two-col">
<div>
${sectionHead('Failure reasons')}
<section class="panel barlist" data-stable>
  <div class="barrow"><span class="mono-12">js_error</span><span class="bar"><i style="width:100%"></i></span><span class="cnt num">22<span class="muted"> · 71%</span></span></div>
  <div class="barrow"><span class="mono-12">not_marked</span><span class="bar"><i style="width:41%"></i></span><span class="cnt num">9<span class="muted"> · 29%</span></span></div>
</section>
</div>
<div>
${sectionHead('Audit', viewAll)}
<section class="panel panel-clip" data-stable>
  ${AUDIT_BY_STORY[story].filter((k) => alert || k !== 'op').map((k) => (by === 'you' && k === 'pa' ? auditRow('Paused at 10%', 'Chakra', 'just now') : AUDIT_ROWS[k])).join('\n  ')}
</section>
</div>
</div>
<div class="section-gap"></div>
${sectionHead('Details')}
<section class="panel panel-clip" data-stable>
  <dl class="dl">
    <dt>Size</dt><dd class="num">1.2${NBSP}MB</dd>
    <dt>Signing key</dt><dd><span class="mono-12">7a1c4e90…</span></dd>
    <dt>Framework id</dt><dd><span class="mono-12">3f9c4b1a…</span></dd>
    <dt>Bytecode version</dt><dd><span class="mono-12">96</span></dd>
    <dt>Message</dt><dd>Fix checkout</dd>
  </dl>
</section>`
}
// A real page while loading: static words render at once; each value is one box at its final size (see "A real page while loading").
const sk = (w, h, extra = '') => `<span class="skel" style="width:${w};height:${h}${extra ? ';' + extra : ''}"></span>`
function releaseLoadingBody() {
  // The failure tile also reserves its previous-release line, so every tile has the height it has once loaded.
  const tile = (lab, withCmp = false) =>
    `<section class="panel stat" data-stable><div class="lab">${lab}</div><div class="val sk-val"><span class="skel" style="width:72px;height:28px"></span></div><div class="fact sk-fact"><span class="skel" style="width:120px;height:12px"></span></div>${withCmp ? '<div class="cmp sk-cmp"><span class="skel" style="width:160px;height:12px"></span></div>' : ''}</section>`
  const chartSk = (title, keys = '') => {
    const wide = chart({ W: 576, plotH: 180, N: 7, ...relX, series: [], yMax: 1, ticks: [], skeleton: true, aria: `${title}, loading` })
    const narrow = chart({ W: 311, plotH: 180, N: 7, ...relX, series: [], yMax: 1, ticks: [], skeleton: true, aria: `${title}, loading` })
    return `<section class="panel chart-panel" data-stable aria-busy="true">${keys ? `<div class="ct-row"><h3 class="ct">${title}</h3><div class="ct-keys" aria-hidden="true"><span class="ckey" style="height:16px"><span class="skel" style="width:150px;height:12px"></span></span><span class="ckey" style="height:16px"><span class="skel" style="width:200px;height:12px"></span></span></div></div>` : `<h3 class="ct">${title}</h3>`}<div class="chart-wrap"><div class="chart-wide">${wide.svg}</div><div class="chart-narrow">${narrow.svg}</div></div></section>`
  }
  const barSk = (w) => `<div class="sk-row sk-28"><span class="skel" style="width:${w};height:12px"></span></div>`
  const audSk = (w) => `<div class="audit-row sk-36"><span class="skel" style="width:${w};height:12px"></span></div>`
  const dd = `<span class="sk-dd"><span class="skel" style="width:96px;height:12px"></span></span>`
  return `
${back(CH('ios/production'), 'channel.html')}
<div class="ph">
  <div>
    <h1 class="t-title">Release <span class="id">${ID.new}</span><span class="skel" style="width:120px;height:22px" aria-hidden="true"></span></h1>
    <p class="sub sk-sub"><span class="skel" style="width:240px;height:12px"></span></p>
  </div>
</div>
<div class="panel alert-strip sk-strip" data-stable aria-hidden="true"><span class="skel" style="width:100%;height:100%;border-radius:10px"></span></div>
<div class="tiles has-cmp" aria-busy="true">
  ${tile('Rollout')}${tile('Adoption')}${tile('Failure rate', true)}${tile('Active devices')}
</div>
<div class="section-gap"></div>
${sectionHead('Activity', `<div class="tg" role="group" aria-label="Range"><span class="on">7${NBSP}days</span><span>14${NBSP}days</span><span>30${NBSP}days</span><span>90${NBSP}days</span></div>`, 'has-tg')}
<div class="charts">${chartSk('Downloads')}${chartSk('Healthy first launches')}${chartSk('Active devices')}${chartSk('Failure rate', true)}</div>
<div class="section-gap"></div>
<div class="two-col">
<div>
${sectionHead('Failure reasons')}
<section class="panel barlist" data-stable aria-busy="true">${barSk('40%')}${barSk('30%')}</section>
</div>
<div>
${sectionHead('Audit', viewAll)}
<section class="panel panel-clip" data-stable aria-busy="true">${audSk('40%')}${audSk('60%')}${audSk('30%')}${audSk('50%')}</section>
</div>
</div>
<div class="section-gap"></div>
${sectionHead('Details')}
<section class="panel panel-clip" data-stable aria-busy="true">
  <dl class="dl">
    <dt>Size</dt><dd>${dd}</dd>
    <dt>Signing key</dt><dd>${dd}</dd>
    <dt>Framework id</dt><dd>${dd}</dd>
    <dt>Bytecode version</dt><dd>${dd}</dd>
    <dt>Message</dt><dd>${dd}</dd>
  </dl>
</section>`
}
const releaseLoadingBar = () =>
  `<div class="actionbar" aria-busy="true" aria-hidden="true"><span class="skel" style="flex:1;height:48px;border-radius:6px"></span></div>`
const releasePage = (o = {}) =>
  page({
    title: `${ID.new.replace('…', '')} · ios/production · Torq`,
    active: '',
    project: 'my-app',
    trail: REL_TRAIL,
    // Hover state (the tooltip and the crosshair) never sits under a scrim or on the offline page, so those shots leave it out.
    body: o.loading ? releaseLoadingBody() : releaseBody(o.modal || o.offline ? { ...o, tipOn: o.tipOn ?? 'none', noCross: true } : o),
    bar: o.loading ? releaseLoadingBar() : releaseBar(o.story, o.offline, o.alert ?? true),
    bodyClass: 'has-actionbar' + (o.modal ? ' modal-open' : ''),
    extraBody: o.modal ?? '',
    banner: o.offline ? 'offline' : false,
    menu: o.menu,
  })

/* ------------------------------------------------------------------ dialogs */
const closeBtn = `<button type="button" class="dialog-close" aria-label="Close">${ic('x', 16, 1.5)}</button>`
// A dialog is a sheet under 640 px. `cancelLast` puts Cancel in the ActionBar's box with the red button above it (Stop, Roll back).
const dialog = ({ w560 = false, title, target, body, foot, labelledby = 'dlg-title', role = 'dialog', cancelLast = false, footCls = '' }) => `
<div class="scrim">
<div class="dialog${w560 ? ' w560' : ''}" role="${role}" aria-modal="true" aria-labelledby="${labelledby}">
  <div class="handle" aria-hidden="true"><i></i></div>
  ${closeBtn}
  <h2 id="${labelledby}">${title}</h2>
  ${target ? `<p class="target">${target}</p>` : ''}
  ${body}
  <div class="dialog-foot${cancelLast ? ' cancel-last' : ''}${footCls ? ' ' + footCls : ''}">${foot}</div>
</div>
</div>`

const raiseDialog = () => {
  const cur = 10
  const val = 50
  return dialog({
    w560: true,
    title: 'Raise rollout',
    target: targetLine,
    body: `
  <div class="raise-row"><div class="t-stat num" aria-live="polite">${val}%</div><div class="presets">${btn('25%', { cls: 'btn-sm preset', attrs: ' aria-pressed="false"' })}${btn('50%', { cls: 'btn-sm preset is-selected', attrs: ' aria-pressed="true"' })}${btn('100%', { cls: 'btn-sm preset', attrs: ' aria-pressed="false"' })}</div></div>
  <div class="slider-wrap"><div class="slider" role="slider" aria-valuemin="${cur}" aria-valuemax="100" aria-valuenow="${val}" aria-valuetext="50%, about 2,300 more devices" tabindex="0">
    <div class="track"></div>
    <div class="locked" style="width:${cur}%"></div>
    <div class="range" style="left:${cur}%;width:${val - cur}%"></div>
    <div class="tick" style="left:${cur}%"></div>
    <div class="tick-label num" style="left:${cur}%">Current ${cur}%</div>
    <div class="thumb" style="left:${val}%"></div>
  </div></div>
  <div class="crit-row num">${ic('triangle-alert', 16, 1.5)}<span>Alert #12 is open: failure rate 6.1% (4.3–8.5).</span></div>
  <p class="estimate num">Up to about <b>2,300</b> more devices can get this release on their next launch.</p>
  <p class="footnote num">${footnote}</p>`,
    foot: `${btn('Cancel', { cls: 'cancel' })}${btn('Raise to 50%', { v: 'primary', attrs: ' style="min-width:128px"' })}`,
  })
}
const pauseDialog = (labelledby = 'dlg-title') =>
  dialog({
    labelledby,
    title: 'Pause rollout at 10%?',
    target: targetLine,
    role: 'alertdialog',
    body: `<p class="dialog-body num">About <b>412</b> devices keep it. No new device gets it.</p><p class="footnote num">${footnote}</p>`,
    foot: `${btn('Cancel', { cls: 'cancel' })}${btn('Pause rollout', { v: 'primary', cls: 'is-focus' })}`,
  })
const stopDialog = () =>
  dialog({
    w560: true,
    title: 'Stop release?',
    target: targetLine,
    role: 'alertdialog',
    body: `<p class="dialog-body num">About <b>412</b> devices move off it on their next launch, to <code class="mono inl">${ID.live}</code> where they are in its rollout, otherwise to the bundle in the store build.</p>
  <p class="footnote num">${footnote}</p>`,
    cancelLast: true,
    foot: `${btn('Cancel', { cls: 'cancel is-focus' })}${btn('Stop release', { v: 'danger-solid' })}`,
  })
// Three options. Nothing is selected at first; the button then names the choice. The mockup shows the last option selected.
const rbOptions = (sel) => {
  const row = (i, label, sub) =>
    `<label class="option${sel === i ? ' on' : ''}"><span class="radio${sel === i ? ' on' : ''}"></span><span>${label}${sub}</span></label>`
  return `<div class="options" role="radiogroup" aria-label="Roll back to">
    ${row(0, `<span class="o-label">Stop the newest release (<span class="rid">${ID.new}</span>)</span>`, `<span class="o-sub num">About 412 devices</span><span class="o-sub">Devices on it move to the next release their binary can run.</span>`)}
    ${row(1, '<span class="o-label">A specific release</span>', '<span class="o-sub">Choose an enabled release</span>')}
    ${row(2, '<span class="o-label">Store build</span>', '<span class="o-sub num">About 5,200 devices go back to it</span>')}
  </div>`
}
const rollbackDialog = () =>
  dialog({
    w560: true,
    title: 'Roll back',
    target: `ios/production<span class="dot">·</span>now ${ID.new}`,
    body: `
  ${rbOptions(2)}
  <p class="footnote num">${footnote}</p>
  <div class="field confirm-field"><label class="label" for="confirm">Type <code class="inl mono">ios/production</code> to confirm</label>
  <input id="confirm" class="input mono" value="ios/prod" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"></div>`,
    cancelLast: true,
    foot: `${btn('Cancel', { cls: 'cancel is-focus' })}${btn('Roll back to the store build', { v: 'danger-solid', disabled: true })}`,
  })
// The kit's sample: the newest release chosen (412 devices, under 1,000 and under half of C, so nothing to type).
const rollbackNewestSample = () =>
  dialog({
    w560: true,
    title: 'Roll back',
    target: `ios/production<span class="dot">·</span>now ${ID.new}`,
    body: `
  ${rbOptions(0)}
  <p class="footnote num">${footnote}</p>`,
    cancelLast: true,
    foot: `${btn('Cancel', { cls: 'cancel' })}${btn(`Stop ${ID.new}`, { v: 'danger-solid' })}`,
  })

/* ------------------------------------------------------------------ pages */
// 1. Projects
const rateText = (f, n) => (n < 20 ? `${f}${NBSP}of${NBSP}${n}` : pct1((f / n) * 100))
function projectRow({ ch, id, state, adopt, rate, alert, href = 'channel.html' }) {
  const adoptHtml = adopt ? `<span class="num">${adopt}</span>` : `<span class="subtle">No count yet</span>`
  const adoptMeta = adopt ? `${adopt}${NBSP}adoption` : 'No count yet'
  return `<a class="prow pgrid${alert ? ' has-alert' : ''}" href="${href}">
  <span class="c1 ch">${ch}</span>
  <span class="c2 rid">${id}</span>
  <span class="c3">${state}</span>
  <span class="c4 r">${adoptHtml}</span>
  <span class="c5">${fr(rate[0], rate[1])}</span>
  <span class="c6">${alert ? badge('alert') : '<span class="subtle">0 open</span>'}</span>
  <span class="meta num">${id} · ${adoptMeta} · ${rateText(rate[0], rate[1])}${NBSP}failures</span>
</a>`
}
const projectPanel = (name, count, rows) => `
<section class="panel proj-panel panel-clip" aria-label="${name}">
  <div class="proj-head"><a href="channel.html">${name}</a><span class="t-secondary">${count} channels</span></div>
  ${rows.join('\n')}
</section>`
out(
  'projects.html',
  page({
    title: 'Projects · Torq',
    active: '',
    banner: true,
    body: `
<div class="ph"><h1 class="t-title">Projects</h1></div>
<div class="pgrid pcols" aria-hidden="true"><span>Channel</span><span>Release</span><span>State</span><span class="r">Adoption</span><span>Failure rate</span><span>Alert</span></div>
${projectPanel('my-app', 3, [
  projectRow({ ch: CH('ios/production'), id: ID.new, state: badge('rolling', { pct: 10 }), adopt: '7.1%', rate: [31, 508], alert: true }),
  projectRow({ ch: CH('ios/beta'), id: ID.betaNew, state: badge('rolling', { pct: 10 }), adopt: null, rate: [0, 12] }),
  projectRow({ ch: CH('android/production'), id: ID.and, state: badge('paused', { pct: 25 }), adopt: '21.0%', rate: [26, 2600] }),
])}
${projectPanel('field-app', 2, [
  projectRow({ ch: CH('ios/production'), id: '01JG7D5K…', state: badge('live'), adopt: '88.4%', rate: [9, 2100] }),
  projectRow({ ch: CH('android/production'), id: '01JG3N8V…', state: badge('live'), adopt: '90.1%', rate: [14, 3400] }),
])}
`,
  }),
)

// 2. Channel
function releaseRow(r) {
  return `<tr>
  <td>${r.id ? rid(r.id, { copy: true }) : '<span class="t-cell">Store build</span> <span class="rid" style="color:var(--muted-foreground)">2.3.0/41</span>'}</td>
  <td class="num">${r.pub}</td>
  <td>${r.badge}</td>
  <td class="r num">${r.adopt}</td>
  <td>${r.rate}</td>
  <td>${r.alert ? badge('alert') : ''}</td>
  <td class="msg" title="${r.msg}">${r.msg}</td>
</tr>`
}
const releasesData = [
  { id: ID.new, pub: `6${NBSP}days ago`, badge: badge('rolling', { pct: 10 }), adopt: '7.1%', rate: fr(31, 508), alert: true, msg: 'Fix checkout' },
  { id: ID.live, pub: '24 Nov', badge: badge('live'), adopt: '74.9%', rate: fr(PREV.f, PREV.n), msg: 'New onboarding' },
  { id: ID.s3, pub: '15 Nov', badge: badge('live'), adopt: '4.3%', rate: fr(2, 380), msg: 'Fix deep link on cold start' },
  { id: ID.s4, pub: '4 Nov', badge: badge('live'), adopt: '2.8%', rate: fr(2, 210), msg: 'Update icons' },
  { id: null, pub: '<span class="dash">—</span>', badge: badge('embedded'), adopt: '10.9%', rate: '<span class="dash">—</span>', msg: '' },
]
const releaseCards = releasesData
  .map(
    (r) => `<a class="rcard" href="release.html" style="display:block;padding:12px 16px">
  <span style="display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:24px">${r.id ? `<span class="rid">${r.id}</span>` : '<span><span class="t-cell" style="font-weight:500">Store build</span> <span class="rid" style="color:var(--muted-foreground)">2.3.0/41</span></span>'}<span style="display:flex;align-items:center;gap:6px">${r.badge}${r.alert ? badge('alert') : ''}</span></span>
  <span class="t-secondary num" style="display:block;margin-top:2px">${r.id ? `Published ${r.pub}` : 'Embedded in the app'}</span>
  <span style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:8px">
    <span><span class="t-secondary" style="display:block">Adoption</span><span class="t-cell num">${r.adopt}</span></span>
    <span><span class="t-secondary" style="display:block">Failure rate</span><span class="t-cell">${r.rate}</span></span>
  </span>
  ${r.msg ? `<span class="t-secondary" style="display:block;margin-top:8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${r.msg}</span>` : ''}
</a>`,
  )
  .join('')
out(
  'channel.html',
  page({
    title: 'ios/production · Torq',
    active: '',
    project: 'my-app',
    trail: [{ label: 'ios/production', href: 'channel.html', mono: true }],
    body: `
${back('my-app', 'projects.html')}
<div class="ph"><div><h1><span class="mono">ios/production</span></h1></div><div class="actions">${btn('Roll back…')}</div></div>
<section class="panel panel-clip tbl-wrap" aria-label="Releases">
<table class="tbl">
  <colgroup><col style="width:184px"><col style="width:104px"><col style="width:168px"><col style="width:104px"><col style="width:176px"><col style="width:88px"><col></colgroup>
  <thead><tr><th>Release</th><th class="sorted"><span class="th-sort">Published${ic('chevron-down', 12, 1.5)}</span></th><th>State</th><th class="r">Adoption</th><th>Failure rate</th><th>Alert</th><th>Message</th></tr></thead>
  <tbody>${releasesData.map(releaseRow).join('')}</tbody>
</table>
<div class="cards">${releaseCards}</div>
</section>
<div class="section-gap"></div>
${sectionHead('Binaries')}
<section class="panel panel-clip tbl-wrap" aria-label="Binaries">
<table class="tbl">
  <colgroup><col style="width:152px"><col style="width:112px"><col style="width:120px"><col></colgroup>
  <thead><tr><th>Framework id</th><th>Version</th><th>First seen</th><th>Gets</th></tr></thead>
  <tbody>
    <tr><td><span class="rid">3f9c4b1a…</span></td><td><span class="rid">2.3.0/41</span></td><td class="num">12 Nov</td><td>${rid(ID.new)} at${NBSP}10%, otherwise ${rid(ID.live)}</td></tr>
    <tr><td><span class="rid">a81d02ce…</span></td><td><span class="rid">2.2.1/38</span></td><td class="num">2 Oct</td><td class="msg">The store build</td></tr>
  </tbody>
</table>
<div class="cards">
  <div style="padding:12px 16px"><span class="rid">2.3.0/41</span><span class="t-secondary num" style="display:block">First seen 12 Nov</span><span class="t-cell" style="display:block;margin-top:4px">Gets ${rid(ID.new)} at${NBSP}10%, otherwise ${rid(ID.live)}</span></div>
  <div style="padding:12px 16px;border-top:1px solid var(--border)"><span class="rid">2.2.1/38</span><span class="t-secondary num" style="display:block">First seen 2 Oct</span><span class="t-cell muted" style="display:block;margin-top:4px">Gets the store build</span></div>
</div>
</section>
<div class="section-gap"></div>
${sectionHead('Adoption by release')}
<section class="panel chart-panel">
  <div class="chart-head"><h3 class="ct">Share of active devices</h3><div class="actions"><div class="tg" role="group" aria-label="Range"><span>7${NBSP}days</span><span class="on">14${NBSP}days</span><span>30${NBSP}days</span><span>90${NBSP}days</span></div>${btn('Show as table', { v: 'ghost', cls: 'btn-sm' })}</div></div>
  ${adoptionChart()}
</section>`,
  }),
)

// 3. Release, and 4-7 dialogs
out('release.html', releasePage())
out('raise.html', releasePage({ modal: raiseDialog() }))
out('pause.html', releasePage({ modal: pauseDialog() }))
out('stop.html', releasePage({ modal: stopDialog() }))
out('rollback.html', releasePage({ modal: rollbackDialog() }))
// A release rolling out with no open alert has no primary action, so a phone's ActionBar box holds `Actions…`. Phone only.
out('release-actions.html', releasePage({ alert: false }))
out('release-actions-sheet.html', releasePage({ alert: false, modal: actionsSheet('rolling', false) }))

// 8. Inbox
const inboxItems = [
  { sev: 'alert', t: `Failure rate above threshold on ${CHI('ios/production')}`, n: 12, p: 'my-app', age: `14${NBSP}min.`, tags: ['ios', 'production'], sel: true },
  { sev: 'alert', t: 'Device Worker is behind the console', n: 11, p: 'All projects', age: `1${NBSP}hr.`, tags: ['deployment'] },
  { sev: 'report', t: 'Checkout button does nothing on iPhone 15', n: 9, p: 'my-app', age: `2${NBSP}hr.`, tags: ['ios'], who: 'Sam' },
  { sev: 'alert', t: `Failure rate above threshold on ${CHI('ios/production')}`, n: 7, p: 'field-app', age: `5${NBSP}hr.`, tags: ['ios', 'production'], who: 'Chakra', ack: true },
  { sev: 'report', t: 'App closes when opening a push notification', n: 6, p: 'field-app', age: `1${NBSP}day`, tags: ['android'] },
  { sev: 'reminder', t: `Rollout at 25% unchanged for 2 days on ${CHI('android/production')}`, n: 5, p: 'my-app', age: `1${NBSP}day`, tags: ['android', 'rollout'], who: 'Chakra' },
  { sev: 'report', t: 'Text overlaps the logo on a small phone', n: 4, p: 'my-app', age: `2${NBSP}days`, tags: ['ios', 'layout'], who: 'Sam' },
  { sev: 'alert', t: `Failure rate above threshold on ${CHI('android/production')}`, n: 3, p: 'my-app', age: `3${NBSP}days`, tags: ['android', 'production'], who: 'Sam', ack: true },
]
// Open means not resolved: acknowledged items stay in it, so the badge counts every row shown.
if (inboxItems.length !== OPEN_ITEMS) throw new Error('top-bar count must equal open inbox items')
const sevIcon = { alert: ['triangle-alert', 'sev-crit'], reminder: ['clock', 'sev-neutral'], report: ['message-square', 'sev-info'] }
const irow = (it) => `<a class="irow${it.sel ? ' sel' : ''}${it.ack ? ' ack' : ''}" href="${it.href ?? 'inbox.html'}" data-n="${it.n}" ${it.sel ? 'aria-current="true"' : ''}>
  <span class="l1"><span class="sev-icon ${sevIcon[it.sev][1]}">${ic(sevIcon[it.sev][0], 12, 1.75)}</span><span class="title">${it.t}</span><span class="age num">${it.age}</span></span>
  <span class="l2"><span class="mono-12" style="color:var(--muted-foreground)">#${it.n}</span><span>${it.p}</span>${it.tags.slice(0, 2).map((g) => `<span class="badge badge-sm b-neutral">${g}</span>`).join('')}${it.who ? ini(it.who, '20') : ''}</span>
</a>`
const numbersDl = `<div class="numbers">
<div class="row"><span class="k">Failed launches</span><span class="num">31 of 508</span></div>
<div class="row"><span class="k">Window</span><span class="num">Last 14${NBSP}days</span></div>
<div class="row"><span class="k">Above threshold since</span><span class="num">3${NBSP}Dec</span></div>
<div class="row"><span class="k">Channel</span><span><span class="mono">ios/production</span></span></div>
<div class="row"><span class="k">Project</span><span>my-app</span></div></div>`
// The release block of alert #12, by the release's state: rolling out (Pause is the primary) or paused (none is filled: the alert is open).
const relBlock = (story = 'rolling', href = 'release.html') => {
  const a = (k) => ` data-act="${k}"`
  const acts =
    story === 'paused'
      ? `${btn('Stop release…', { attrs: a('stop') })}${btn('Raise rollout…', { attrs: a('raise') })}${btn('Unpause rollout…', { attrs: a('unpause') })}`
      : `${btn('Stop release…', { attrs: a('stop') })}${btn('Pause rollout…', { v: 'primary', attrs: a('pause') })}`
  return `<section class="panel rel-block" aria-label="Release">
      <div class="rel-top">${rid(ID.new, { href })}${badge(story === 'paused' ? 'paused' : 'rolling', { pct: 10 })}</div>
      <div class="rel-stats wide num"><span><span class="k">Failure rate</span>6.1% <span class="subtle">(4.3–8.5)</span></span><span><span class="k">Threshold</span>5%</span></div>
      <div class="rel-phone-rate"><div class="t-stat num">6.1<span class="muted" style="font-weight:400">%</span></div><div class="t-secondary num" style="margin-top:4px">(4.3–8.5) · threshold 5%</div></div>
      <div class="rel-actions">${acts}${iconBtn('ellipsis', 'More actions', { v: 'secondary', attrs: ' data-menu="more" aria-haspopup="menu"' })}</div>
    </section>`
}
const alertHead = (extra = '') => `<div class="detail-head">
      <div>
        <div class="l0">${badge('alert')}<span class="mono-12 muted">#12</span></div>
        <h2>Failure rate above threshold on ${CHI('ios/production')}</h2>
        <p class="sub num desk-only">Opened 14${NBSP}min. ago · Unassigned</p>
      </div>
      <div class="actions head-actions">${btn('Acknowledge')}${btn('Resolve')}${iconBtn('ellipsis', 'More', { v: 'secondary' })}</div>
    </div>`
const inboxBody = () => `
<div class="ph desk-only"><h1 class="t-title">Inbox</h1></div>
<a class="back-link" href="inbox.html">‹${NBSP}Inbox</a>
<section class="panel panel-clip split inbox-panel">
  <div class="ilist">
    <div class="ilist-head"><div class="tg" role="group" aria-label="Filter"><span class="on">Open</span><span>Mine</span><span>Alerts</span><span>Reports</span><span>Reminders</span></div></div>
    <div class="ilist-body">${inboxItems.map(irow).join('')}</div>
  </div>
  <article class="detail"><div class="detail-in">
    ${alertHead()}
    ${relBlock('rolling')}
    ${numbersDl}
    <div class="phone-acts">${btn('Acknowledge')}${btn('Resolve')}${iconBtn('ellipsis', 'More', { v: 'secondary' })}</div>
  </div></article>
</section>`
out(
  'inbox.html',
  page({ title: `(${OPEN_ITEMS}) Inbox · Torq`, active: 'inbox', bodyClass: 'has-actionbar', body: inboxBody(), bar: releaseBar() }),
)

// 9. Settings: the section list, then one page per section
const SECTIONS = [
  ['Projects', 'projects'],
  ['Members', 'members'],
  ['Notifications', 'notifications'],
  ['Checks', 'checks'],
  ['Feedback', 'feedback'],
  ['Passkeys', 'passkeys'],
  ['Tokens', 'tokens'],
  ['Audit', 'audit'],
  ['Deployment', 'deployment'],
]
// A member who is not an owner sees only the sections their role can open.
const MEMBER_SECTIONS = ['passkeys', 'tokens', 'audit', 'deployment']
const sectionHref = (k) => `settings-${k}.html`
function settingsPage({ key, name, action = '', body, role = 'owner', who, modal = '', ph = '' }) {
  const list = role === 'owner' ? SECTIONS : SECTIONS.filter(([, k]) => MEMBER_SECTIONS.includes(k))
  const options = `${key ? '' : '<option selected disabled hidden>Settings</option>'}${list.map(([n, k]) => `<option${k === key ? ' selected' : ''}>${n}</option>`).join('')}`
  return page({
    title: `${name ?? 'Settings'} · Settings · Torq`,
    active: 'settings',
    who,
    role: role === 'owner' ? 'Owner' : 'Releaser',
    bodyClass: modal ? 'modal-open' : '',
    extraBody: modal,
    body: `
<div class="settings">
  <nav class="snav" aria-label="Settings">${list.map(([n, k]) => `<a href="${sectionHref(k)}"${k === key ? ' class="on" aria-current="page"' : ''}>${n}</a>`).join('')}</nav>
  <div>
    <div class="ph" style="align-items:center"><h1 class="t-title">${name ?? 'Settings'}</h1><span class="select bare title-select"><select class="input" aria-label="Section">${options}</select>${ic('chevron-down', 12, 1.5)}</span>${action}</div>
    ${body}
  </div>
</div>`,
  })
}
const sw = (on, label) => `<span class="switch${on ? ' on' : ''}" role="switch" aria-checked="${on}" aria-label="${label}"></span>`
const menuBtn = (label) => iconBtn('ellipsis', label)
const tdName = (t) => `<span style="font-weight:500">${t}</span>`

// Members
const memberRows = [
  { name: 'Chakra', role: 'Owner', pk: 2, seen: 'Now', you: true },
  { name: 'Sam', role: 'Releaser', pk: 1, seen: `2${NBSP}hr. ago` },
  { name: 'Priya', role: 'Viewer', pk: 1, seen: '3 Dec' },
]
const roleSelect = (r, cls = 'sm') =>
  `<span class="select bare ${cls}"><select class="input" aria-label="Role for ${r.name}">${['Viewer', 'Releaser', 'Owner'].map((x) => `<option${x === r.role ? ' selected' : ''}>${x}</option>`).join('')}</select>${ic('chevron-down', 12, 1.5)}</span>`
out(
  'settings-members.html',
  settingsPage({
    key: 'members',
    name: 'Members',
    action: btn('Invite member…', { v: 'primary' }),
    body: `
    <section class="panel panel-clip tbl-wrap" aria-label="Members">
      <table class="tbl">
        <colgroup><col><col style="width:144px"><col style="width:88px"><col style="width:112px"><col style="width:56px"></colgroup>
        <thead><tr><th>Member</th><th>Role</th><th class="r">Passkeys</th><th>Last seen</th><th><span class="sr" style="position:absolute;left:-9999px">Actions</span></th></tr></thead>
        <tbody>${memberRows
          .map(
            (m) =>
              `<tr><td><span class="member">${ini(m.name, '24')}${m.name}${m.you ? '<span class="t-secondary" style="font-weight:400">(you)</span>' : ''}</span></td><td style="overflow:visible;padding-left:3px">${roleSelect(m)}</td><td class="r num">${m.pk}</td><td class="num">${m.seen}</td><td class="r">${iconBtn('ellipsis', `Actions for ${m.name}`)}</td></tr>`,
          )
          .join('')}</tbody>
      </table>
      <div class="cards">${memberRows
        .map(
          (m) =>
            `<div class="mcard"><div class="mcard-top"><span class="member">${ini(m.name, '24')}${m.name}${m.you ? '<span class="t-secondary" style="font-weight:400">(you)</span>' : ''}</span>${roleSelect(m, '')}${iconBtn('ellipsis', `Actions for ${m.name}`)}</div><div class="t-secondary num" style="padding-left:34px">${m.pk} ${m.pk === 1 ? 'passkey' : 'passkeys'} · last seen ${m.seen === 'Now' ? 'now' : m.seen}</div></div>`,
        )
        .join('')}</div>
    </section>
    <div class="section-gap"></div>
    ${sectionHead('Invites')}
    <section class="panel panel-clip">
      <div class="invite-row"><div class="inv-main"><div class="role">Releaser</div><div class="by">Created by Chakra<span class="inv-exp-m num"> · expires in 6${NBSP}days</span></div></div><div class="invite-acts"><span class="invite-exp num">Expires in 6${NBSP}days</span>${btn('Revoke', { v: 'ghost', cls: 'btn-sm' })}</div></div>
      <div class="invite-row"><div class="inv-main"><div class="role">Viewer</div><div class="by">Created by Sam<span class="inv-exp-m num"> · expires in 2${NBSP}days</span></div></div><div class="invite-acts"><span class="invite-exp num">Expires in 2${NBSP}days</span>${btn('Revoke', { v: 'ghost', cls: 'btn-sm' })}</div></div>
    </section>`,
  }),
)

// Projects (owner). No primary action. A named project shows its app id under the name; the kit draws that row.
const projRows = [
  { id: 'my-app', ch: 3, on: true },
  { id: 'field-app', ch: 2, on: false },
]
out(
  'settings-projects.html',
  settingsPage({
    key: 'projects',
    name: 'Projects',
    body: `
    <section class="panel panel-clip tbl-wrap" aria-label="Projects">
      <table class="tbl">
        <colgroup><col><col style="width:96px"><col style="width:96px"><col style="width:56px"></colgroup>
        <thead><tr><th>Project</th><th class="r">Channels</th><th>Feedback</th><th><span class="sr">Actions</span></th></tr></thead>
        <tbody>${projRows.map((p) => `<tr><td>${tdName(p.id)}</td><td class="r num">${p.ch}</td><td>${sw(p.on, `Feedback for ${p.id}`)}</td><td class="r">${menuBtn(`Actions for ${p.id}`)}</td></tr>`).join('')}</tbody>
      </table>
      <div class="cards">${projRows.map((p) => `<div class="mcard"><div class="mcard-top"><span class="t-cell" style="font-weight:500;flex:1">${p.id}</span><span class="t-secondary sw-lab" aria-hidden="true">Feedback</span>${sw(p.on, `Feedback for ${p.id}`)}${menuBtn(`Actions for ${p.id}`)}</div><div class="t-secondary num">${p.ch} channels</div></div>`).join('')}</div>
    </section>`,
  }),
)

// Notifications (owner)
const targets = [
  { name: '#releases', kind: 'Slack', sends: 'Alerts and reports', on: true },
  { name: 'Pager hook', kind: 'Webhook', sends: 'Alerts', on: true, err: 'Failed 4 times. Last error 10:42: HTTP 502 from the endpoint' },
  { name: 'Team email', kind: 'Email', sends: 'Alerts', on: false },
]
const failIcon = `<span class="sev-crit" style="display:inline-flex">${ic('triangle-alert', 12, 1.75)}</span>`
out(
  'settings-notifications.html',
  settingsPage({
    key: 'notifications',
    name: 'Notifications',
    action: btn('Add target…', { v: 'primary' }),
    body: `
    <section class="panel panel-clip tbl-wrap" aria-label="Notification targets">
      <table class="tbl">
        <colgroup><col style="width:56px"><col style="width:100px"><col style="width:88px"><col style="width:144px"><col><col style="width:100px"><col style="width:48px"></colgroup>
        <thead><tr><th>On</th><th>Target</th><th>Kind</th><th>Sends</th><th>Last delivery</th><th><span class="sr">Send test</span></th><th><span class="sr">Actions</span></th></tr></thead>
        <tbody>${targets
          .map(
            (t) => `<tr${t.on ? '' : ' class="off"'}><td>${sw(t.on, `Send to ${t.name}`)}</td><td>${tdName(t.name)}</td><td>${t.kind}</td><td>${t.sends}</td><td title="${t.err ?? ''}">${t.err ? `<span class="fail">${failIcon}<span>${t.err}</span></span>` : ''}</td><td class="vis">${btn('Send test', { cls: 'btn-sm' })}</td><td class="r">${menuBtn(`Actions for ${t.name}`)}</td></tr>`,
          )
          .join('')}</tbody>
      </table>
      <div class="cards">${targets
        .map(
          (t) => `<div class="mcard${t.on ? '' : ' off'}"><div class="mcard-top"><span class="t-cell" style="font-weight:500;flex:1">${t.name}</span>${sw(t.on, `Send to ${t.name}`)}</div><div class="t-secondary">${t.kind} · ${t.sends}</div>${t.err ? `<div class="t-secondary fail" style="color:var(--foreground);margin-top:4px">${failIcon}<span>Failed 4 times. Last error 10:42: HTTP 502</span></div>` : ''}<div class="mcard-top" style="margin-top:8px">${btn('Send test', { cls: 'btn-sm', attrs: ' style="height:44px;font-size:13px"' })}<span style="margin-left:auto">${menuBtn(`Actions for ${t.name}`)}</span></div></div>`,
        )
        .join('')}</div>
    </section>
    <p class="t-secondary" style="margin-top:8px">Reminders show in the inbox only.</p>
    <div class="section-gap"></div>
    ${sectionHead('Email')}
    <div class="form">
      <div class="field"><label class="label" for="from">From address</label><input id="from" class="input" value="releases@acme.dev" inputmode="email"><span class="help">Verified in Resend. Leave empty to turn email off.</span></div>
      <div>${btn('Save changes', { v: 'primary', disabled: true })}</div>
    </div>`,
  }),
)

// Checks (owner)
const ig = (value, unit, label) =>
  `<span class="ig"><input class="input num" value="${value}" aria-label="${label}" inputmode="numeric"${unit ? '' : ''}>${unit ? `<span class="unit">${unit}</span>` : ''}</span>`
const checkRow = ({ on = true, name, line, inputs = [] }) => `<div class="crow${on ? '' : ' off'}">
  ${sw(on, name)}
  <div class="cm"><div class="cname">${name}</div><div class="cline">${line}</div></div>
  ${inputs.length ? `<div class="cin">${inputs.map(([label, v, unit]) => `<div class="field"><span class="label">${label}</span>${ig(v, unit, label)}</div>`).join('')}</div>` : ''}
</div>`
out(
  'settings-checks.html',
  settingsPage({
    key: 'checks',
    name: 'Checks',
    body: `
    <section class="panel panel-clip">
      ${checkRow({ name: 'Failure rate', line: 'Alerts when the lower bound of a release’s failure rate passes the threshold.', inputs: [['Threshold', '5', '%'], ['Minimum launches', '50']] })}
      ${checkRow({ name: 'Regression', line: 'Alerts when a release fails more often than the release before it.', inputs: [['Minimum launches', '50']] })}
      ${checkRow({ name: 'No healthy launches', line: 'Alerts when a release is downloaded but never starts cleanly.', inputs: [['After', '6', 'hr.'], ['Minimum downloads', '20']] })}
      ${checkRow({ name: 'Server outdated', line: 'Alerts when the device Worker is older than the console.' })}
      ${checkRow({ name: 'Rollout waiting', line: 'Reminds you when a healthy rollout hasn’t changed for this long.', inputs: [['After', '24', 'hr.']] })}
    </section>
    <section class="panel panel-clip" style="margin-top:16px">
      <div class="crow">
        ${sw(true, 'Auto-pause')}
        <div class="cm"><div class="cname">Auto-pause</div><div class="cline">Pauses a rollout when its failure-rate alert opens, at most once per alert.</div><div class="cline">Keeps devices on the update. It only keeps new devices from getting it.</div><div class="cline">Device counts aren’t signed, so a forged spike can pause a rollout. It can’t move a device off an update.</div></div>
      </div>
    </section>
    <div style="margin-top:24px">${btn('Save changes', { v: 'primary', disabled: true })}</div>`,
  }),
)

// Feedback limits (owner)
out(
  'settings-feedback.html',
  settingsPage({
    key: 'feedback',
    name: 'Feedback',
    body: `
    <p class="t-cell muted" style="margin-bottom:20px">Turn feedback on or off for each project in <a href="settings-projects.html" style="color:var(--tq-link)">Projects</a>.</p>
    <div class="form">
      <div class="field"><label class="label" for="keep">Keep reports for</label><span class="ig sm"><input id="keep" class="input num" value="180" inputmode="numeric"><span class="unit">days</span></span><span class="help">Older reports and their screenshots are deleted once a day.</span></div>
      <div class="field"><label class="label" for="perday">Reports a day</label><span class="ig sm"><input id="perday" class="input num" value="500" inputmode="numeric"></span><span class="help">For the whole deployment. Past this, new reports are refused until the next day (UTC).</span></div>
      <div class="field"><label class="label" for="shots">Screenshots a day</label><span class="ig sm"><input id="shots" class="input num" value="200" inputmode="numeric"><span class="unit">MB</span></span><span class="help">Past this, reports with a screenshot are refused until the next day (UTC).</span></div>
      <div>${btn('Save changes', { v: 'primary', disabled: true })}</div>
    </div>`,
  }),
)

// Passkeys (every member)
const passkeys = [
  [`Passkey added 12${NBSP}Nov.`, `Last used 2${NBSP}hr. ago`],
  [`Passkey added 3${NBSP}Dec.`, `Last used 1${NBSP}day ago`],
]
// The critical row sits inline above the list ("Errors, inline above the list in the critical tint").
const passkeyError = `<div class="crit-row pk-err" role="alert">${ic('triangle-alert', 16, 1.5)}<span>Adding the passkey was cancelled. Try again.</span></div>`
const passkeysPage = (error) =>
  settingsPage({
    key: 'passkeys',
    name: 'Passkeys',
    action: btn('Add a passkey', { v: 'primary' }),
    body: `
    ${error ? passkeyError : ''}
    <section class="panel panel-clip" aria-label="Passkeys"${error ? ' style="margin-top:16px"' : ''}>
      ${passkeys.map(([a, b]) => `<div class="lrow"><div class="lmain"><div class="lt">${a}</div><div class="ls num">${b}</div></div>${btn('Remove', { v: 'ghost' })}</div>`).join('')}
    </section>`,
  })
out('settings-passkeys.html', passkeysPage(false))
out('settings-passkeys-error.html', passkeysPage(true))

// Tokens (every member; owners also see service tokens)
const tokenTable = (cols, rows, label) => `<section class="panel panel-clip tbl-wrap" aria-label="${label}">
  <table class="tbl">${cols.colgroup}<thead><tr>${cols.head}</tr></thead><tbody>${rows.map((r) => r.row).join('')}</tbody></table>
  <div class="cards">${rows.map((r) => r.card).join('')}</div>
</section>`
const personal = [
  { label: 'laptop', created: '12 Nov', used: `2${NBSP}hr. ago` },
  { label: 'work-mac', created: '3 Dec', used: 'Never' },
]
const service = [
  { label: 'svc:github-actions', role: 'Releaser', by: 'Chakra', used: `2${NBSP}hr. ago` },
  { label: 'svc:dashboard-read', role: 'Viewer', by: 'Sam', used: '3 Dec' },
]
const tokensBody = () => `
    ${tokenTable(
      { colgroup: '<colgroup><col><col style="width:104px"><col style="width:104px"><col style="width:56px"></colgroup>', head: '<th>Label</th><th>Created</th><th>Last used</th><th><span class="sr">Actions</span></th>' },
      personal.map((p) => ({
        row: `<tr><td>${tdName(p.label)}</td><td class="num">${p.created}</td><td class="num">${p.used}</td><td class="r">${menuBtn(`Actions for ${p.label}`)}</td></tr>`,
        card: `<div class="mcard"><div class="mcard-top"><span class="t-cell" style="font-weight:500;flex:1">${p.label}</span>${menuBtn(`Actions for ${p.label}`)}</div><div class="t-secondary num">Created ${p.created} · last used ${p.used === 'Never' ? 'never' : p.used}</div></div>`,
      })),
      'Personal tokens',
    )}
    <div class="section-gap"></div>
    <div class="h-section"><h2 class="t-section">Service tokens</h2>${btn('Create service token…')}</div>
    ${tokenTable(
      { colgroup: '<colgroup><col><col style="width:96px"><col style="width:112px"><col style="width:104px"><col style="width:56px"></colgroup>', head: '<th>Label</th><th>Role</th><th>Created by</th><th>Last used</th><th><span class="sr">Actions</span></th>' },
      service.map((p) => ({
        row: `<tr><td><span class="mono-12">${p.label}</span></td><td>${p.role}</td><td>${p.by}</td><td class="num">${p.used}</td><td class="r">${menuBtn(`Actions for ${p.label}`)}</td></tr>`,
        card: `<div class="mcard"><div class="mcard-top"><span class="mono-12" style="flex:1;min-width:0">${p.label}</span>${menuBtn(`Actions for ${p.label}`)}</div><div class="t-secondary num">${p.role} · created by ${p.by} · last used ${p.used}</div></div>`,
      })),
      'Service tokens',
    )}`
out(
  'settings-tokens.html',
  settingsPage({ key: 'tokens', name: 'Tokens', action: btn('Create token…', { v: 'primary' }), body: tokensBody() }),
)
const TOKEN = 'tqp_9f3kQ7vN2xLm8TcR4z'
out(
  'settings-token-created.html',
  settingsPage({
    key: 'tokens',
    name: 'Tokens',
    action: btn('Create token…', { v: 'primary' }),
    body: tokensBody(),
    modal: dialog({
      title: 'Token created',
      target: '',
      footCls: 'once',
      body: `<div class="token-row"><input class="input mono" value="${TOKEN}" readonly aria-label="Token" spellcheck="false">${btn('Copy token', { icon: ic('copy', 16, 1.5), cls: 'ct-btn' })}</div>
  <p class="footnote">Shown once. Paste it into <code class="inl mono">torq login</code>, or set it as <code class="inl mono">TORQ_TOKEN</code>.</p>`,
      foot: btn('Done', { v: 'primary' }),
    }),
  }),
)

// Audit (every member)
const rel8 = (extra = '') => `<span class="on-cell"><a class="rid" href="release.html">${ID.new}</a><span class="rid" style="color:var(--muted-foreground)">ios/production</span>${extra}</span>`
const who = (n) => `<span class="member" style="font-weight:400">${ini(n, '24')}${n}</span>`
const plain = (t) => `<span class="who-plain">${t}</span>`
const auditRows = [
  [`14${NBSP}min. ago`, plain('Failure-rate check'), 'Alert #12 opened', rel8()],
  [`1${NBSP}hr. ago`, who('Sam'), `Rollout 5%${ar()}10%`, rel8()],
  [`2${NBSP}hr. ago`, who('Sam'), 'Replied to #9', '<span class="dash">—</span>'],
  [`1${NBSP}day ago`, who('Chakra'), 'Created the token laptop', 'laptop'],
  [`2${NBSP}days ago`, who('Sam'), `Rollout 1%${ar()}5%`, rel8()],
  [`3${NBSP}days ago`, who('Chakra'), 'Invited a releaser', '<span class="dash">—</span>'],
  [`6${NBSP}days ago`, plain('<span class="mono-12">svc:github-actions</span>'), 'Release published', rel8()],
  ['12 Nov', plain('<span class="mono-12">admin-token</span>'), 'Claimed the deployment', '<span class="dash">—</span>'],
]
out(
  'settings-audit.html',
  settingsPage({
    key: 'audit',
    name: 'Audit',
    body: `
    <section class="panel panel-clip tbl-wrap" aria-label="Audit log">
      <table class="tbl">
        <colgroup><col style="width:104px"><col style="width:200px"><col><col style="width:224px"></colgroup>
        <thead><tr><th>When</th><th>Who</th><th>What</th><th>On</th></tr></thead>
        <tbody>${auditRows.map(([w, a, b, c]) => `<tr><td class="num">${w}</td><td>${a}</td><td>${b}</td><td>${c}</td></tr>`).join('')}</tbody>
      </table>
      <div class="cards">${auditRows
        .map(([w, a, b, c]) => `<div class="mcard"><div class="mcard-top"><span class="t-cell" style="font-weight:500;flex:1;min-width:0">${b}</span><span class="t-secondary num">${w}</span></div><div class="t-secondary lrow-who">${
          c.includes('class="dash"') ? a : /svc:|pat:/.test(a) ? `${a}<span class="lrow-break"></span>${c}` : `<span class="nowrap">${a}<span class="dot-sep">·</span></span>${c}`
        }</div></div>`)
        .join('')}</div>
    </section>
    <div class="load-older">${btn('Load older')}</div>`,
  }),
)

// Deployment (every member reads it)
out(
  'settings-deployment.html',
  settingsPage({
    key: 'deployment',
    name: 'Deployment',
    body: `
    <section class="panel panel-clip">
      <dl class="dl dl-stack">
        <dt>Name</dt><dd class="dd-end"><span>Acme releases</span><span style="margin-left:auto">${btn('Rename…', { v: 'ghost' })}</span></dd>
        <dt>Console</dt><dd><span class="mono">torq-console.acme.workers.dev</span><span class="copy-i" aria-label="Copy host">${ic('copy', 12, 1.5)}</span></dd>
        <dt>Console version</dt><dd><span class="mono-12">0.5.0</span><span class="muted" style="margin-left:8px">schema 9</span></dd>
        <dt>Device Worker version</dt><dd><span class="mono-12">0.5.0</span><span class="muted" style="margin-left:8px">schema 9</span></dd>
        <dt>Last check run</dt><dd class="num">10:42 (14${NBSP}min. ago)</dd>
      </dl>
    </section>`,
  }),
)

// 403: an owner-only address, opened by a releaser. The section list still shows what this role can open.
out(
  'settings-403.html',
  settingsPage({
    key: '',
    name: 'Settings',
    role: 'releaser',
    who: 'Sam',
    body: `
    <section class="panel" aria-label="No access"><div class="empty"><span class="e-icon">${ic('lock', 20, 1.5)}</span><h3>Your role can’t open this.</h3><p>Owners can.</p></div></section>`,
  }),
)

// 10. Sign in
const quietPage = (title, inner) => `${head(title)}
<body>
${symbols()}
<main class="quiet">
<div class="dither" aria-hidden="true"></div>
${inner}
</main>
</body>
</html>
`
out(
  'sign-in.html',
  quietPage(
    'Sign in · Torq',
    `<section class="card-quiet" aria-labelledby="h">
  <i class="spark tl"></i><i class="spark tr"></i><i class="spark bl"></i><i class="spark br"></i>
  <svg class="logo" viewBox="-2 11.5 241.6 64.4" role="img" aria-label="Torq" style="width:auto;aspect-ratio:241.6/64.4"><use href="#logo"/></svg>
  <h1 id="h" class="t-display">Sign in</h1>
  <p class="host">torq-console.acme.workers.dev</p>
  <div class="cta">${btn('Sign in with a passkey', { v: 'primary', cls: 'btn-block btn-lg' })}</div>
  <p class="foot">No account? Ask an owner for an invite link.</p>
</section>`,
  ),
)

// 11. Empty channel; 404
out(
  'empty-404.html',
  page({
    title: 'android/beta · Torq',
    active: '',
    project: 'my-app',
    trail: [{ label: 'android/beta', href: 'channel.html', mono: true }],
    body: `
${back('my-app', 'projects.html')}
<div class="ph"><div><h1><span class="mono">android/beta</span></h1></div></div>
<section class="panel" aria-label="Releases">
  <div class="empty"><span class="e-icon">${ic('package', 20, 1.5)}</span><h3>No releases yet</h3><p>Publish one from your project folder.</p><span class="chip">torq publish<button type="button" aria-label="Copy command">${ic('copy', 12, 1.5)}</button></span></div>
</section>`,
  }),
)
out(
  '404.html',
  page({
    title: 'Not found · Torq',
    active: '',
    body: `<div class="quiet-center"><h1 class="t-display">Nothing at this address</h1><p class="mono path">/r/01JG8Q9Z</p><p>The link may be old, or it may belong to another deployment.</p>${btn('Go to projects', { v: 'primary', href: 'projects.html' })}</div>`,
  }),
)

/* ------------------------------------------------------------------ claim, invite, recover (the quiet cards) */
const HOST = 'torq-console.acme.workers.dev'
const quietCard = ({ heading, sentence = '', field = '', cta, foot = '', dead = '' }) => `<section class="card-quiet" aria-labelledby="h">
  <i class="spark tl"></i><i class="spark tr"></i><i class="spark bl"></i><i class="spark br"></i>
  <svg class="logo" viewBox="-2 11.5 241.6 64.4" role="img" aria-label="Torq" style="width:auto;aspect-ratio:241.6/64.4"><use href="#logo"/></svg>
  <h1 id="h" class="t-display">${heading}</h1>
  <p class="host">${HOST}</p>
  ${sentence ? `<p class="q-sentence">${sentence}</p>` : ''}
  ${dead || (field ? `<div class="q-field${sentence ? ' after-sentence' : ''}"><label class="label" for="name">Your name</label>${field}</div>` : '')}
  ${cta ? `<div class="cta">${cta}</div>` : ''}
  ${foot ? `<p class="foot">${foot}</p>` : ''}
</section>`
const nameField = (value = '') =>
  `<input id="name" class="input tall is-focus" value="${value}" autocomplete="name" autocapitalize="words" maxlength="60">`
const passkeyBtn = btn('Create a passkey', { v: 'primary', cls: 'btn-block btn-lg' })
const FOOT_15 = 'This link works once and expires 15 minutes after it was made.'
out('claim.html', quietPage('Claim this deployment · Torq', quietCard({ heading: 'Claim this deployment', field: nameField(), cta: passkeyBtn, foot: FOOT_15 })))
out(
  'invite.html',
  quietPage('Join this deployment · Torq', quietCard({ heading: 'Join this deployment', sentence: 'Sam invited you as a releaser.', field: nameField('Priya'), cta: passkeyBtn })),
)
out(
  'recover.html',
  quietPage(
    'Recover this deployment · Torq',
    quietCard({ heading: 'Recover this deployment', sentence: 'You become an owner. Owners without a passkey are removed.', field: nameField(), cta: passkeyBtn, foot: FOOT_15 }),
  ),
)
out(
  'invite-expired.html',
  quietPage(
    'Join this deployment · Torq',
    quietCard({
      heading: 'Join this deployment',
      dead: `<div class="crit-row q-dead ml" role="alert">${ic('triangle-alert', 16, 1.5)}<span>This invite has expired or was already used. Ask an owner for a new one.</span></div>`,
      cta: btn('Go to sign in', { cls: 'btn-block btn-lg', href: 'sign-in.html' }),
    }),
  ),
)

/* ------------------------------------------------------------------ one project */
out(
  'project.html',
  page({
    title: 'my-app · Torq',
    active: '',
    project: 'my-app',
    body: `
${back('Projects', 'projects.html')}
<div class="ph" style="align-items:center"><h1 class="t-title">my-app</h1><span class="t-secondary">3${NBSP}channels</span></div>
<div class="pgrid pcols" aria-hidden="true"><span>Channel</span><span>Release</span><span>State</span><span class="r">Adoption</span><span>Failure rate</span><span>Alert</span></div>
<section class="panel proj-panel panel-clip" aria-label="my-app">
  ${[
    projectRow({ ch: CH('ios/production'), id: ID.new, state: badge('rolling', { pct: 10 }), adopt: '7.1%', rate: [31, 508], alert: true }),
    projectRow({ ch: CH('ios/beta'), id: ID.betaNew, state: badge('rolling', { pct: 10 }), adopt: null, rate: [0, 12] }),
    projectRow({ ch: CH('android/production'), id: ID.and, state: badge('paused', { pct: 25 }), adopt: '21.0%', rate: [26, 2600] }),
  ].join('\n  ')}
</section>`,
  }),
)

/* ------------------------------------------------------------------ feedback */
const feedItems = [
  { sev: 'report', t: 'Checkout button does nothing on iPhone 15', n: 9, p: 'my-app', age: `2${NBSP}hr.`, tags: ['ios'], who: 'Sam', sel: true, href: 'feedback.html' },
  { sev: 'report', t: 'App closes when opening a push notification', n: 6, p: 'field-app', age: `1${NBSP}day`, tags: ['android'], href: 'feedback.html' },
  { sev: 'report', t: 'Text overlaps the logo on a small phone', n: 4, p: 'my-app', age: `2${NBSP}days`, tags: ['ios', 'layout'], who: 'Sam', href: 'feedback.html' },
]
const shot = `<button type="button" class="shot" aria-label="Open screenshot"><svg viewBox="0 0 166 360" width="166" height="360" aria-hidden="true">
  <rect class="b1" x="14" y="26" width="64" height="8" rx="4"/><rect class="b1" x="132" y="26" width="20" height="8" rx="4"/>
  <rect class="b1" x="14" y="56" width="90" height="12" rx="4"/>
  <rect class="b2" x="14" y="90" width="44" height="44" rx="6"/><rect class="b1" x="68" y="96" width="70" height="8" rx="4"/><rect class="b1" x="68" y="112" width="44" height="8" rx="4"/><rect class="b1" x="128" y="124" width="24" height="8" rx="4"/>
  <rect class="b2" x="14" y="148" width="44" height="44" rx="6"/><rect class="b1" x="68" y="154" width="60" height="8" rx="4"/><rect class="b1" x="68" y="170" width="38" height="8" rx="4"/><rect class="b1" x="128" y="182" width="24" height="8" rx="4"/>
  <rect class="b1" x="14" y="224" width="40" height="8" rx="4"/><rect class="b1" x="116" y="224" width="36" height="8" rx="4"/>
  <rect class="b1" x="14" y="244" width="40" height="8" rx="4"/><rect class="b1" x="104" y="244" width="48" height="8" rx="4"/>
  <rect class="b3" x="14" y="298" width="138" height="40" rx="6"/><rect class="b4" x="56" y="314" width="54" height="8" rx="4"/>
</svg></button>`
const dField = (k, v) => `<div class="row"><span class="k">${k}</span><span>${v}</span></div>`
const copyI = `<span class="copy-i" aria-label="Copy install id">${ic('copy', 12, 1.5)}</span>`
const deviceFields = `<div class="numbers dfields">
${dField('Channel', '<span class="mono">ios/production</span>')}
${dField('Binary', '<span class="mono">2.3.0/41</span>')}
${dField('Release', `<a class="rid" href="release.html" style="font-size:13px">${ID.new}</a>`)}
${dField('Screen', 'Checkout')}
${dField('Device', 'iPhone 15 · iOS 26.1')}
${dField('Locale', '<span class="mono">en-GB</span>')}
${dField('Email', '<a href="#" style="color:var(--tq-link)">ana@example.com</a>')}
${dField('Install', `<span class="mono">7c2e91aa…</span>${copyI}`)}
</div>`
const reportDetail = () => `<article class="detail"><div class="detail-in">
    <div class="detail-head">
      <div>
        <div class="l0">${badge('report')}<span class="mono-12 muted">#9</span></div>
        <h2>Checkout button does nothing on iPhone 15</h2>
        <p class="sub num">Opened 2${NBSP}hr. ago · Assigned to Sam</p>
      </div>
      <div class="actions head-actions">${btn('Acknowledge')}${btn('Resolve')}${iconBtn('ellipsis', 'More', { v: 'secondary' })}</div>
    </div>
    <div class="rbody">
      <div class="thread t1"><div class="msg-block"><div class="m-meta"><b>App user</b><span class="subtle num">2${NBSP}hr. ago</span></div><p class="m-body">Tap Pay now on the checkout screen and nothing happens.
Tried three times. The cart still has both items.</p></div></div>
      <div class="rside">${shot}${deviceFields}</div>
      <div class="thread t2">
        <div class="msg-block reply"><div class="m-meta">${ini('Sam', '20', 3)}<b>Sam</b><span class="subtle num">1${NBSP}hr. ago</span></div><p class="m-body">Thanks. I can reproduce it on 2.3.0. A fix goes out with the next release.</p></div>
        <div class="msg-block"><div class="m-meta"><b>App user</b><span class="subtle num">40${NBSP}min. ago</span></div><p class="m-body">Works again after I restarted the app.</p></div>
      </div>
      <div class="replybox">
        <label class="label" for="reply">Reply</label>
        <textarea id="reply" class="input ta" aria-describedby="reply-help"></textarea>
        <div class="help" id="reply-help">The app user reads this in the app. Nothing is emailed.</div>
        <div class="reply-act">${btn('Send reply', { v: 'primary', disabled: true })}</div>
      </div>
    </div>
    <div class="phone-acts">${btn('Acknowledge')}${btn('Resolve')}${iconBtn('ellipsis', 'More', { v: 'secondary' })}</div>
  </div></article>`
const feedbackPage = (modal = '') =>
  page({
    title: 'Feedback · Torq',
    active: 'feedback',
    bodyClass: modal ? 'modal-open' : '',
    extraBody: modal,
    body: `
<div class="ph desk-only"><h1 class="t-title">Feedback</h1></div>
<a class="back-link" href="feedback.html">‹${NBSP}Feedback</a>
<section class="panel panel-clip split inbox-panel show-all">
  <div class="ilist">
    <div class="ilist-head"><div class="tg" role="group" aria-label="Filter"><span class="on">Open</span><span>Mine</span><span>Resolved</span></div></div>
    <div class="ilist-body">${feedItems.map(irow).join('')}</div>
  </div>
  ${reportDetail()}
</section>`,
  })
out('feedback.html', feedbackPage())
out(
  'feedback-off.html',
  page({
    title: 'Feedback · Torq',
    active: 'feedback',
    body: `
<div class="ph"><h1 class="t-title">Feedback</h1></div>
<section class="panel" aria-label="Feedback is off"><div class="empty"><span class="e-icon">${ic('message-square', 20, 1.5)}</span><h3>Feedback is off</h3><p>Turn it on for a project, then call <code class="inl mono">Torq.sendFeedback()</code> in the app.</p><div style="margin-top:16px">${btn('Open project settings', { href: 'settings-projects.html' })}</div></div></section>`,
  }),
)
out(
  'erase.html',
  feedbackPage(
    dialog({
      title: 'Erase this install?',
      target: `7c2e91aa…<span class="dot">·</span>my-app`,
      role: 'alertdialog',
      cancelLast: true,
      body: `<p class="dialog-body">Deletes every report this install sent to my-app, with its messages, tags and screenshots. This can’t be undone.</p>`,
      foot: `${btn('Cancel', { cls: 'cancel is-focus' })}${btn('Erase install', { v: 'danger' })}`,
    }),
  ),
)

/* ------------------------------------------------------------------ announcements */
const annRows = [
  { t: 'Maintenance on Saturday', p: 'my-app', on: `<span class="mono-12">ios/production</span>`, bin: '—', shows: `3${NBSP}Dec${ar()}6${NBSP}Dec`, st: 'Showing' },
  { t: 'New checkout is rolling out', p: 'my-app', on: 'Everywhere', bin: '<span class="mono-12">2.3.0</span>', shows: `From 1${NBSP}Dec`, st: 'Showing' },
  { t: 'Holiday support hours', p: 'my-app', on: `Every platform, <span class="mono-12">production</span>`, bin: '—', shows: `8${NBSP}Dec${ar()}12${NBSP}Dec`, st: 'Scheduled' },
  { t: 'Update to the latest version', p: 'field-app', on: `<span class="mono-12">ios</span>, every channel`, bin: '<span class="mono-12">2.3.0</span>', shows: `From 9${NBSP}Dec`, st: 'Scheduled' },
]
const annOn = (r) => r.on
const annSub = (r) => `${r.on.replace(/<[^>]+>/g, '')}`
const annState = (st) => `<span class="item-state${st === 'Ended' ? '' : ' open'}">${st}</span>`
const annTitleLink = (t) => `<a href="announcement.html" style="font-weight:500">${t}</a>`
out(
  'announcements.html',
  page({
    title: 'Announcements · Torq',
    active: 'announcements',
    body: `
<div class="ph ann-ph"><h1 class="t-title">Announcements</h1><div class="actions"><div class="tg" role="group" aria-label="Show"><span class="on">Current</span><span>Ended</span></div>${btn('New announcement…', { v: 'primary', href: 'announcement-new.html' })}</div></div>
<section class="panel panel-clip tbl-wrap" aria-label="Announcements">
  <table class="tbl">
    <colgroup><col><col style="width:144px"><col style="width:240px"><col style="width:104px"><col style="width:176px"><col style="width:96px"><col style="width:56px"></colgroup>
    <thead><tr><th>Announcement</th><th>Project</th><th>Shown on</th><th>From binary</th><th>Shows</th><th>State</th><th><span class="sr">Actions</span></th></tr></thead>
    <tbody>${annRows.map((r) => `<tr><td>${annTitleLink(r.t)}</td><td>${r.p}</td><td>${r.on}</td><td>${r.bin === '—' ? '<span class="dash">—</span>' : r.bin}</td><td class="num">${r.shows}</td><td>${annState(r.st)}</td><td class="r">${menuBtn(`Actions for ${r.t}`)}</td></tr>`).join('')}</tbody>
  </table>
  <div class="cards">${annRows
    .map(
      (r) =>
        `<a class="rcard mcard" href="announcement.html" style="display:block"><span class="mcard-top"><span class="t-cell" style="font-weight:500;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${r.t}</span>${annState(r.st)}</span><span class="t-secondary num" style="display:block;margin-top:2px">${annSub(r)} · ${r.shows}</span></a>`,
    )
    .join('')}</div>
</section>`,
  }),
)

const bannerCard = (title, body, host) =>
  `<div class="pv-card"><div class="pv-t">${title}</div><div class="pv-b">${body}</div>${host ? `<div class="pv-h">${host}</div>` : ''}<span class="pv-x" aria-hidden="true">${ic('x', 12, 1.5)}</span></div>`
const preview = (cls, title, body, host) => `<section class="panel pv ${cls}" aria-label="Preview">
  <div class="pv-head"><span class="label muted">Preview</span><div class="tg" role="group" aria-label="Preview theme"><span class="th-l">Light</span><span class="th-d">Dark</span></div></div>
  <div class="skel pv-stage">${bannerCard(title, body, host)}</div>
  <p class="t-secondary pv-cap">The SDK’s default banner. An app can draw its own.</p>
</section>`
const A_TITLE = 'Service window on Sunday'
const A_BODY = 'Orders may fail between 02:00 and 03:00 UTC. Try again after 03:00.'
out(
  'announcement-new.html',
  (() => {
    const html = (modal = '') =>
      page({
        title: 'New announcement · Torq',
        active: 'announcements',
        project: 'my-app',
        trail: [{ label: 'Announcements', href: 'announcements.html' }],
        bodyClass: modal ? 'modal-open' : '',
        extraBody: modal,
        body: `
${back('Announcements', 'announcements.html')}
<div class="ph"><h1 class="t-title">New announcement</h1></div>
<div class="annform">
  <div class="form">
    <div class="field"><label class="label" for="a-proj">Project</label><span class="select"><select id="a-proj" class="input"><option>my-app</option><option>field-app</option></select>${ic('chevron-down', 12, 1.5)}</span></div>
    <div class="field"><label class="label" for="a-title">Title</label><input id="a-title" class="input" value="${A_TITLE}"></div>
    <div class="field"><label class="label" for="a-body">Body</label><textarea id="a-body" class="input ta tall96">${A_BODY}</textarea></div>
    ${preview('pv-inline', A_TITLE, A_BODY, 'status.acme.dev')}
    <div class="field"><label class="label" for="a-link">Link <span class="opt">(optional)</span></label><input id="a-link" class="input" value="https://status.acme.dev" inputmode="url" placeholder="https://"></div>
    <div class="frow">
      <div class="field"><label class="label" for="a-plat">Platform</label><span class="select"><select id="a-plat" class="input"><option>Every platform</option><option selected>ios</option><option>android</option></select>${ic('chevron-down', 12, 1.5)}</span></div>
      <div class="field"><label class="label" for="a-ch">Channel</label><span class="select"><select id="a-ch" class="input"><option>Every channel</option><option selected>production</option><option>beta</option></select>${ic('chevron-down', 12, 1.5)}</span></div>
    </div>
    <div class="field"><label class="label" for="a-bin">From binary version <span class="opt">(optional)</span></label><input id="a-bin" class="input mono" value="2.3.0" placeholder=""><span class="help">Older binaries don’t get it. For example 2.3.0 or 2.3.0/41.</span></div>
    <div class="frow">
      <div class="field"><label class="label" for="a-start">Starts</label><input id="a-start" class="input num" value="05/12/2026, 14:00"><span class="help">Your local time.</span></div>
      <div class="field"><label class="label" for="a-end">Ends <span class="opt">(optional)</span></label><input id="a-end" class="input num" value="06/12/2026, 14:00"><span class="help">Leave empty to show it until you end it.</span></div>
    </div>
    <div class="info-row ml">${ic('info', 16, 1.5)}<span>3 announcements already show on <code class="inl mono">ios/production</code>. Devices get the newest 3, so the oldest stops showing.</span></div>
    <div class="form-acts">${btn('Cancel', { v: 'ghost', href: 'announcements.html' })}${btn('Publish…', { v: 'primary' })}</div>
  </div>
  <div class="pv-col">${preview('', A_TITLE, A_BODY, 'status.acme.dev')}</div>
</div>`,
      })
    return html()
  })(),
)
out(
  'announcement-publish.html',
  page({
    title: 'New announcement · Torq',
    active: 'announcements',
    project: 'my-app',
    trail: [{ label: 'Announcements', href: 'announcements.html' }],
    bodyClass: 'modal-open',
    extraBody: dialog({
      title: 'Publish announcement?',
      target: `my-app<span class="dot">·</span>ios/production`,
      role: 'alertdialog',
      body: `<p class="dialog-body">Apps on <code class="mono inl">ios/production</code> show it after their next launch, from 5${NBSP}Dec, 14:00 until 6${NBSP}Dec, 14:00.</p><p class="footnote">Apps built with an older SDK ignore it.</p>`,
      foot: `${btn('Cancel', { cls: 'cancel is-focus' })}${btn('Publish announcement', { v: 'primary' })}`,
    }),
    body: `
${back('Announcements', 'announcements.html')}
<div class="ph"><h1 class="t-title">New announcement</h1></div>
<div class="annform">
  <div class="form">
    <div class="field"><label class="label">Project</label><span class="select"><select class="input"><option>my-app</option></select>${ic('chevron-down', 12, 1.5)}</span></div>
    <div class="field"><label class="label">Title</label><input class="input" value="${A_TITLE}"></div>
    <div class="field"><label class="label">Body</label><textarea class="input ta tall96">${A_BODY}</textarea></div>
    ${preview('pv-inline', A_TITLE, A_BODY, 'status.acme.dev')}
    <div class="field"><label class="label">Link <span class="opt">(optional)</span></label><input class="input" value="https://status.acme.dev"></div>
    <div class="form-acts">${btn('Cancel', { v: 'ghost' })}${btn('Publish…', { v: 'primary' })}</div>
  </div>
  <div class="pv-col">${preview('', A_TITLE, A_BODY, 'status.acme.dev')}</div>
</div>`,
  }),
)
out(
  'announcement.html',
  page({
    title: 'Maintenance on Saturday · Torq',
    active: 'announcements',
    project: 'my-app',
    trail: [{ label: 'Announcements', href: 'announcements.html' }],
    body: `
${back('Announcements', 'announcements.html')}
<div class="ph wrap-acts"><h1 class="t-title">Maintenance on Saturday<span class="t-cell muted" style="font-weight:400">Showing</span></h1><div class="actions">${btn('Duplicate…')}${btn('End announcement…')}</div></div>
<div class="annform detail-ann">
  <section class="panel panel-clip">
    <dl class="dl">
      <dt>Project</dt><dd>my-app</dd>
      <dt>Title</dt><dd>Maintenance on Saturday</dd>
      <dt>Body</dt><dd class="wrap">Orders may fail between 02:00 and 03:00 UTC. Try again after 03:00.</dd>
      <dt>Link</dt><dd><a href="#" style="color:var(--tq-link)">https://status.acme.dev</a></dd>
      <dt>Platform</dt><dd><span class="mono-12">ios</span></dd>
      <dt>Channel</dt><dd><span class="mono-12">production</span></dd>
      <dt>From binary version</dt><dd><span class="dash">—</span></dd>
      <dt>Starts</dt><dd class="num">3${NBSP}Dec, 14:00</dd>
      <dt>Ends</dt><dd class="num">6${NBSP}Dec, 14:00</dd>
      <dt>Published by</dt><dd>Sam</dd>
      <dt>Published</dt><dd class="num">3${NBSP}Dec, 13:52</dd>
    </dl>
  </section>
  <div class="pv-col">${preview('', 'Maintenance on Saturday', 'Orders may fail between 02:00 and 03:00 UTC. Try again after 03:00.', 'status.acme.dev')}</div>
</div>`,
  }),
)

/* ------------------------------------------------------------------ the shell, open */
out('account-menu.html', releasePage({ menu: 'account' }))
out('switcher.html', releasePage({ menu: 'switcher' }))

const kbdRow = (desc, keys) => `<div class="kr"><span>${desc}</span><span class="keys">${keys}</span></div>`
const then = '<span class="then">then</span>'
const shortcutsDialog = () =>
  dialog({
    title: 'Keyboard shortcuts',
    target: '',
    footCls: 'sc-foot',
    body: `<div class="kgroup"><div class="label muted">Anywhere</div>
    ${kbdRow('Show this list', '<kbd>?</kbd>')}
    ${kbdRow('Open the inbox', `<kbd>g</kbd>${then}<kbd>i</kbd>`)}
    ${kbdRow('Open projects', `<kbd>g</kbd>${then}<kbd>p</kbd>`)}
    ${kbdRow('Focus the newest toast', '<kbd>Alt</kbd><kbd>T</kbd>')}
    ${kbdRow('Undo, while a toast offers it', `${kbdCmd}<kbd>Z</kbd>`)}
    ${kbdRow('Close a dialog or a menu', '<kbd>Esc</kbd>')}</div>
  <div class="kgroup"><div class="label muted">In the inbox list</div>
    ${kbdRow('Move down, move up', '<kbd>j</kbd><kbd>k</kbd>')}
    ${kbdRow('Open the item', '<kbd>Enter</kbd>')}
    ${kbdRow('Acknowledge', '<kbd>a</kbd>')}
    ${kbdRow('Resolve', '<kbd>r</kbd>')}</div>
  <div class="kfoot"><span class="switch on" role="switch" aria-checked="true" aria-labelledby="sc-l"></span><span id="sc-l" class="t-cell">Single-key shortcuts</span><span class="t-secondary">No shortcut changes a release.</span></div>`,
    foot: '',
  })
out(
  'shortcuts.html',
  page({
    title: `(${OPEN_ITEMS}) Inbox · Torq`,
    active: 'inbox',
    bodyClass: 'modal-open',
    extraBody: shortcutsDialog(),
    body: inboxBody(),
  }),
)

const PM_ROWS = [
  ['Projects', 'projects.html', true],
  ['Inbox', 'inbox.html', false, `<span class="count crit num">${OPEN_ITEMS}</span>`],
  ['Feedback', 'feedback.html'],
  ['Announcements', 'announcements.html'],
  ['Settings', 'settings-projects.html'],
]
const phoneMenuAside = () => `<aside class="pmenu" role="dialog" aria-modal="true" aria-label="Menu">
  <div class="pm-head">${ini('Chakra', '', 2)}<div class="pm-who"><b>Chakra</b>Owner</div><button type="button" class="iconbtn44" aria-label="Close menu">${ic('x', 20, 1.5)}</button></div>
  <nav class="pm-rows" aria-label="Main">${PM_ROWS.map(([n, h, cur, extra = '']) => `<a class="pm-row${cur ? ' cur' : ''}" href="${h}"${cur ? ' aria-current="page"' : ''}><span>${n}</span>${extra}</a>`).join('')}</nav>
  <div class="pm-sep"></div>
  <div class="pm-row pm-theme"><span>Theme</span><div class="tg" role="group" aria-label="Theme"><span class="th-l">Light</span><span class="th-d">Dark</span><span>System</span></div></div>
  <div class="pm-sep"></div>
  <nav class="pm-rows"><a class="pm-row" href="settings-passkeys.html"><span>Passkeys</span></a><a class="pm-row" href="settings-tokens.html"><span>Tokens</span></a><a class="pm-row" href="sign-in.html"><span>Sign out</span></a></nav>
  <div class="pm-foot mono-12">${HOST}</div>
</aside>`
out(
  'phone-menu.html',
  page({
    title: 'Projects · Torq',
    active: '',
    banner: true,
    bodyClass: 'modal-open',
    body: `
<div class="ph"><h1 class="t-title">Projects</h1></div>
${projectPanel('my-app', 3, [projectRow({ ch: CH('ios/production'), id: ID.new, state: badge('rolling', { pct: 10 }), adopt: '7.1%', rate: [31, 508], alert: true })])}`,
    extraBody: `<div class="pm-scrim">${phoneMenuAside()}</div>`,
  }),
)

/* ------------------------------------------------------------------ unpause and re-enable */
// `auto`: the failure-rate check paused it (the open item has auto_paused_at), so one more line says so.
const unpauseDialog = ({ auto = true, labelledby = 'dlg-title' } = {}) =>
  dialog({
    labelledby,
    title: 'Unpause rollout at 10%?',
    target: targetLine,
    role: 'alertdialog',
    body: `<div class="crit-row num">${ic('triangle-alert', 16, 1.5)}<span>Alert #12 is open: failure rate 6.1% (4.3–8.5).</span></div>
  ${auto ? `<p class="auto-line num">The failure-rate check paused this 14${NBSP}min. ago. It won’t pause it again.</p>` : ''}
  <p class="dialog-body num" style="margin-top:16px">Up to about <b>169</b> more devices can get this release on their next launch.</p>
  <p class="footnote num">${footnote}</p>`,
    foot: `${btn('Cancel', { cls: 'cancel is-focus' })}${btn('Unpause rollout', { v: 'primary' })}`,
  })
const reenableDialog = () =>
  dialog({
    title: 'Re-enable release?',
    target: targetLine,
    role: 'alertdialog',
    body: `<p class="line-muted">It goes live at 10%. Re-enabling also unpauses it.</p>
  <p class="dialog-body num" style="margin-top:12px">Up to about <b>581</b> devices can get this release again on their next launch.</p>
  <p class="footnote num">${footnote}</p>`,
    foot: `${btn('Cancel', { cls: 'cancel is-focus' })}${btn('Re-enable release', { v: 'primary' })}`,
  })
out('unpause.html', releasePage({ story: 'paused', modal: unpauseDialog() }))
out('reenable.html', releasePage({ story: 'stopped', modal: reenableDialog() }))

/* ------------------------------------------------------------------ release: loading, offline, stale, the 5 Dec tooltip */
out('release-loading.html', releasePage({ loading: true }))
out('release-offline.html', releasePage({ offline: true }))
out('release-stale.html', releasePage({ stale: true }))
out('release-event.html', releasePage({ cross: 6, tipOn: 'failure', hoverDay: 6 }))

/* ------------------------------------------------------------------ inbox, loading */
const inboxLoadingBody = () => `
<div class="ph desk-only"><h1 class="t-title">Inbox</h1></div>
<section class="panel panel-clip split inbox-panel inbox-load" aria-busy="true">
  <div class="ilist">
    <div class="ilist-head"><div class="tg" role="group" aria-label="Filter"><span class="on">Open</span><span>Mine</span><span>Alerts</span><span>Reports</span><span>Reminders</span></div></div>
    <div class="ilist-body">${[1, 2, 3, 4, 5].map(() => `<div class="irow sk-irow" aria-hidden="true"><span class="l1">${sk('60%', '12px')}</span><span class="l2">${sk('30%', '12px')}</span></div>`).join('')}</div>
  </div>
  <article class="detail" aria-hidden="true"><div class="detail-in">
    <div class="detail-head"><div>
      <div class="l0 sk-l0">${sk('64px', '22px')}</div>
      <div class="sk-h2">${sk('50%', '16px')}</div>
      <div class="sk-sub">${sk('30%', '12px')}</div>
    </div></div>
  </div></article>
</section>`
out('inbox-loading.html', page({ title: 'Inbox · Torq', active: 'inbox', body: inboxLoadingBody() }))

/* ------------------------------------------------------------------ 12. kit */
const states = ['Default', 'Hover', 'Pressed', 'Focus-visible', 'Disabled', 'In flight']
const variants = [
  ['Primary', 'primary'],
  ['Secondary', 'secondary'],
  ['Ghost', 'ghost'],
  ['Danger', 'danger'],
  ['Danger solid', 'danger-solid'],
]
const RESTING = { primary: 'Pause rollout', secondary: 'Raise rollout…', ghost: 'Raise rollout…', danger: 'Remove Sam…', 'danger-solid': 'Stop release' }
const INFLIGHT = { primary: 'Pausing…', secondary: 'Raising…', ghost: 'Raising…', danger: 'Removing…', 'danger-solid': 'Stopping…' }
const REST_W = { primary: 107, secondary: 114, ghost: 114, danger: 119, 'danger-solid': 104 }
const stateCls = ['', 'is-hover', 'is-pressed', 'is-focus', 'is-disabled', 'is-busy']
const btnMatrix = variants
  .map(([name, v]) => {
    const cells = stateCls
      .map((s, i) => {
        const inflight = i === 5
        const label = inflight ? INFLIGHT[v] : RESTING[v]
        const icon = inflight ? ic('loader', 14, 1.5, 'spinner') : ''
        // The in-flight button keeps its resting width, so the row doesn't jump.
        const attrs = inflight ? ` style="min-width:${REST_W[v]}px"` : ''
        return `<div>${btn(label, { v, cls: s, icon, disabled: i === 4, busy: inflight, attrs })}</div>`
      })
      .join('')
    return `<div class="kit-label">${name}</div>${cells}`
  })
  .join('')
const kitStateBadges = `
<div class="kit-row">${badge('stopped')}${badge('paused', { pct: 25 })}${badge('rolling', { pct: 10 })}${badge('live')}${badge('embedded')}</div>
<div class="kit-row" style="margin-top:16px">${badge('alert')}${badge('reminder')}${badge('report')}<span class="badge badge-sm b-neutral">ios</span><span class="count crit num">3</span><span class="count num">12</span><span class="count num">99+</span></div>
<div class="kit-row" style="margin-top:16px"><span class="item-state open">Open</span><span class="item-state">Acknowledged</span><span class="item-state">Resolved</span></div>
<p class="kit-cap" style="margin-top:8px">The Open filter and the top-bar count both list every unresolved item: open and acknowledged.</p>`
const kit = `
<div class="ph"><div><h1 class="t-title">Kit</h1><p class="sub">Dev build only.</p></div><div class="actions"><div class="tg" role="group" aria-label="Theme"><span class="th-l">Light</span><span class="th-d">Dark</span><span>System</span></div></div></div>

<section class="kit-sec"><h2>Buttons</h2><p class="kit-cap" style="margin-bottom:12px">32 px high; 44 px under coarse pointers. The primary is the one filled button on a screen.</p>
<div class="panel kit-box" style="overflow-x:auto"><div class="kit-grid kit-btns"><div></div>${states.map((s) => `<div class="kit-label">${s}</div>`).join('')}${btnMatrix}</div>
<div class="kit-row" style="margin-top:24px">${btn('With icon', { icon: ic('copy', 16, 1.5) })}${iconBtn('ellipsis', 'More', { v: 'secondary' })}${iconBtn('x', 'Close')}${btn('Small', { cls: 'btn-sm' })}${btn('Touch, 44 px', { v: 'primary', attrs: ' style="height:44px;font-size:15px;letter-spacing:-0.009em"' })}</div></div></section>

<section class="kit-sec"><h2>State badges and counts</h2><div class="panel kit-box">${kitStateBadges}</div></section>

<section class="kit-sec"><h2>Inputs</h2>
<div class="panel kit-box"><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:20px 24px;align-items:start">
  <div class="field"><label class="label">Default</label><input class="input" value="" placeholder="Name"></div>
  <div class="field"><label class="label">Hover</label><input class="input is-hover" value="Chakra"></div>
  <div class="field"><label class="label">Focus</label><input class="input is-focus" value="Chakra"></div>
  <div class="field"><label class="label" for="inv">Invalid</label><input id="inv" class="input invalid" value="svc:" aria-invalid="true" aria-describedby="inv-e"><span id="inv-e" class="err">${ic('triangle-alert', 12, 1.75)}Enter a name with at least 2 characters.</span></div>
  <div class="field"><label class="label">Disabled</label><input class="input is-disabled" value="Locked" disabled></div>
  <div class="field"><label class="label">Native select</label><span class="select"><select class="input"><option>Releaser</option></select>${ic('chevron-down', 12, 1.5)}</span><span class="help">Owners can change roles.</span></div>
  <div class="field"><label class="label">Confirmation <span class="opt">(optional)</span></label><div class="input-wrap"><input class="input mono" value="ios/production"><span class="adorn">${ic('check', 12, 2)}</span></div></div>
</div></div></section>

<section class="kit-sec"><h2>Selection and toggles</h2>
<div class="panel kit-box"><div class="kit-row" style="gap:32px;align-items:flex-start">
  <div><div class="kit-label" style="margin-bottom:8px">Toggle group</div><div class="tg" role="group"><span>7${NBSP}days</span><span class="on">14${NBSP}days</span><span>30${NBSP}days</span><span>90${NBSP}days</span></div></div>
  <div style="min-width:280px"><div class="kit-label" style="margin-bottom:8px">Tabs</div><div class="tabs"><span class="tab on">Releases</span><span class="tab">Binaries</span><span class="tab">Adoption</span></div></div>
  <div><div class="kit-label" style="margin-bottom:8px">Switch</div><div class="kit-row"><span class="switch" role="switch" aria-checked="false"></span><span class="switch on" role="switch" aria-checked="true"></span><span class="switch on is-focus" role="switch" aria-checked="true"></span></div></div>
  <div><div class="kit-label" style="margin-bottom:8px">Checkbox</div><div class="kit-row"><span class="check"></span><span class="check on">${ic('check', 12, 2)}</span><span class="check on is-focus">${ic('check', 12, 2)}</span><span class="check is-disabled"></span></div></div>
  <div><div class="kit-label" style="margin-bottom:8px">Radio</div><div class="kit-row"><span class="radio"></span><span class="radio on"></span><span class="radio on is-focus"></span><span class="radio is-disabled"></span></div></div>
  <div><div class="kit-label" style="margin-bottom:8px">Kbd</div><div class="kit-row"><kbd>${ic('command', 10, 1.5)}</kbd><kbd>Z</kbd><kbd>g</kbd><kbd>i</kbd><kbd>Ctrl</kbd><kbd>?</kbd></div></div>
</div></div></section>

<section class="kit-sec"><h2>Floating layers</h2>
<div class="panel kit-box"><div class="kit-row" style="align-items:flex-start;gap:32px">
  <div><div class="kit-label" style="margin-bottom:8px">Tooltip</div><span class="tip">Releasers and owners can pause a rollout.</span></div>
  <div><div class="kit-label" style="margin-bottom:8px">Action menu</div><div class="menu" style="animation:none"><div class="menu-item hi">${ic('trending-up', 16, 1.5)}Raise rollout…</div><div class="menu-item">${ic('undo-2', 16, 1.5)}Roll back…</div><div class="menu-item">${ic('copy', 16, 1.5)}Copy release id</div></div></div>
  <div><div class="kit-label" style="margin-bottom:8px">Account menu</div><div class="kit-static">${accountMenu()}</div></div>
  <div><div class="kit-label" style="margin-bottom:8px">Project switcher</div><div class="kit-static">${switcherMenu('my-app')}</div></div>
</div></div></section>

<section class="kit-sec"><h2>Shortcuts and phone menu</h2>
<div class="panel kit-box"><div class="kit-row" style="align-items:flex-start;gap:32px">
  <div class="kit-static" style="width:560px;max-width:100%"><div class="kit-label" style="margin-bottom:8px">Keyboard shortcuts</div>${shortcutsDialog()}</div>
  <div class="kit-pm"><div class="kit-label" style="margin-bottom:8px">Phone menu, 320 px</div><div class="kit-pm-box">${phoneMenuAside()}</div></div>
</div></div></section>

<section class="kit-sec"><h2>Chart events</h2>
<p class="kit-cap" style="margin-bottom:12px">Marks sit in a 16 px lane above the plot, in the state badges’ icons and colours. Two or more on one day become a count chip, with a critical triangle first when an alert opened.</p>
<div class="panel kit-box"><div class="kit-row" style="gap:24px">${Object.keys(EV)
  .map((k) => `<span class="kit-ev">${glyph(k, 10)}<span class="t-secondary">${EV[k].label}</span></span>`)
  .join('')}</div>
<div class="kit-row" style="gap:24px;margin-top:16px"><span class="kit-ev"><svg width="30" height="16" viewBox="0 0 30 16" aria-hidden="true"><rect class="ch-chip-box" x="0.5" y="0.5" width="${(chipW(3, true) - 1).toFixed(1)}" height="15" rx="3.5"/><g transform="translate(5 2)">${ic('triangle-alert', 12, 1.75, 'ev-g ev-crit')}</g><text class="ch-chip-n" x="19" y="12">3</text></svg><span class="t-secondary">Chip with an alert</span></span><span class="kit-ev"><svg width="18" height="16" viewBox="0 0 18 16" aria-hidden="true"><rect class="ch-chip-box" x="0.5" y="0.5" width="${(chipW(2, false) - 1).toFixed(1)}" height="15" rx="3.5"/><text class="ch-chip-n" x="5" y="12">2</text></svg><span class="t-secondary">Chip</span></span></div></div>
<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px;margin-top:16px;align-items:start">
  <section class="panel chart-panel"><div class="ct-row"><h3 class="ct">Failure rate</h3><div class="ct-keys"><span class="ckey prev"><svg width="12" height="2" viewBox="0 0 12 2" aria-hidden="true"><line class="ch-prev" x1="0" x2="12" y1="1" y2="1"/></svg>Previous release ${PREV_ID8}${NBSP}${pct1(PREV.rate)}</span></div></div><div class="chart-wrap"><div class="chart-narrow" style="display:block">${chart({ W: 311, plotH: 120, N: 7, xIdx: [0, 3, 6], xLab: [dShort(day(6)), dShort(day(3)), dShort(day(0))], hideTight: true, series: [{ k: 's1', data: RD.rate }], band: RD.band, yMax: 10, ticks: [5, 10], fmtY: (v) => v + '%', threshold: 5, prevLevel: PREV.rate, events: RELEASE_EVENTS.paused, hoverDay: 6, aria: 'Failure rate with events and the previous release' }).svg}</div></div></section>
  <div class="kit-static"><div class="kit-label" style="margin-bottom:8px">Day tooltip with events</div><div class="chart-tip has-ev" style="position:static;pointer-events:auto"><div class="d num">${dLong(day(0))}</div><div class="row"><i class="sw"></i><span>Failure rate</span><span class="v num">${pct1(RD.rate[6])}</span></div><div class="n num">n = ${RD.n[6]}</div><div class="evsep"></div>${[E.r2, E.op, E.pa].map((e) => evRow(e)).join('')}</div></div>
  <div class="kit-static"><div class="kit-label" style="margin-bottom:8px">Tile with the previous-release line</div><section class="panel stat" style="max-width:260px"><div class="lab">Failure rate</div><div class="val num">6.1<span class="u">%</span></div><div class="fact num">95%${NBSP}interval 4.3–8.5</div>${cmpLine()}${badge('alert')}</section></div>
</div></section>

<section class="kit-sec"><h2>Settings rows</h2>
<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px;align-items:start">
  <section class="panel panel-clip" style="grid-column:1/-1">${checkRow({ name: 'Failure rate', line: 'Alerts when the lower bound of a release’s failure rate passes the threshold.', inputs: [['Threshold', '5', '%'], ['Minimum launches', '50']] })}</section>
  <section class="panel panel-clip"><div class="lrow"><div class="lmain"><div class="lt">Passkey added 12${NBSP}Nov.</div><div class="ls num">Last used 2${NBSP}hr. ago</div></div>${btn('Remove', { v: 'ghost' })}</div></section>
  <section class="panel" style="padding:16px"><div class="kit-label" style="margin-bottom:8px">Passkey error, inline above the list</div>${passkeyError.replace('class="crit-row pk-err"', 'class="crit-row pk-err" style="margin-top:0"')}</section>
  <section class="panel" style="padding:16px"><div class="kit-label" style="margin-bottom:8px">Dead link</div><div class="crit-row q-dead ml" role="alert">${ic('triangle-alert', 16, 1.5)}<span>This invite has expired or was already used. Ask an owner for a new one.</span></div></section>
  <section class="panel" style="padding:16px"><div class="kit-label" style="margin-bottom:8px">One-time token</div><div style="display:flex;gap:8px"><input class="input mono" value="tqp_9f3kQ7vN2xLm8TcR4z" aria-label="Token" readonly>${btn('Copy token', { icon: ic('copy', 16, 1.5) })}</div></section>
</div></section>

<section class="kit-sec"><h2>Feedback and announcements</h2>
<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px;align-items:start">
  <section class="panel" style="padding:16px"><div class="kit-label" style="margin-bottom:8px">Message and team reply</div><div class="msg-block"><div class="m-meta"><b>App user</b><span class="subtle num">2${NBSP}hr. ago</span></div><p class="m-body">Tap Pay now on the checkout screen and nothing happens.</p></div><div class="msg-block reply" style="margin-top:12px"><div class="m-meta">${ini('Sam', '20', 3)}<b>Sam</b><span class="subtle num">1${NBSP}hr. ago</span></div><p class="m-body">Thanks. I can reproduce it on 2.3.0.</p></div></section>
  <div class="kit-pv" style="max-width:400px">${preview('', 'Maintenance on Saturday', 'Orders may fail between 02:00 and 03:00 UTC. Try again after 03:00.', 'status.acme.dev')}</div>
</div></section>

<section class="kit-sec"><h2>Loading, offline, stale</h2>
<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px;align-items:start">
  <section class="panel stat" aria-busy="true"><div class="lab">Failure rate</div><div class="val sk-val"><span class="skel" style="width:72px;height:28px"></span></div><div class="fact sk-fact"><span class="skel" style="width:120px;height:12px"></span></div></section>
  <section class="panel panel-clip inbox-load" aria-busy="true" style="display:block"><div class="irow sk-irow"><span class="skel" style="height:12px;width:40%"></span><span class="skel" style="height:12px;width:70%;margin-top:8px"></span></div></section>
  <div class="banner banner-off">${ic('wifi-off', 16, 1.5)}<span>You’re offline. Showing data from${NBSP}10:42.</span></div>
  ${staleRow()}
  <div class="banner" role="status">${ic('triangle-alert', 16, 1.5)}<span>Checks haven’t run since${NBSP}10:42.</span><a href="settings-deployment.html">Deployment${ic('chevron-right', 12, 1.75)}</a></div>
</div></section>

<section class="kit-sec"><h2>Alert dialog</h2>
<p class="kit-cap" style="margin-bottom:12px">On a phone a dialog becomes a bottom sheet. In the stop and roll-back sheets, Cancel sits in the ActionBar’s box and the red button above it.</p>
<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(360px,100%),1fr));gap:16px;align-items:start">
  <div class="kit-static"><div class="kit-label" style="margin-bottom:8px">Unpause, with an open alert</div>${unpauseDialog()}</div>
  <div class="kit-static"><div class="kit-label" style="margin-bottom:8px">Roll back, the newest release chosen</div>${rollbackNewestSample()}</div>
</div></section>

<section class="kit-sec"><h2>ActionBar and the Actions… sheet</h2>
<p class="kit-cap" style="margin-bottom:12px">Phone only. The bar’s 48 px box holds the state’s primary action. With no primary it holds Actions…, which opens a sheet of the allowed actions; Stop release… is never the bar’s own button. A sheet’s confirm (Cancel, for Stop, Roll back and this one) lands in the same box.</p>
<div class="panel kit-box"><div class="kit-row" style="align-items:flex-start;gap:32px">
  <div class="kit-col"><div class="kit-label" style="margin-bottom:8px">A primary: rolling out, alert open</div><div class="kit-bar">${releaseBar('rolling', false, true)}</div></div>
  <div class="kit-col"><div class="kit-label" style="margin-bottom:8px">No primary: rolling out, no alert</div><div class="kit-bar">${releaseBar('rolling', false, false)}</div></div>
  <div class="kit-col"><div class="kit-label" style="margin-bottom:8px">Paused with an alert: none filled</div><div class="kit-bar">${releaseBar('paused', false, true)}</div></div>
  <div class="kit-col"><div class="kit-label" style="margin-bottom:8px">The Actions… sheet</div><div class="kit-sheet">${actionsSheet('rolling', false)}</div></div>
</div></div></section>

<section class="kit-sec"><h2>Toasts</h2>
<div class="panel kit-box"><div style="display:grid;gap:12px;max-width:356px">
  <div class="toast static" style="animation:none"><span>Copied</span></div>
  <div class="toast static" style="animation:none"><span>Paused at 10%.</span><a class="t-action" href="#">Unpause…</a></div>
  <div class="toast static" style="animation:none"><span class="t-icon">${ic('triangle-alert', 16, 1.5)}</span><span>Couldn’t save the role for Sam.</span><button type="button" class="t-close" aria-label="Dismiss">${ic('x', 12, 1.5)}</button></div>
</div></div></section>

<section class="kit-sec"><h2>Meter, chip, initials</h2>
<div class="panel kit-box"><div class="kit-row" style="gap:32px;align-items:flex-start">
  <div style="width:200px"><div class="kit-label">RolloutMeter, rolling out 10%</div>${rolloutMeter(10)}<div class="kit-label" style="margin-top:12px">Paused at 25%</div>${rolloutMeter(25, 'warn')}<div class="kit-label" style="margin-top:12px">Stopped at 50%</div>${rolloutMeter(50, 'stopped')}</div>
  <div><div class="kit-label" style="margin-bottom:8px">CommandChip</div><span class="chip">torq publish<button type="button" aria-label="Copy command">${ic('copy', 12, 1.5)}</button></span> <span class="chip">torq publish<button type="button" aria-label="Copied">${ic('check', 12, 1.5)}</button></span></div>
  <div><div class="kit-label" style="margin-bottom:8px">Initials, 28 / 24 / 20</div><div class="kit-row">${['Chakra', 'Sam', 'Priya', 'Maya', 'Noor'].map((n, i) => ini(n, '', i + 1)).join('')}${ini('Sam', '24', 3)}${ini('Sam', '20', 3)}</div></div>
</div></div></section>

<section class="kit-sec"><h2>Loading, empty, error</h2>
<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px">
  <section class="panel panel-clip" aria-busy="true"><div style="padding:16px;display:grid;gap:12px">${[40, 60, 30, 60, 40].map((w) => `<span class="skel" style="height:12px;width:${w}%"></span>`).join('')}</div></section>
  <section class="panel" style="padding:16px"><span class="skel" style="height:12px;width:40%"></span><span class="skel" style="height:28px;width:30%;margin-top:12px"></span><span class="skel hatch" style="height:96px;margin-top:12px;border-radius:4px"></span></section>
  <section class="panel"><div class="empty"><span class="e-icon">${ic('inbox', 20, 1.5)}</span><h3>Nothing open</h3><p>Alerts, reminders and feedback reports appear here.</p></div></section>
  <section class="panel"><div class="empty"><span class="e-icon" style="color:var(--tq-crit-icon)">${ic('triangle-alert', 20, 1.5)}</span><h3>Couldn’t load releases.</h3><p>The server answered with 503.</p><div style="margin-top:16px">${btn('Try again')}</div></div></section>
</div>
<div style="margin-top:16px;display:grid;gap:8px">
  <div class="panel" style="padding:8px 16px;display:flex;align-items:center;gap:12px;font-size:13px;line-height:20px"><span>Couldn’t refresh. Showing data from 10:42.</span><span style="margin-left:auto">${btn('Retry', { cls: 'btn-sm' })}</span></div>
  <div class="banner banner-neutral">${ic('wifi-off', 16, 1.5)}<span>You’re offline. Showing data from 10:42.</span></div>
</div></section>

<section class="kit-sec"><h2>More states</h2>
<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px;align-items:start">
  <section class="panel" style="padding:16px"><div class="kit-label" style="margin-bottom:8px">Small-sample cell</div><span class="t-cell">${fr(3, 11)}</span><div class="t-secondary" style="margin-top:4px">Fewer than 20 launches: the count, not a rate.</div></section>
  <section class="panel"><div class="empty"><span class="e-icon">${ic('search', 20, 1.5)}</span><h3>No items match</h3><div style="margin-top:16px">${btn('Clear filters')}</div></div></section>
  <section class="panel"><div class="empty"><span class="e-icon">${ic('lock', 20, 1.5)}</span><h3>Your role can’t open this.</h3><p>Owners can.</p></div></section>
  <section class="panel" style="padding:16px"><div class="kit-label" style="margin-bottom:8px">Sheet failure row</div><div class="crit-row" style="margin-top:0">${ic('triangle-alert', 16, 1.5)}<span>Couldn’t pause. The server answered with 503.</span><span style="margin-left:auto">${btn('Try again', { cls: 'btn-sm' })}</span></div></section>
  <section class="panel" style="padding:16px"><div class="kit-label" style="margin-bottom:8px">Disabled preset</div><div class="presets">${btn('25%', { cls: 'btn-sm preset', disabled: true })}${btn('50%', { cls: 'btn-sm preset' })}${btn('100%', { cls: 'btn-sm preset' })}</div></section>
</div>
<div class="kit-hdr" style="margin-top:16px;display:grid;gap:16px">
  <section class="panel" style="padding:16px"><div class="kit-label" style="margin-bottom:12px">Paused release header</div><div class="ph"><div><h1 class="t-title">Release <span class="id">${ID.new}</span>${badge('paused', { pct: 10 })}</h1><p class="sub">Published 6${NBSP}days ago by ${SVC}</p></div><div class="actions">${btn('Stop release…')}${btn('Raise rollout…')}${btn('Unpause rollout…', { v: 'primary' })}${iconBtn('ellipsis', 'More actions', { v: 'secondary' })}</div></div></section>
  <section class="panel" style="padding:16px"><div class="kit-label" style="margin-bottom:12px">Stopped release header</div><div class="ph"><div><h1 class="t-title">Release <span class="id">${ID.new}</span>${badge('stopped')}</h1><p class="sub">Published 6${NBSP}days ago by ${SVC}</p></div><div class="actions">${btn('Re-enable release…')}${iconBtn('ellipsis', 'More actions', { v: 'secondary' })}</div></div></section>
  <section class="panel" style="padding:16px"><div class="kit-label" style="margin-bottom:12px">Stop, over 1,000 devices: type to confirm</div>
    <div class="dialog w560" role="group" aria-label="Stop release sample" style="animation:none;box-shadow:var(--tq-shadow-menu);margin:0">
      <h2>Stop release?</h2>
      <p class="target">${targetLine}</p>
      <p class="dialog-body num">About <b>3,870</b> devices move off it on their next launch, to <code class="mono inl">${ID.live}</code> where they are in its rollout, otherwise to the bundle in the store build.</p>
      <p class="footnote num">${footnote}</p>
      <div class="field confirm-field"><label class="label" for="kit-confirm">Type <code class="inl mono">ios/production</code> to confirm</label>
      <input id="kit-confirm" class="input mono" value="" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"></div>
      <div class="dialog-foot">${btn('Cancel', { cls: 'cancel' })}${btn('Stop release', { v: 'danger-solid', disabled: true })}</div>
    </div>
  </section>
</div></section>

<section class="kit-sec"><h2>Type</h2>
<div class="panel kit-box">${[
  ['Display, Hedvig 28 / 32', '<span class="t-display">Nothing at this address</span>'],
  ['Page title, 20 / 28 600', '<span class="t-title">Release <span class="mono" style="font-weight:500">01JG8Q2M…</span></span>'],
  ['Section and dialog title, 16 / 24 600', '<span class="t-section">Failure reasons</span>'],
  ['Body, 14 / 20 400', '<span class="t-body">Up to about <b style="font-weight:600">2,300</b> more devices can get this release.</span>'],
  ['Table cell, 13 / 20 .num', '<span class="t-cell num">6.1% (4.3–8.5) · 82.0% · 3,870</span>'],
  ['Label, 12 / 16 500', '<span class="t-label">Failure rate</span>'],
  ['Secondary, 12 / 16 400', `<span class="t-secondary">Published 6 days ago by ${SVC}</span>`],
  ['Micro, 11 / 16 .num', '<span class="t-micro num">28 Nov  1 Dec  5 Dec  UTC</span>'],
  ['Stat, 28 / 32 500 .num', '<span class="t-stat num">82.0%</span>'],
  ['Mono, 13 / 20', '<span class="mono">01JG8Q2M… · ios/production</span>'],
]
  .map(([a, b]) => `<div class="type-row"><span class="kit-cap">${a}</span><span>${b}</span></div>`)
  .join('')}</div></section>

<section class="kit-sec"><h2>Colour</h2>
<div class="panel kit-box"><div class="swatch-grid">${[
  ['Page', '--background'],
  ['Surface', '--card'],
  ['Raised', '--popover'],
  ['Strip', '--muted'],
  ['Hover', '--accent'],
  ['Selected row', '--tq-selected'],
  ['Rule', '--border'],
  ['Rule strong', '--tq-rule-strong'],
  ['Control border', '--input'],
  ['Text', '--foreground'],
  ['Text muted', '--muted-foreground'],
  ['Text subtle', '--tq-subtle'],
  ['Accent', '--primary'],
  ['Danger solid', '--destructive'],
  ['Good tint', '--tq-good-tint'],
  ['Warning tint', '--tq-warn-tint'],
  ['Critical tint', '--tq-crit-tint'],
  ['Info tint', '--tq-info-tint'],
  ['Series slot 1', '--tq-series-1'],
  ['Series slot 2', '--tq-series-2'],
  ['Series slot 3', '--tq-series-3'],
  ['Older releases', '--tq-series-older'],
  ['Store build', '--tq-series-store'],
  ['Threshold', '--tq-threshold'],
]
  .map(([n, v]) => `<div class="sw"><i style="background:var(${v})"></i><span>${n}<br><span class="mono-12 muted">${v}</span></span></div>`)
  .join('')}</div></div></section>
`
out(
  'kit.html',
  page({ title: 'Kit · Torq', active: '', body: kit, project: 'my-app' }),
)

/* ------------------------------------------------------------------ the clickable prototype */
// prototype.html: the Pause path (S1, S2, S3, S3p, L, D1, D2), drawn from the same functions as the static pages. Behaviour is in
// proto.js, keyframes and states in proto.css. One state object ({ paused }) plus what is open decides what shows.
const SLUG = { 'my-app': 'my-app', 'field-app': 'field-app', 'All projects': 'deployment' }
const protoRow = (it) => irow({ ...it, sel: false, href: `#/inbox/${SLUG[it.p]}/${it.n}` })
const stubDetail = (it) => `<article class="detail" data-detail="${it.n}" hidden><div class="detail-in">
    <div class="detail-head">
      <div>
        <div class="l0">${badge(it.sev)}<span class="mono-12 muted">#${it.n}</span></div>
        <h2>${it.t}</h2>
        <p class="sub num">Opened ${it.age} ago · ${it.who ?? 'Unassigned'}</p>
      </div>
      <div class="actions head-actions">${it.ack ? btn('Acknowledge', { disabled: true, attrs: ' data-tip="Already acknowledged."' }) : btn('Acknowledge')}${btn('Resolve')}${iconBtn('ellipsis', 'More', { v: 'secondary' })}</div>
    </div>
    <p class="stub-note">Only alert #12 is live in this prototype.</p>
    <div class="phone-acts">${it.ack ? btn('Acknowledge', { disabled: true, attrs: ' data-tip="Already acknowledged."' }) : btn('Acknowledge')}${btn('Resolve')}${iconBtn('ellipsis', 'More', { v: 'secondary' })}</div>
  </div></article>`
const protoInbox = () => `
<div class="ph p-ph-inbox"><h1 class="t-title" tabindex="-1">Inbox</h1></div>
<a class="back-link" href="#/inbox" data-back-inbox>‹${NBSP}Inbox</a>
<section class="panel panel-clip split inbox-panel" id="p-split">
  <div class="ilist">
    <div class="ilist-head"><div class="tg" role="group" aria-label="Filter"><span class="on">Open</span><span>Mine</span><span>Alerts</span><span>Reports</span><span>Reminders</span></div></div>
    <div class="ilist-body">${inboxItems.map(protoRow).join('')}</div>
  </div>
  <article class="detail" data-detail="12"><div class="detail-in">
    ${alertHead()}
    <div data-when="rolling">${relBlock('rolling', '#/r/01JG8Q2M')}</div>
    <div data-when="paused">${relBlock('paused', '#/r/01JG8Q2M')}</div>
    ${numbersDl}
    <div class="phone-acts">${btn('Acknowledge')}${btn('Resolve')}${iconBtn('ellipsis', 'More', { v: 'secondary' })}</div>
  </div></article>
  ${inboxItems.filter((it) => it.n !== 12).map(stubDetail).join('')}
</section>`
const protoRelease = () => `<div class="p-region" data-phase="done">
  <div class="p-skel" aria-hidden="true">${releaseLoadingBody()}</div>
  <div class="p-content">
    <div data-when="rolling">${releaseBody({ story: 'rolling' })}</div>
    <div data-when="paused">${releaseBody({ story: 'paused', by: 'you' })}</div>
  </div>
</div>`
// A layer is a scrim with its own backdrop (so the sheet isn't faded with it) and a dialog or sheet. No stray focus rings.
const layer = (id, html) =>
  html.replace('<div class="scrim">', `<div class="scrim" data-layer="${id}"><div class="scrim-bg" aria-hidden="true"></div>`).replaceAll(' is-focus', '')
const pauseLayer = layer('d1', pauseDialog('d1-title')).replace(
  '<div class="dialog-foot',
  `<div class="crit-row p-fail" role="alert" hidden>${ic('triangle-alert', 16, 1.5)}<span>Couldn’t pause. The server answered with 503.</span></div>\n  <div class="dialog-foot`,
)
const unpauseLayer = layer('d2', unpauseDialog({ auto: false, labelledby: 'd2-title' })).replace(
  '<div class="dialog-foot',
  `<div class="crit-row p-fail" role="alert" hidden>${ic('triangle-alert', 16, 1.5)}<span>Couldn’t unpause. The server answered with 503.</span></div>\n  <div class="dialog-foot`,
)
const actionsLayer = layer('actions', actionsSheet('paused', true).replace('id="dlg-title"', 'id="a-title"').replace('aria-labelledby="dlg-title"', 'aria-labelledby="a-title"'))
const menuOf = (keys, label) =>
  `<div class="menu p-menu" role="menu" aria-label="${label}">${keys.map((k) => `<button type="button" class="menu-item" role="menuitem" data-act="${k}">${ic(ACT[k][0], 16, 1.5)}<span>${ACT[k][1]}</span></button>`).join('')}</div>`
const protoMenus = `
<template id="t-menu-desk-rolling">${menuOf(['raise', 'rollback', 'copy'], 'More actions')}</template>
<template id="t-menu-desk-paused">${menuOf(['rollback', 'copy'], 'More actions')}</template>
<template id="t-menu-phone-rolling">${menuOf(moreActions('rolling', true), 'More actions')}</template>
<template id="t-menu-phone-paused">${menuOf(moreActions('paused', true), 'More actions')}</template>`
const protoSkelBar = `<div class="actionbar p-bar-skel" aria-busy="true" aria-hidden="true" hidden><span class="skel" style="flex:1;height:48px;border-radius:6px"></span></div>`
const protoPage = () => {
  const bar = releaseBar('rolling', false, true).replace('<div class="actionbar"', '<div class="actionbar p-bar"')
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#f5f7fb">
<title>Inbox · Torq prototype</title>
<script>(function(){var t=new URLSearchParams(location.search).get('theme');if(t==='dark'){document.documentElement.setAttribute('data-theme','dark');var m=document.querySelector('meta[name=theme-color]');if(m)m.content='#0b1020'}})()</script>
<link rel="stylesheet" href="tokens.css">
<link rel="stylesheet" href="mockup.css">
<link rel="stylesheet" href="proto.css">
</head>
<body class="proto has-actionbar" data-route="S1" data-paused="false">
<a class="skip btn btn-primary" href="#main">Skip to content</a>
${symbols()}
${topbar('inbox', { project: 'my-app', trail: [{ label: 'ios/production', href: 'channel.html', mono: true }, { label: ID.new, href: '#/r/01JG8Q2M', mono: true }] })}
<div class="frame">
<main id="main" class="page">
<div class="p-view" data-view="inbox">${protoInbox()}</div>
<div class="p-view" data-view="release" hidden>${protoRelease()}</div>
</main>
</div>
${bar}
${protoSkelBar}
<div class="toasts" aria-label="Notifications"></div>
<div class="p-menu-root"></div>
<template id="t-d1">${pauseLayer}</template>
<template id="t-d2">${unpauseLayer}</template>
<template id="t-actions">${actionsLayer}</template>
${protoMenus}
<script src="proto.js"></script>
</body>
</html>
`
  // Every link to a static page is inert in the prototype; the live links are the `#/…` routes.
  return html.replace(/href="[a-z0-9-]+\.html(\?[^"]*)?"/g, 'href="#" data-inert')
}
out('prototype.html', protoPage())

/* ------------------------------------------------------------------ gallery */
const screens = [
  ['projects', 'Projects', 'Overview with an open alert and the checks banner'],
  ['project', 'Project', 'my-app: its three channels'],
  ['channel', 'Channel', 'ios/production: releases, binaries, adoption by release'],
  ['release', 'Release', '01JG8Q2M… with the alert strip, stats, charts with events, and the previous-release comparison'],
  ['release-event', 'Release, a day with events', 'The failure chart’s day tooltip lists that day’s events'],
  ['release-loading', 'Release, loading', 'A real page while loading: skeletons for values only'],
  ['release-offline', 'Release, offline', 'Offline banner; actions disabled'],
  ['release-stale', 'Release, failed refresh', 'Couldn’t refresh, with Retry in context'],
  ['raise', 'Raise rollout', 'Dialog at 50%; a sheet on a phone'],
  ['pause', 'Pause rollout', 'Alert dialog; a sheet on a phone'],
  ['unpause', 'Unpause rollout', 'Alert dialog with the open alert'],
  ['stop', 'Stop release', 'Danger dialog; on a phone, Cancel sits in the ActionBar’s box'],
  ['reenable', 'Re-enable release', 'Alert dialog'],
  ['rollback', 'Roll back', 'Three options, the newest release first; Store build selected, type to confirm'],
  ['release-actions', 'Release, Actions…', 'A phone’s ActionBar when no action is primary: the box holds Actions… (375 px only)'],
  ['release-actions-sheet', 'Actions… sheet', 'The allowed actions in table order; Cancel sits in the bar’s box (375 px only)'],
  ['inbox', 'Inbox', 'Split view; the phone alert screen'],
  ['inbox-loading', 'Inbox, loading', 'Five rows and an empty detail pane'],
  ['feedback', 'Feedback', 'Reports list and one report'],
  ['feedback-off', 'Feedback, off', 'Empty state when no project has it on'],
  ['erase', 'Erase install', 'Alert dialog over a report'],
  ['announcements', 'Announcements', 'Current announcements'],
  ['announcement-new', 'New announcement', 'The form with the SDK banner preview'],
  ['announcement-publish', 'Publish announcement', 'Alert dialog over the form'],
  ['announcement', 'Announcement', 'Read-only detail'],
  ['settings-projects', 'Settings, Projects', 'Projects and their channels'],
  ['settings-members', 'Settings, Members', 'Members and invites'],
  ['settings-notifications', 'Settings, Notifications', 'Where alerts go'],
  ['settings-checks', 'Settings, Checks', 'Thresholds and reminders'],
  ['settings-feedback', 'Settings, Feedback', 'Per-project feedback switches'],
  ['settings-passkeys', 'Settings, Passkeys', 'Your passkeys'],
  ['settings-passkeys-error', 'Settings, Passkeys, cancelled', 'The inline error when adding a passkey is cancelled'],
  ['settings-tokens', 'Settings, Tokens', 'Personal and service tokens'],
  ['settings-token-created', 'Token created', 'The one-time token dialog'],
  ['settings-audit', 'Settings, Audit', 'Everything that changed'],
  ['settings-deployment', 'Settings, Deployment', 'Versions and the last check run'],
  ['settings-403', 'Settings, no access', 'The 403 page'],
  ['account-menu', 'Account menu', 'Open from the top bar'],
  ['switcher', 'Project switcher', 'Open from the top bar'],
  ['shortcuts', 'Keyboard shortcuts', 'The overlay (desktop)'],
  ['phone-menu', 'Phone menu', 'The sheet behind the menu button (phone)'],
  ['claim', 'Claim', 'The first owner claims the deployment'],
  ['invite', 'Invite', 'Accept an invite'],
  ['invite-expired', 'Invite, expired', 'A dead link'],
  ['recover', 'Recover', 'Recovery with a passkey'],
  ['sign-in', 'Sign in', 'The quiet card'],
  ['empty-404', 'Empty channel', 'Empty state'],
  ['404', '404', 'Nothing at this address'],
  ['kit', 'Kit', 'Components and states'],
]
out(
  'index.html',
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#f5f7fb">
<title>Torq Console mockups</title>
<script>(function(){var t=new URLSearchParams(location.search).get('theme');if(t==='dark'){document.documentElement.setAttribute('data-theme','dark')}})()</script>
<link rel="stylesheet" href="tokens.css">
<link rel="stylesheet" href="mockup.css">
</head>
<body>
${symbols()}
<header class="topbar"><div class="topbar-in"><a class="mark-link" href="index.html" aria-label="Torq, mockups"><svg class="mark" viewBox="-2 11.5 241.6 64.4" aria-hidden="true"><use href="#logo"/></svg></a><span class="sep" aria-hidden="true"></span><span class="t-cell" style="font-weight:500">Console mockups</span></div></header>
<div class="frame"><main id="main" class="page">
<div class="ph"><div><h1 class="t-title">Torq Console mockups</h1><p class="sub">Static screens that follow docs/designs/dashboard.md, light and dark, at 1,280 px and 375 px.</p></div></div>
<section class="panel proto-live" id="prototype"><h2 class="t-section" style="margin:0 0 8px">Clickable prototype: the Pause path</h2>
<p class="t-secondary" style="margin:0 0 12px"><a href="prototype.html" style="font-weight:500">Open the prototype</a> · <a href="prototype.html?theme=dark" style="color:var(--tq-link)">dark</a> · <a href="prototype.html#/r/01JG8Q2M" style="color:var(--tq-link)">straight to the release</a>. It works at 1,280 px and 375 px. <code>node proto-check.mjs</code> walks it in WebKit.</p>
<div class="proto-cols">
<div><div class="kit-label" style="margin-bottom:4px">Live</div><ul class="proto-list">
<li>The inbox, alert #12, and the release (rolling, paused, and its skeleton) as hash routes</li>
<li>Pause rollout…, the sheet or dialog, Pausing…, the toast with Unpause…, and Unpause rollout…</li>
<li>The ActionBar at 375 px: the confirm lands on the bar’s box, then the button changes and ignores taps for 400 ms</li>
<li>The Actions… sheet and the <code>…</code> menus, which open and close</li>
<li>Drag to stay and drag to close on the sheet’s handle; Escape, the scrim and Cancel</li>
<li>Focus: into the dialog, trapped, back to the opener or to the page title</li>
<li>Tooltips on disabled buttons, <code>Alt+T</code> for the toast, the theme, and the back link</li>
</ul></div>
<div><div class="kit-label" style="margin-bottom:4px">Review switches (query parameters)</div><ul class="proto-list">
<li><code>latency=600</code>: ms before the “server” answers (default 500)</li>
<li><code>fail=pause</code>: the first Pause fails once, with a critical row and Try again</li>
<li><code>cold=1</code>: skip the cache, so the release page shows its skeletons</li>
<li><code>?theme=dark</code>: dark mode</li>
</ul>
<div class="kit-label" style="margin:12px 0 4px">Inert, keeping their look</div><ul class="proto-list">
<li>Raise, Stop, Roll back, Acknowledge, Resolve, Assign, Tag; the range toggle and the crosshair; the project switcher’s choices; sign-in; every other screen</li>
</ul></div>
</div></section>
<div class="section-gap"></div>
<section class="panel panel-clip"><table class="tbl" style="table-layout:auto">
<thead><tr><th>Screen</th><th>Shows</th><th style="width:96px">Light</th><th style="width:96px">Dark</th></tr></thead>
<tbody>${screens.map(([f, n, d]) => `<tr><td><a href="${f}.html" style="font-weight:500">${n}</a></td><td class="msg" style="white-space:normal">${d}</td><td><a href="${f}.html" style="color:var(--tq-link)">Light</a></td><td><a href="${f}.html?theme=dark" style="color:var(--tq-link)">Dark</a></td></tr>`).join('')}</tbody></table></section>
</main></div>
</body>
</html>
`,
)
writeFileSync(join(here, 'screens.json'), JSON.stringify(screens.map(([f]) => f)))
console.log('built', screens.length + 1, 'pages')
