// The report of a check as one HTML file that opens without a network (docs/designs/simulators.md, "Evidence"). Colours,
// type and motion are the console's tokens (packages/torq-dashboard/src/styles/tokens.css). Everything from the app or the
// project passes through `escapeHtml`, and the page's own policy lets it load nothing and run only the script below.
import { createHash } from 'node:crypto'
import logoFile from '../../../../../assets/logo.svg' with { type: 'text' }
import { HEADLINES, limitsOf, ranMore } from '../text'
import { clockTime, facts, shotsOf, shotTitle, type ReportInput } from './data'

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
code,pre,.mono{font-family:var(--mono);font-size:12px;letter-spacing:-.01em}
ol,ul{list-style:none;margin:0;padding:0}
.step{display:grid;grid-template-columns:32px minmax(0,1fr);gap:12px;width:100%;padding:8px 12px;border:0;border-radius:8px;background:none;color:inherit;font:inherit;letter-spacing:inherit;text-align:left}
.step time{color:var(--muted);font-variant-numeric:tabular-nums}
ol{margin:0 -12px}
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

/** `source` gives the address of a file of the evidence: a `data:` one, or its name when it is too large to hold. */
export function reportHtml(input: ReportInput, source: (file: string) => string): string {
  const limits = limitsOf(input.result)
  const { result, videos, crash, log } = input
  const shots = shotsOf(result)
  const tone = TONES[result.result] as string
  const title = `${HEADLINES[result.result]}: ${result.appId} ${result.build.versionName}`
  const src = (file: string): string => escapeHtml(source(file))

  // A closed video is a black box. The last screenshot shows how it ended.
  const poster = shots.length === 0 ? '' : ` poster="${src(shots.at(-1) as string)}"`
  const screen =
    videos.length > 0
      ? videos
          .map(
            ({ name, offsetMs }, index) =>
              `<video controls muted playsinline preload="metadata" data-offset="${Math.round(offsetMs)}" src="${src(name)}"${index === 0 ? poster : ' hidden'}></video>`,
          )
          .join('') + STILL
      : shots.length > 0
        ? `<img src="${src(shots.at(-1) as string)}" alt="${escapeHtml(shotTitle(shots.at(-1) as string))}">`
        : '<div class="none">No sim was started for this check.</div>'

  const step = ({ at, what, detail }: (typeof result.steps)[number]): string => {
    const text = `<time>${clockTime(at)}</time><span>${escapeHtml(what)}${detail === null ? '' : `<small>${escapeHtml(detail)}</small>`}</span>`
    return videos.length > 0
      ? `<li><button type="button" class="step" data-at="${Math.round(at)}">${text}</button></li>`
      : `<li class="step">${text}</li>`
  }
  const section = (heading: string, body: string): string => (body === '' ? '' : `<h2>${heading}</h2>${body}`)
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
  const attempts =
    result.attempts.length < 2
      ? ''
      : `<p>It ${ranMore(result.attempts.length)}: ${result.attempts
          .map((attempt) => escapeHtml([HEADLINES[attempt.result], attempt.reason].filter(Boolean).join(', ')))
          .join('; then ')}.</p>`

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
<header>${LOGO}<span>${escapeHtml(result.appId)}</span></header>
<main>
<div class="screen">${screen}</div>
<div class="top">
<div class="verdict ${tone}"><h1>${escapeHtml(HEADLINES[result.result])}</h1><p>${escapeHtml(result.explanation)}</p>${attempts}</div>
${limits === null ? '' : `<p class="muted">${escapeHtml(limits)}</p>`}
</div>
<div class="rest">
${section('Timeline', result.steps.length === 0 ? '' : `<ol>${result.steps.map(step).join('')}</ol>`)}
${section(
  'Extra checks',
  checks.length === 0
    ? ''
    : `<ul>${checks
        .map(
          ({ name, passed, detail }) =>
            `<li class="extra"><b class="${passed ? 'good' : 'crit'}">${passed ? 'Passed' : 'Failed'}</b><span>${escapeHtml(name)}${detail === null ? '' : `<small class="muted"> ${escapeHtml(detail)}</small>`}</span></li>`,
        )
        .join('')}</ul>`,
)}
${section('Crash', crash === null ? '' : `<pre>${escapeHtml(crash)}</pre>`)}
${section(
  'Screenshots',
  shots.length === 0
    ? ''
    : `<div class="shots">${shots
        .map(
          (file) =>
            `<figure><button type="button" aria-label="Show ${escapeHtml(shotTitle(file))}"><img src="${src(file)}" alt=""></button><figcaption>${escapeHtml(shotTitle(file))}</figcaption></figure>`,
        )
        .join('')}</div>`,
)}
${section(
  'Details',
  `<dl>${facts(result)
    .map(([name, value]) => `<dt>${name}</dt><dd>${escapeHtml(value)}</dd>`)
    .join('')}</dl>`,
)}
${log.length === 0 ? '' : `<details><summary>App log</summary><pre>${escapeHtml(log.join('\n'))}</pre></details>`}
</div>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`
}
