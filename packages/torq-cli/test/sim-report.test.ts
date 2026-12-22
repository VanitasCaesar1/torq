import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clockTime, type ReportInput } from '../src/sim/report/data'
import { reportHtml } from '../src/sim/report/html'
import { reportMarkdown } from '../src/sim/report/markdown'
import { writeReports } from '../src/sim/report/write'
import type { SimResult } from '../src/sim/types'

const EVIL =
  '</pre><script>alert(1)</script><img src=https://evil.example/x onerror=alert(2)>" \' & | `````` [x](http://y) @owner'

function result(more: Partial<SimResult> = {}): SimResult {
  return {
    v: 1,
    id: '20261222-043801-9f2c',
    appId: 'com.example.app',
    result: 'rolled_back',
    exitCode: 2,
    reason: 'not_marked',
    explanation: 'The app died or hung while the update ran, and Torq went back to the code before it.',
    nativeCode: 'unknown',
    attempts: [{ result: 'rolled_back', reason: 'not_marked' }],
    update: {
      commit: 'a'.repeat(40),
      dirty: false,
      codeSha256: 'b'.repeat(64),
      assetsSha256: null,
      frameworkId: 'rn-1',
    },
    build: {
      commit: null,
      codeSha256: 'c'.repeat(64),
      frameworkId: 'rn-1',
      abi: 'x86_64',
      apkSha256: 'd'.repeat(64),
      versionName: '1.4.0',
      versionCode: 212,
    },
    sim: { kind: 'emulator', api: 35, abi: 'x86_64', image: null, emulator: null },
    timings: { bootMs: null, firstContactMs: 1200, downloadMs: null, healthyMs: null },
    steps: [
      { at: 0, what: 'Installed the sim build', detail: null },
      { at: 65_400, what: 'The app closed by itself', detail: "Android's reason: LOW_MEMORY" },
    ],
    extras: [],
    then: null,
    files: ['shots/baseline.png'],
    session: null,
    startedAt: '2026-12-22T04:38:01.000Z',
    finishedAt: '2026-12-22T04:39:01.000Z',
    ...more,
  }
}
const input = (more: Partial<ReportInput> = {}): ReportInput => ({
  result: result(),
  videos: [{ name: 'video.mp4', offsetMs: 400, seconds: 60 }],
  crash: null,
  log: [],
  ...more,
})

test('clockTime', () => {
  expect([0, 999, 65_400, 3_600_000].map(clockTime)).toEqual(['0:00', '0:00', '1:05', '60:00'])
})

