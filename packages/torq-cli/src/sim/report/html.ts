// The report of a check as one HTML file that opens without a network (docs/designs/simulators.md, "Evidence"), and a
// sim host's report of a whole session, which looks the same (docs/designs/sim-host.md, "Evidence"). Colours,
// type and motion are the console's tokens (packages/torq-dashboard/src/styles/tokens.css). Everything from the app or the
// project passes through `escapeHtml`, and the page's own policy lets it load nothing and run only the script below.
import { createHash } from 'node:crypto'
import logoFile from '../../../../../assets/logo.svg' with { type: 'text' }
import type { EndedBy, Mark } from '../host/protocol'
import { HEADLINES, limitsOf, ranMore } from '../text'
import type { SimResult } from '../types'
import { clockTime, facts, shotsOf, shotTitle, type ReportInput, type SessionReportInput } from './data'

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => ESCAPES[char] as string)

/** Torq's logo, in the colour of the text. */
const LOGO = logoFile.replaceAll('#0b1020', 'currentColor')

const TONES: Record<string, 'good' | 'warn' | 'crit'> = {
  healthy: 'good',
  rolled_back: 'crit',
  refused: 'crit',
  broken_before_update: 'crit',
  needs_store_build: 'warn',
  inconclusive: 'warn',
}

const STYLE = `
:root{color-scheme:light;--bg:#f5f7fb;--card:#fbfcfe;--raised:#f2f5fa;--selected:#eef2fe;--track:#e3e8f1;--border:#dce2ec;--rule:#c5cddb;--fg:#0b1020;--muted:#5d6679;--primary:#1d5cff;--good:#0d6e33;--good-tint:#e1f1ea;--warn:#8a5200;--warn-tint:#faeed7;--crit:#b42318;--crit-tint:#f8e9eb;--sans:Inter,ui-sans-serif,system-ui,sans-serif;--mono:'IBM Plex Mono',ui-monospace,'SF Mono',Menlo,monospace;--serif:'Hedvig Letters Serif',Georgia,'Times New Roman',serif}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#0b1020;--card:#111829;--raised:#18213a;--selected:#18243e;--track:#222c46;--border:#1f2840;--rule:#2b3654;--fg:#eef2fa;--muted:#9aa3b8;--primary:#5b8cff;--good:#5fd08f;--good-tint:#12291f;--warn:#f0b64a;--warn-tint:#2a2212;--crit:#ff8a85;--crit-tint:#2c1720;}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:400 14px/20px var(--sans);letter-spacing:-.006em}
header{display:flex;align-items:center;justify-content:space-between;gap:16px;max-width:1120px;margin:0 auto;padding:20px 24px;color:var(--muted)}
header svg{height:20px;width:auto;color:var(--fg);display:block}
main{display:grid;grid-template-columns:minmax(0,320px) minmax(0,1fr);grid-template-areas:'screen top' 'screen rest';grid-template-rows:auto 1fr;column-gap:40px;max-width:1120px;margin:0 auto;padding:8px 24px 64px;align-items:start}
.screen{grid-area:screen;position:sticky;top:24px}.top{grid-area:top}.rest{grid-area:rest}
.screen video,.screen>img{display:block;width:100%;max-height:78vh;object-fit:contain;background:#0b1020;border:1px solid var(--rule);border-radius:14px}
.screen [hidden]{display:none}
.none{padding:48px 24px;border:1px solid var(--border);border-radius:14px;background:var(--card);color:var(--muted);text-align:center;text-wrap:balance}
h1{margin:0;font:400 28px/32px var(--serif);letter-spacing:-.02em;text-wrap:balance}
h2{margin:32px 0 8px;font-size:16px;line-height:24px;font-weight:600;letter-spacing:-.011em}
p{margin:8px 0 0;max-width:64ch;text-wrap:pretty}
.muted{color:var(--muted)}
.verdict{padding:20px 24px;border-radius:14px;background:var(--tint)}
.verdict h1{color:var(--tone)}
.good{--tone:var(--good);--tint:var(--good-tint)}
.warn{--tone:var(--warn);--tint:var(--warn-tint)}
.crit{--tone:var(--crit);--tint:var(--crit-tint)}
.plain{--tone:var(--fg);--tint:var(--card);border:1px solid var(--border)}
code,pre,.mono{font-family:var(--mono);font-size:12px;letter-spacing:-.01em}
ol,ul{list-style:none;margin:0;padding:0}
.step{display:grid;grid-template-columns:32px minmax(0,1fr);gap:12px;width:100%;padding:8px 12px;border:0;border-radius:8px;background:none;color:inherit;font:inherit;letter-spacing:inherit;text-align:left}
.step time{color:var(--muted);font-variant-numeric:tabular-nums}
ol{margin:0 -12px}
.tape .step{grid-template-columns:48px minmax(0,1fr)}
.tape .good span,.tape .crit span{color:var(--tone)}
.who{margin-right:8px;font-weight:600;color:var(--muted)}
.step small{display:block;font-size:12px;line-height:16px;color:var(--muted);overflow-wrap:anywhere}
button.step{cursor:pointer;transition:background-color .1s cubic-bezier(0,0,.58,1),transform .1s cubic-bezier(.22,1,.36,1)}
button.step:hover{background:var(--raised)}
button.step:active{transform:scale(.99);background:var(--track)}
button.step[aria-current]{background:var(--selected)}
:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
.extra{display:grid;grid-template-columns:56px minmax(0,1fr);gap:12px;padding:8px 0;border-bottom:1px solid var(--border)}
.extra:last-child{border-bottom:0}
.extra b{font-weight:500}.extra .good,.extra .crit{color:var(--tone)}
.shots{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:16px}
figure{margin:0}
figure button{display:block;width:100%;padding:0;border:1px solid var(--border);border-radius:10px;overflow:hidden;background:none;cursor:pointer;transition:border-color .1s cubic-bezier(0,0,.58,1),transform .1s cubic-bezier(.22,1,.36,1)}
figure button:hover{border-color:var(--primary)}
figure button:active{transform:scale(.97)}
figure img{display:block;width:100%;height:auto}
figcaption{margin-top:8px;font-size:12px;line-height:16px;font-weight:500}
dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 24px;margin:0}
dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
pre{margin:0;padding:16px;max-height:420px;overflow:auto;background:var(--card);border:1px solid var(--border);border-radius:10px;line-height:18px;tab-size:2}
summary{cursor:pointer;margin:32px 0 8px;font-size:16px;line-height:24px;font-weight:600;letter-spacing:-.011em}
@media (max-width:760px){main{grid-template-columns:minmax(0,1fr);grid-template-areas:'top' 'screen' 'rest';grid-template-rows:none}.screen{position:static;margin-top:24px}.screen video,.screen>img{max-height:70vh;width:auto;max-width:100%;margin:0 auto}}
@media (prefers-reduced-motion:reduce){*{transition:none!important}button:active{transform:none!important}}
@media print{.screen{position:static}pre{max-height:none}}
`

