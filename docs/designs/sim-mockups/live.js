// Draws one state of the live page: live.html?state=<name>&theme=dark. What it shows is made up; the words are the ones to ship.
const icon = (name) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`

// ---- The app on the sim ----
const wave = (seed, width, height, base, swing) => {
  let path = `M0 ${height}`
  for (let x = 0; x <= width; x += 6)
    path += ` L${x} ${(base + Math.sin(x / 34 + seed) * swing + Math.sin(x / 90 + seed * 2) * swing * 0.4).toFixed(1)}`
  return `${path} L${width} ${(base + Math.sin(width / 34 + seed) * swing + Math.sin(width / 90 + seed * 2) * swing * 0.4).toFixed(1)} L${width} ${height} Z`
}
const bar = '<div class="bar"><span>16:08</span><span>▲ 86%</span></div>'
const sea = (seed) =>
  `<svg class="sea" viewBox="0 0 360 250"><path d="${wave(seed, 360, 250, 90, 34)}" fill="#8fc1b5"/><path d="${wave(seed + 1.4, 360, 250, 132, 26)}" fill="#3f8a80"/><path d="${wave(seed + 2.6, 360, 250, 178, 20)}" fill="#14514b"/><circle cx="246" cy="${(90 + Math.sin(246 / 34 + seed) * 34 + Math.sin(246 / 90 + seed * 2) * 13.6).toFixed(1)}" r="8" fill="#ff6b4a" stroke="#f4ecdf" stroke-width="3"/></svg>`
const APPS = {
  home: (seed = 0.4) =>
    `${bar}<h3>Porthleven</h3><h4>High tide at 16:42, 4.8 m</h4>${sea(seed)}<div class="tide"><span>16:42</span><em>High</em><span>4.8 m</span></div><div class="tide"><span>22:55</span><em>Low</em><span>1.1 m</span></div><div class="tide"><span>05:08</span><em>High</em><span>4.6 m</span></div><div class="go">See the week</div>`,
  week: () =>
    `${bar}<h3>This week</h3><h4>Porthleven</h4><div class="week">${['Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'Mon'].map((day, i) => `<div>${day}<svg viewBox="0 0 220 48" preserveAspectRatio="none"><path d="${wave(i * 0.7, 220, 48, 26, 5 + i * 1.3)}" fill="${i === 3 ? '#ff6b4a' : '#3f8a80'}"/></svg><em>${(4.8 - i * 0.13).toFixed(1)} m</em></div>`).join('')}</div>`,
  spots: () =>
    `${bar}<h3>Spots</h3><h4>Nearest first</h4><div style="height:14px"></div>${['Porthleven', 'Mullion Cove', 'Sennen', 'St Ives', 'Newquay', 'Padstow', 'Bude'].map((name, i) => `<div class="tide"><span>${name}</span><em>${[0.4, 7, 19, 24, 38, 52, 81][i]} km</em></div>`).join('')}`,
  blank: () => '',
}
const app = (name, seed, scale) =>
  `<div class="app ${name}"${scale ? ` style="transform:scale(${scale})"` : ''}>${APPS[name](seed)}</div>`

// ---- States ----
const HEALTHY = {
  tone: 'good',
  icon: 'circle-check',
  title: 'Healthy',
  text: 'The update ran on this build and passed its health window.',
}
const BACK = {
  tone: 'crit',
  icon: 'triangle-alert',
  title: 'Rolled back',
  text: 'The update threw an error, and Torq went back to the code before it.',
}
const FACTS = [
  ['Running', '<span class="mono">01KD3VQ8</span>'],
  ['Commit', '<span class="mono">4e1c9f2</span> Week view'],
  ['Build', 'React Native 0.89, Android 15'],
  ['Healthy', '<span class="num">6.9 s after opening</span>'],
  ['Check', '<span class="num">took 52 s</span>'],
]
const LOG = [
  ['0:31', 'Torq: running 01KD3VQ8'],
  ['0:32', 'tides: loaded 14 entries for porthleven'],
  ['0:38', 'Torq: 01KD3VQ8 is healthy'],
  ['0:57', 'nav: Home → Spots'],
  ['1:09', 'nav: Spots → Home'],
  ['1:31', 'nav: Home → Week'],
  ['1:32', 'tides: loaded 7 days for porthleven'],
  ['1:58', 'Warning: slow frame, 41 ms in WeekRow'],
  ['2:06', 'nav: Week → Home'],
]
const STEPS = [
  [6, 'Installed'],
  [21, 'Update downloaded'],
  [38, 'Healthy', 'good'],
]
const TAPS = [55, 66, 72, 89, 101, 118, 131]
const watchers =
  '<span class="watchers wide-only"><span class="faces" aria-hidden="true"><span>AK</span><span>JR</span></span><span class="small dim">2 people watching</span></span>'
const agentKeys = `<button class="b primary" data-go="you">${icon('hand')}Take over</button><button class="b icon wide-only" aria-label="Save a screenshot" title="Save a screenshot">${icon('camera')}</button>`
const youKeys = `<button class="b primary" data-go="agent">${icon('undo-2')}Hand back</button><button class="b icon wide-only" aria-label="Save a screenshot" title="Save a screenshot">${icon('camera')}</button>`
const seg = (label, all, on) =>
  `<div class="line"><span>${label}</span><span class="seg" role="group" aria-label="${label}">${all.map((name) => `<button aria-pressed="${name === on}">${name}</button>`).join('')}</span></div>`
const controls = `<div class="keys"><div class="line"><span>Buttons</span><span class="row"><button class="b icon" aria-label="Back" title="Back">${icon('arrow-left')}</button><button class="b icon" aria-label="Home" title="Home">${icon('house')}</button><button class="b icon" aria-label="Rotate" title="Rotate">${icon('rotate-cw')}</button></span></div>${seg('Colours', ['Light', 'Dark'], 'Light')}${seg('Text', ['Default', 'Large', 'Largest'], 'Default')}${seg('Network', ['Normal', 'Slow', 'Offline'], 'Normal')}</div>`

const STATES = {
  agent: {
    title: 'The agent is driving',
    now: ['agent', 'press "See the week"'],
    buttons: agentKeys,
    screen: 'home',
    touch: [50, 74],
    result: HEALTHY,
    facts: FACTS,
    log: LOG,
    steps: STEPS,
    window: [31, 36],
    taps: TAPS,
    who: [
      ['lock', 38],
      ['agent', 96],
    ],
    length: 134,
  },
  you: {
    title: 'You are driving',
    say: 'The agent waits until you hand back. Closing this page hands back too.',
    buttons: youKeys,
    more: controls,
    mine: true,
    screen: 'week',
    touch: [38, 47, '#0b1020'],
    result: HEALTHY,
    facts: FACTS,
    log: [...LOG, ['2:15', 'nav: Home → Week']],
    steps: [...STEPS, [132, 'You took over', '', true]],
    window: [31, 36],
    taps: TAPS,
    mineTaps: [137, 145],
    who: [
      ['lock', 38],
      ['agent', 94],
      ['you', 18],
    ],
    length: 150,
  },
  checking: {
    title: 'Checking the update',
    say: 'Nobody can touch the sim until the update has a result.',
    buttons: `<button class="b" disabled>${icon('lock')}Take over</button>`,
    screen: 'home',
    locked: true,
    result: {
      title: 'No result yet',
      text: 'Torq opened the app on the update 3 seconds ago. An update that throws or dies in its first 5 seconds is rolled back.',
    },
    facts: FACTS.slice(0, 3),
    log: LOG.slice(0, 2),
    steps: STEPS.slice(0, 2),
    window: [31, 34],
    taps: [],
    who: [['lock', 34]],
    length: 34,
    wide: 134,
  },
  watching: {
    title: 'The agent is driving',
    say: 'You have a link to watch. It works until this session ends.',
    now: ['agent', 'scroll down'],
    buttons: '',
    screen: 'week',
    result: HEALTHY,
    facts: FACTS,
    log: null,
    steps: STEPS,
    window: [31, 36],
    taps: TAPS,
    who: [
      ['lock', 38],
      ['agent', 96],
    ],
    length: 134,
    watcher: true,
  },
  back: {
    title: 'The agent is driving',
    now: ['agent', 'snapshot -i'],
    say: 'The app is back on the code it came with.',
    buttons: agentKeys,
    screen: 'home',
    result: BACK,
    facts: [
      ['Running', 'The code in the build'],
      ['Failed', '<span class="mono">01KD3VQ8</span>'],
      ['Commit', '<span class="mono">4e1c9f2</span> Week view'],
      ['Build', 'React Native 0.89, Android 15'],
      ['Check', '<span class="num">took 58 s</span>'],
    ],
    log: [
      ['0:31', 'Torq: running 01KD3VQ8'],
      ['0:32', "TypeError: undefined is not an object (evaluating 'tide.days.length')", 1],
      ['0:32', 'at WeekRow (src/week/row.tsx:41)', 1],
      ['0:33', 'Torq: 01KD3VQ8 failed, back to the code in the build'],
      ['0:35', 'tides: loaded 14 entries for porthleven'],
    ],
    steps: [
      [6, 'Installed'],
      [21, 'Update downloaded'],
      [44, 'Rolled back', 'crit'],
    ],
    window: [31, 32.6],
    taps: [62, 74],
    who: [
      ['lock', 44],
      ['agent', 40],
    ],
    length: 84,
    wide: 134,
  },
  lost: {
    title: 'Connection lost',
    say: 'Trying again. The session goes on, and the recording misses nothing.',
    buttons: `<button class="b">Try now</button>`,
    screen: 'home',
    off: ['Last picture, 9 seconds ago', ''],
    result: HEALTHY,
    facts: FACTS,
    log: LOG,
    steps: STEPS,
    window: [31, 36],
    taps: TAPS,
    who: [
      ['lock', 38],
      ['agent', 96],
    ],
    length: 134,
  },
  starting: {
    title: 'The sim is starting',
    say: 'Android takes about half a minute. The check begins by itself.',
    now: ['', '<span class="num">12 s</span>'],
    buttons: '',
    screen: 'blank',
    off: ['Starting Android', ''],
    result: { title: 'No result yet', text: 'The update is signed and waiting on this host.' },
    facts: FACTS.slice(1, 3),
    log: [],
    steps: [],
    taps: [],
    who: [],
    length: 0,
    wide: 134,
  },
  waiting: {
    alone: true,
    strip: ['blank', 'blank', 'blank'],
    title: 'Every sim is in use',
    text: 'This check is next. The oldest session ends by 16:40 at the latest.',
    action: '<button class="b">Stop waiting</button>',
  },
  ended: {
    alone: true,
    strip: ['home', 'spots', 'week'],
    title: 'This session has ended',
    text: 'It ran for 14 minutes, and the update was healthy. The report is kept until 29 December.',
    action: `<button class="b primary">${icon('play')}Open the report</button>`,
  },
  'link-ended': {
    alone: true,
    strip: ['blank', 'blank', 'blank'],
    title: 'This link has ended',
    text: 'Links work until the session ends. Ask the person who sent it for the report.',
    action: '',
  },
}

// ---- Drawing ----
const tape = (state) => {
  const all = state.wide ?? state.length
  const at = (seconds) => `${((seconds / all) * 100).toFixed(2)}%`
  const shown = (seconds) =>
    seconds < 9
      ? 'blank'
      : seconds < 56
        ? 'home'
        : seconds < 68
          ? 'spots'
          : seconds < 90
            ? 'home'
            : seconds < 128
              ? 'week'
              : state.mine && seconds > 136
                ? 'week'
                : 'home'
  // Each picture is about 28 px wide, and as wide as its share of the time.
  const phone = matchMedia('(max-width: 860px)').matches
  const count = Math.floor((phone ? 1000 : Math.max(400, innerWidth - 240)) / 28.5)
  const frames = Array.from({ length: count }, (_, i) => {
    const seconds = ((i + 0.5) / count) * all
    if (seconds > state.length) return '<div class="f none"></div>'
    return `<div class="f">${shown(seconds) === 'blank' ? '' : app(shown(seconds), 0.4 + i * 0.05)}</div>`
  }).join('')
  const marks = state.steps
    .map(
      ([seconds, text, tone = '', left]) =>
        `<div class="mark-on ${tone} ${left ? 'left' : ''}" style="left:${at(seconds)}"><button>${text}</button></div>`,
    )
    .join('')
  const taps = [...(state.taps ?? []).map((s) => [s, '']), ...(state.mineTaps ?? []).map((s) => [s, 'you'])]
    .map(
      ([s, who]) =>
        `<button class="tapmark ${who}" style="left:${at(s)}" aria-label="${who ? 'You tapped' : 'The agent tapped'} at ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}"></button>`,
    )
    .join('')
  const window = state.window
    ? `<div class="window" style="left:${at(state.window[0])};width:${at(state.window[1] - state.window[0])}" title="5-second health window"></div>`
    : ''
  const who = state.who.map(([name, seconds]) => `<span class="${name}" style="width:${at(seconds)}"></span>`).join('')
  const time = `${Math.floor(state.length / 60)}:${String(state.length % 60).padStart(2, '0')}`
  return `<section class="tape" aria-label="Recording"><div class="rec">${state.length ? '<b><i></i>Recording</b>' : '<b class="dim">No video yet</b>'}<span class="small dim num">${state.length ? time : ''}</span></div><div class="reel"><div class="film"><div class="frames">${frames}</div><div class="who">${who}</div>${window}${marks}${taps}${state.length ? `<div class="head" style="left:${at(state.length)};right:auto"></div>` : ''}</div></div><div class="live"><b>${state.off ? '' : state.length ? 'Live' : ''}</b><span class="small dim num">${state.length && !state.off ? 'ends by 18:02' : ''}</span></div></section>`
}
const facts = (state) =>
  `<aside class="facts" aria-label="Update">${state.more ? `<div class="phone-only">${state.more}</div>` : ''}<div class="result"><h2 class="${state.result.tone ?? ''}">${state.result.icon ? icon(state.result.icon) : ''}${state.result.title}</h2><p>${state.result.text}</p></div><dl>${state.facts.map(([name, value]) => `<dt>${name}</dt><dd>${value}</dd>`).join('')}</dl>${state.log === null ? '' : `<div class="log"><div class="top"><b>Log</b><button class="find" aria-label="Find in the log">${icon('search')}Find</button></div><div class="lines">${state.log.map(([time, text, bad]) => `<div${bad ? ' class="bad"' : ''}><span>${time}</span>${text}</div>`).join('') || '<p class="small dim">The app’s own lines appear here.</p>'}</div></div>`}${state.watcher ? '' : `<div class="row phone-only"><button class="b">${icon('share-2')}Share a link</button><button class="b icon" aria-label="Save a screenshot">${icon('camera')}</button><button class="b">${icon('square')}Stop</button></div>`}</aside>`

function render(name) {
  const state = STATES[name]
  const right = state.watcher
    ? watchers
    : `${watchers}<button class="b wide-only">${icon('share-2')}Share a link to watch</button><button class="b ghost wide-only">${icon('square')}Stop the sim</button>`
  const header = `<header>${LOGO}<div class="where"><strong>Tidewater</strong><span class="dim small wide-only">sim-1 on vps</span></div><div class="right">${state.alone ? '' : `${right}<button class="b phone-only ${state.result.tone ?? ''}" data-sheet>${state.result.tone ? icon(state.result.icon) : ''}${state.result.tone ? state.result.title : 'Update'}</button>`}</div></header>`
  const page = document.getElementById('page')
  if (state.alone) {
    page.innerHTML = `${header}<div class="alone"><div class="strip" aria-hidden="true">${state.strip.map((one) => `<div class="f${one === 'blank' ? ' blank' : ''}">${one === 'blank' ? '' : app(one, 0.4)}</div>`).join('')}</div><h1>${state.title}</h1><p>${state.text}</p><div style="margin-top:10px">${state.action}</div></div>`
    return
  }
  const touch = state.touch
    ? `<div class="touch" style="left:${state.touch[0]}%;top:${state.touch[1]}%;--tap:${state.touch[2] ?? '#1d5cff'}"></div>`
    : ''
  const now = state.now
    ? `<div class="now">${state.now[0] ? `<i class="dot ${state.now[0]}"></i>` : ''}<span class="mono">${state.now[1]}</span></div>`
    : ''
  page.innerHTML = `${header}<main><section class="driver"><div aria-live="polite"><h1>${state.title}</h1>${state.say ? `<p class="say">${state.say}</p>` : ''}${now}</div>${state.buttons ? `<div class="row">${state.buttons}</div>` : ''}${state.more ?? ''}</section><div class="stage ${state.mine ? 'mine' : ''}"><div class="screen ${state.off ? 'off' : ''}" role="img" aria-label="The app on the sim">${app(state.screen, 0.4)}</div>${state.off ? `<div class="lockline">${icon(state.screen === 'blank' ? 'play' : 'wifi-off')}${state.off[0]}</div>` : ''}${touch}${state.locked ? `<div class="lockline">${icon('lock')}Locked during the check</div>` : ''}</div>${facts(state)}</main>${tape(state)}<div class="scrim"></div>`
  const reel = page.querySelector('.reel')
  // The strip starts at the present, which on a phone is a scroll away from its beginning.
  reel.scrollLeft = (page.querySelector('.head')?.offsetLeft ?? 0) - reel.clientWidth + 20
  const stage = page.querySelector('.screen')
  const fit = () => (stage.querySelector('.app').style.transform = `scale(${stage.clientWidth / 360})`)
  fit()
  addEventListener('resize', fit)
  for (const one of page.querySelectorAll('[data-go]')) one.onclick = () => render(one.dataset.go)
  for (const one of page.querySelectorAll('[data-sheet]')) one.onclick = () => page.classList.add('sheet')
  page.querySelector('.scrim').onclick = () => page.classList.remove('sheet')
  for (const one of page.querySelectorAll('.seg button'))
    one.onclick = () =>
      [...one.parentNode.children].forEach((other) => other.setAttribute('aria-pressed', other === one))
  if (new URLSearchParams(location.search).get('sheet')) page.classList.add('sheet')
}
addEventListener(
  'keydown',
  (event) => event.key === 'Escape' && document.getElementById('page').classList.remove('sheet'),
)
render(query.get('state') in STATES ? query.get('state') : 'agent')