describe('report.html', () => {
  const html = (one: ReportInput): string => reportHtml(one, (file) => file)

  test('text from the app and the project can not become markup', () => {
    const page = html(
      input({
        result: result({
          appId: EVIL,
          explanation: EVIL,
          steps: [{ at: 1, what: EVIL, detail: EVIL }],
          extras: [{ name: EVIL, passed: false, detail: EVIL }],
          then: { command: EVIL, exitCode: 1 },
          files: [`shots/${EVIL}.png`],
          build: { ...result().build, versionName: EVIL },
        }),
        crash: EVIL,
        log: [EVIL],
      }),
    )
    // The page's own script is the only one.
    expect(page.match(/<script/g)).toHaveLength(1)
    expect(page).not.toContain('<img src=https')
    expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
  })

  test('asks for no outside address, and its policy forbids one', () => {
    const page = html(input())
    const addresses = [...page.matchAll(/https?:\/\/[^\s"'<)]+/g)].map(([address]) => address)
    // The name of the SVG format, which nothing loads.
    expect([...new Set(addresses)]).toEqual(['http://www.w3.org/2000/svg'])
    expect(page).toContain("default-src 'none'")
    expect(page).not.toContain('unsafe-inline')
  })

  test('the policy names the hash of the script and the style as they are in the page', () => {
    const page = html(input())
    for (const tag of ['script', 'style']) {
      const body = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(page)?.[1] as string
      expect(page).toContain(`'sha256-${new Bun.CryptoHasher('sha256').update(body).digest('base64')}'`)
    }
  })

  test('steps move the video, and are plain text without one', () => {
    expect(html(input())).toContain('<button type="button" class="step" data-at="65400">')
    expect(html(input())).toContain('data-offset="400"')
    expect(html(input({ videos: [] }))).not.toContain('<button type="button" class="step"')
    expect(html(input({ videos: [], result: result({ files: [] }) }))).toContain('No sim was started')
  })

  test('a healthy result says what it does not cover', () => {
    const healthy = html(input({ result: result({ result: 'healthy', reason: null }) }))
    expect(healthy).toContain('It says nothing about screens the check did not open')
    expect(html(input())).not.toContain('It says nothing about')
  })
})

describe('summary.md', () => {
  test('text from the app can not add markup, close its block or name a person on GitHub', () => {
    const text = reportMarkdown(
      input({
        result: result({
          explanation: EVIL,
          steps: [{ at: 1, what: EVIL, detail: null }],
          then: { command: EVIL, exitCode: 0 },
        }),
        crash: `first\n${EVIL}\nlast`,
      }),
    )
    const outside = text.replace(/^(`{3,})text\n[\s\S]*?\n\1$/m, '')
    expect(outside).not.toContain('last')
    expect(outside).not.toMatch(/(^|[^\\])<script/)
    expect(outside).not.toMatch(/(^|[^\\])\[x/)
    expect(outside).not.toContain('@owner')
    for (const row of outside.split('\n').filter((line) => line.startsWith('| 0:00')))
      expect(row.match(/(?<!\\)\|/g)).toHaveLength(3)
  })

  test('cuts a long crash and says where the rest is', () => {
    const text = reportMarkdown(input({ crash: Array.from({ length: 50 }, (_, n) => `line ${n}`).join('\n') }))
    expect(text).toContain('line 39')
    expect(text).not.toContain('line 40')
    expect(text).toContain('(10 more lines in crash.txt)')
  })
})

describe('a report of more than one video', () => {
  test('shows the first, and holds each at its offset', () => {
    const page = reportHtml(
      input({
        videos: [
          { name: 'video.mp4', offsetMs: 400, seconds: 60 },
          { name: 'video-2.mp4', offsetMs: 61_000.4, seconds: 5 },
        ],
      }),
      (file) => file,
    )
    expect(page).toContain('data-offset="61000" src="video-2.mp4" hidden>')
  })
})

describe('writeReports', () => {
  let out: string
  beforeEach(async () => {
    out = await mkdtemp(join(tmpdir(), 'torq-report-'))
    await mkdir(join(out, 'shots'))
    await writeFile(join(out, 'shots/baseline.png'), 'PNG')
    await writeFile(join(out, 'video.mp4'), 'MP4')
  })
  afterEach(() => rm(out, { recursive: true, force: true }))

  test('holds the pictures and the video in the one file', async () => {
    expect(await writeReports(out, input({ crash: 'boom' }), {})).toEqual(['report.html', 'summary.md', 'crash.txt'])
    const page = await readFile(join(out, 'report.html'), 'utf8')
    expect(page).toContain(`data:image/png;base64,${btoa('PNG')}`)
    expect(page).toContain(`data:video/mp4;base64,${btoa('MP4')}`)
    expect(await readFile(join(out, 'crash.txt'), 'utf8')).toBe('boom\n')
  })

  test('names a file that is missing instead of failing', async () => {
    await rm(join(out, 'video.mp4'))
    await writeReports(out, input(), {})
    expect(await readFile(join(out, 'report.html'), 'utf8')).toContain('src="video.mp4"')
  })

  test('adds the summary to the job summary, in GitHub Actions only', async () => {
    const summary = join(out, 'step.md')
    await writeFile(summary, 'before\n')
    await writeReports(out, input(), { GITHUB_STEP_SUMMARY: summary })
    expect(await readFile(summary, 'utf8')).toBe('before\n')
    await writeReports(out, input(), { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary })
    expect(await readFile(summary, 'utf8')).toStartWith('before\n## Rolled back: com.example.app 1.4.0')
  })
})