/** Where a screenshot is shown large. */
const STILL = '<img class="still" alt="" hidden>'

/** A step shows its moment in the video, the video marks the step it is in, and a screenshot opens in its place. */
const SCRIPT = `
const still=document.querySelector('.screen>img'),screen=document.querySelector('.screen');
const clips=[...document.querySelectorAll('video')],steps=[...document.querySelectorAll('button.step')];
const from=c=>Number(c.dataset.offset),at=s=>Number(s.dataset.at);
let shown=clips[0];
const show=c=>{still.hidden=true;if(c!==shown){shown.pause();shown.hidden=true}c.hidden=false;shown=c};
const mark=()=>{const now=from(shown)+shown.currentTime*1000+50;let last=null;for(const s of steps)if(at(s)<=now)last=s;for(const s of steps)s===last?s.setAttribute('aria-current','step'):s.removeAttribute('aria-current')};
for(const s of steps)s.addEventListener('click',()=>{const t=at(s);const c=clips.findLast(c=>from(c)<=t)||clips[0];show(c);c.currentTime=Math.max(0,(t-from(c))/1000);mark()});
for(const b of document.querySelectorAll('figure button'))b.addEventListener('click',()=>{const img=b.firstElementChild;still.src=img.src;still.alt=b.nextElementSibling.textContent;still.hidden=false;if(shown){shown.pause();shown.hidden=true}for(const s of steps)s.removeAttribute('aria-current');if(innerWidth<=760)screen.scrollIntoView({block:'center'})});
clips.forEach((c,i)=>{c.addEventListener('timeupdate',mark);c.addEventListener('ended',()=>{const next=clips[i+1];if(next){show(next);next.currentTime=0;next.play()}})});
`

const hash = (text: string): string => `'sha256-${createHash('sha256').update(text).digest('base64')}'`

