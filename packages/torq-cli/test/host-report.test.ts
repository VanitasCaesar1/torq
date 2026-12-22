// The report of a whole session on a sim host.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Session } from '../src/sim/host/protocol'
import type { SessionReportInput } from '../src/sim/report/data'
import { writeSessionReport } from '../src/sim/report/write'
import { sampleResult } from './host-gate-fake'

const EVIL = '</span><script>alert(1)</script><img src=https://evil.example/x onerror=alert(2)>"\' &'
const CLAIMED = Date.parse('2026-12-22T10:00:00.000Z')

const session = (more: Partial<Session> = {}): Session => ({
  id: 'abcd',
  host: 'vps',
  kind: 'check',
  state: 'ended',
  slot: 'sim-1',
  app: { applicationId: 'com.example.app', name: 'App', versionName: '1.4.0', framework: 'React Native 0.89' },
  android: '15',
  update: { releaseId: 'r', commit: 'a'.repeat(40), subject: null, dirty: false },
  startedBy: 'me@laptop',
  watchers: 0,
  createdAt: '2026-12-22T10:00:00.000Z',
  endsAt: null,
  endedBy: 'stopped',
  message: null,
  result: sampleResult(),
  evidenceUntil: '2026-12-29T10:05:00.000Z',
  ...more,
})

const input = (more: Partial<SessionReportInput> = {}): SessionReportInput => ({
  session: session(),
  claimedAt: CLAIMED,
  endedAt: CLAIMED + 300_000,
  marks: [
    { n: 1, at: 1000, kind: 'step', text: 'Healthy', tone: 'good' },
    { n: 2, at: 61_000, kind: 'agent', text: 'press "See the week"', tone: null },
    { n: 3, at: 90_000, kind: 'person', text: 'typed 8 characters', tone: null },
    { n: 4, at: 91_000, kind: 'control', text: 'The sim stopped', tone: 'bad' },
  ],
  videos: [
    { name: 'session/video-1.mp4', startedAt: CLAIMED + 80_000, seconds: 20 },
    { name: 'check/video.mp4', startedAt: CLAIMED + 2000, seconds: 30 },
  ],
  crash: null,
  log: ['a line'],
  ...more,
})

let folder: string
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'torq-session-report-'))
  await mkdir(join(folder, 'check/shots'), { recursive: true })
  await writeFile(join(folder, 'check/shots/baseline.png'), 'PNG')
  await writeFile(join(folder, 'check/video.mp4'), 'MP4')
})
afterEach(() => rm(folder, { recursive: true, force: true }))

async function written(more: Partial<SessionReportInput> = {}): Promise<string> {
  await writeSessionReport(folder, input(more))
  return readFile(join(folder, 'session/report.html'), 'utf8')
}

describe('the report of a session', () => {
  test('with a check: its verdict, the tape, every video linked at its time since the claim', async () => {
    const page = await written()
    expect((await stat(join(folder, 'session/report.html'))).mode & 0o777).toBe(0o600)
    expect(page).toContain('<h1>Healthy</h1>')
    expect(page).toContain('Stopped, 2026-12-22 10:05 UTC')
    expect(
      [...page.matchAll(/<video [^>]*data-offset="(\d+)" src="([^"]+)"/g)].map(([, at, src]) => [at, src]),
    ).toEqual([
      ['2000', '../check/video.mp4'],
      ['80000', 'video-1.mp4'],
    ])
    expect(page).not.toContain('data:video')
    expect(page).toContain(`src="data:image/png;base64,${btoa('PNG')}"`)
    expect(page).toContain('<button type="button" class="step good" data-at="1000">')
    expect(page).toContain('<b class="who">Agent</b>press &quot;See the week&quot;')
    expect(page).toContain('<b class="who">Person</b>typed 8 characters')
    expect(page).toContain('<button type="button" class="step crit" data-at="91000"><time>1:31</time><span>The sim')
    expect(page).toContain('<dt>Session</dt><dd>vps/abcd</dd>')
    expect(page).toContain('a line')
    for (const tag of ['script', 'style']) {
      const body = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(page)?.[1] as string
      expect(page).toContain(`'sha256-${new Bun.CryptoHasher('sha256').update(body).digest('base64')}'`)
    }
  })

  test('without a check it says so, and its marks are plain without a video', async () => {
    const page = await written({
      session: session({ kind: 'open', result: null, update: null, endedBy: 'idle' }),
      videos: [],
    })
    expect(page).toContain('<h1>No check in this session</h1>')
    expect(page).toContain('Ended because nobody used it')
    expect(page).toContain('<li class="step good">')
    expect(page).not.toContain('<video')
    expect(page).toContain('React Native 0.89')
  })

  test('a session that failed says why', async () => {
    const failed = session({ result: null, endedBy: 'failed', message: 'the app has no screen to open' })
    const page = await written({ session: failed })
    expect(page).toContain('<h1>The session failed</h1><p>the app has no screen to open</p>')
    expect(page).not.toContain('No check in this session')
  })

  test('everything from outside is text', async () => {
    const page = await written({
      session: session({
        startedBy: EVIL,
        app: { applicationId: EVIL, name: EVIL, versionName: EVIL, framework: EVIL },
        result: null,
        endedBy: 'failed',
        message: EVIL,
      }),
      marks: [{ n: 1, at: 0, kind: 'agent', text: EVIL, tone: null }],
      crash: EVIL,
      log: [EVIL],
    })
    expect(page).not.toContain('<script>alert')
    expect(page).not.toContain('<img src=https')
    expect(page.match(/<script>/g)).toHaveLength(1)
  })
})