const POLICY = [
  "default-src 'none'",
  "img-src 'self' data:",
  "media-src 'self' data:",
  `style-src ${hash(STYLE)}`,
  `script-src ${hash(SCRIPT)}`,
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

/** Gives the address of a file of the evidence as it stands in the page, escaped. */
type Address = (file: string) => string

const addressOf =
  (source: (file: string) => string): Address =>
  (file) =>
    escapeHtml(source(file))

/** The videos, or the last screenshot when there is none. */
function screenOf(videos: ReportInput['videos'], shots: string[], src: Address, none: string): string {
  const last = shots.at(-1)
  if (videos.length > 0) {
    // A closed video is a black box. The last screenshot shows how it ended.
    const poster = last === undefined ? '' : ` poster="${src(last)}"`
    const clips = videos.map(
      ({ name, offsetMs }, index) =>
        `<video controls muted playsinline preload="metadata" data-offset="${Math.round(offsetMs)}" src="${src(name)}"${index === 0 ? poster : ' hidden'}></video>`,
    )
    return clips.join('') + STILL
  }
  return last === undefined
    ? `<div class="none">${none}</div>`
    : `<img src="${src(last)}" alt="${escapeHtml(shotTitle(last))}">`
}

/** A line of the timeline. With a video it is a button that shows its moment. `inner` is escaped already. */
function line(at: number, inner: string, video: boolean, tone = ''): string {
  const text = `<time>${clockTime(at)}</time><span>${inner}</span>`
  return video
    ? `<li><button type="button" class="step${tone}" data-at="${Math.round(at)}">${text}</button></li>`
    : `<li class="step${tone}">${text}</li>`
}

const section = (heading: string, body: string): string => (body === '' ? '' : `<h2>${heading}</h2>${body}`)

function checksSection(result: SimResult): string {
  const checks = [
    ...result.extras.map(({ name, passed, detail }) => ({ name, passed, detail })),
    ...(result.then === null
      ? []
      : [
          {
            name: result.then.command,
            passed: result.then.exitCode === 0,
            detail: result.then.exitCode === 0 ? null : `exit code ${result.then.exitCode}`,
          },
        ]),
  ]
  const rows = checks.map(
    ({ name, passed, detail }) =>
      `<li class="extra"><b class="${passed ? 'good' : 'crit'}">${passed ? 'Passed' : 'Failed'}</b><span>${escapeHtml(name)}${detail === null ? '' : `<small class="muted"> ${escapeHtml(detail)}</small>`}</span></li>`,
  )
  return section('Extra checks', rows.length === 0 ? '' : `<ul>${rows.join('')}</ul>`)
}

const crashSection = (crash: string | null): string =>
  section('Crash', crash === null ? '' : `<pre>${escapeHtml(crash)}</pre>`)

function shotsSection(shots: string[], src: Address): string {
  const figures = shots.map(
    (file) =>
      `<figure><button type="button" aria-label="Show ${escapeHtml(shotTitle(file))}"><img src="${src(file)}" alt=""></button><figcaption>${escapeHtml(shotTitle(file))}</figcaption></figure>`,
  )
  return section('Screenshots', figures.length === 0 ? '' : `<div class="shots">${figures.join('')}</div>`)
}

const detailsSection = (rows: [string, string][]): string =>
  section(
    'Details',
    `<dl>${rows.map(([name, value]) => `<dt>${name}</dt><dd>${escapeHtml(value)}</dd>`).join('')}</dl>`,
  )

const logSection = (log: string[]): string =>
  log.length === 0 ? '' : `<details><summary>App log</summary><pre>${escapeHtml(log.join('\n'))}</pre></details>`

/** The verdict of a check's result, and what it does not cover. */
function verdict(result: SimResult): string {
  const limits = limitsOf(result)
  const attempts =
    result.attempts.length < 2
      ? ''
      : `<p>It ${ranMore(result.attempts.length)}: ${result.attempts
          .map((attempt) => escapeHtml([HEADLINES[attempt.result], attempt.reason].filter(Boolean).join(', ')))
          .join('; then ')}.</p>`
  return `<div class="verdict ${TONES[result.result] as string}"><h1>${escapeHtml(HEADLINES[result.result])}</h1><p>${escapeHtml(result.explanation)}</p>${attempts}</div>
${limits === null ? '' : `<p class="muted">${escapeHtml(limits)}</p>`}`
}

interface Page {
  title: string
  appId: string
  screen: string
  top: string
  rest: string[]
}

function pageOf({ title, appId, screen, top, rest }: Page): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${POLICY}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<header>${LOGO}<span>${escapeHtml(appId)}</span></header>
<main>
<div class="screen">${screen}</div>
<div class="top">
${top}
</div>
<div class="rest">
${rest.join('\n')}
</div>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`
}

/** `source` gives the address of a file of the evidence: a `data:` one, or its name when it is too large to hold. */
export function reportHtml(input: ReportInput, source: (file: string) => string): string {
  const { result, videos, crash, log } = input
  const shots = shotsOf(result)
  const src = addressOf(source)
  const steps = result.steps.map(({ at, what, detail }) =>
    line(at, `${escapeHtml(what)}${detail === null ? '' : `<small>${escapeHtml(detail)}</small>`}`, videos.length > 0),
  )
  return pageOf({
    title: `${HEADLINES[result.result]}: ${result.appId} ${result.build.versionName}`,
    appId: result.appId,
    screen: screenOf(videos, shots, src, 'No sim was started for this check.'),
    top: verdict(result),
    rest: [
      section('Timeline', steps.length === 0 ? '' : `<ol>${steps.join('')}</ol>`),
      checksSection(result),
      crashSection(crash),
      shotsSection(shots, src),
      detailsSection(facts(result)),
      logSection(log),
    ],
  })
}

const ENDINGS: Record<EndedBy, string> = {
  finished: 'The check finished',
  stopped: 'Stopped',
  idle: 'Ended because nobody used it',
  too_long: 'Ended at its limit',
  revoked: 'Ended because its token was revoked',
  failed: 'Failed',
  replaced: 'Ended to make room for a newer session',
  not_started: 'The sim did not start',
  slot_died: 'The sim stopped answering',
  gate_restarted: 'Ended because the host restarted',
}

/** Who did what a mark says. The other kinds are nobody's. */
const WHO: Partial<Record<Mark['kind'], string>> = { agent: 'Agent', person: 'Person' }
const MARK_TONES = { good: ' good', bad: ' crit' }

/** The same page for a whole session of a sim host. `shots` are the check's, as `shots/<name>.png`. */
export function sessionReportHtml(
  input: SessionReportInput,
  shots: string[],
  source: (file: string) => string,
): string {
  const { session, marks, crash, log } = input
  // On the clock of the marks. A check's own offsets count from the check.
  const videos = input.videos
    .map(({ name, startedAt, seconds }) => ({ name, offsetMs: startedAt - Date.parse(session.createdAt), seconds }))
    .sort((a, b) => a.offsetMs - b.offsetMs)
  const { result, app } = session
  const src = addressOf(source)
  const failure = session.endedBy === 'failed' ? session.message : null
  const headline =
    result !== null ? HEADLINES[result.result] : failure === null ? 'No check in this session' : 'The session failed'
  const top =
    result !== null
      ? verdict(result)
      : `<div class="verdict ${failure === null ? 'plain' : 'crit'}"><h1>${headline}</h1>${failure === null ? '' : `<p>${escapeHtml(failure)}</p>`}</div>`
  const at = session.endedAt === null ? '' : `, ${session.endedAt.slice(0, 16).replace('T', ' ')} UTC`
  const ended = `${session.endedBy === null ? 'Ended' : ENDINGS[session.endedBy]}${at}`
  const tape = marks.map(({ at, kind, text, tone }) => {
    const who = WHO[kind]
    const inner = `${who === undefined ? '' : `<b class="who">${who}</b>`}${escapeHtml(text)}`
    return line(at, inner, videos.length > 0, tone === null ? '' : MARK_TONES[tone])
  })
  const update = session.update?.commit
  const rows: [string, string][] = [
    ['Session', `${session.host}/${session.id}`],
    ['Started by', session.startedBy],
    // A check's facts name the build and the update already.
    ...(result === null
      ? ([
          ['App', `${app.name} ${app.versionName}, ${app.framework}`],
          ...(update === undefined || update === null ? [] : [['Update', update.slice(0, 12)]]),
          ...(session.android === null ? [] : [['Ran on', `Android ${session.android}`]]),
        ] as [string, string][])
      : facts(result)),
  ]
  return pageOf({
    title: `${headline}: ${app.applicationId} ${app.versionName}`,
    appId: app.applicationId,
    screen: screenOf(videos, shots, src, 'No video of this session.'),
    top: `${top}\n<p class="muted">${escapeHtml(ended)}</p>`,
    rest: [
      section('Timeline', tape.length === 0 ? '' : `<ol class="tape">${tape.join('')}</ol>`),
      result === null ? '' : checksSection(result),
      crashSection(crash),
      shotsSection(shots, src),
      detailsSection(rows),
      logSection(log),
    ],
  })
}
