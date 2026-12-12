import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ChecksDryRunResponse } from 'torq-protocol'
import { commandHelp, parseCommand } from '../src/args'
import { realCliDeps, runCli } from '../src/cli'
import { writeTorqConfig } from '../src/config'
import { makeApp, makeContext } from './helpers'

const ADMIN = 'admin-token-value-1234567890'
const PERSONAL = 'personal-token-value-abcdef'

const plan: ChecksDryRunResponse = {
  dryRun: true,
  opened: [
    {
      appId: 'myapp',
      number: null,
      kind: 'failure_rate',
      severity: 'alert',
      platform: 'ios',
      channel: 'production',
      releaseId: '01JG8Q2M-0000-7000-8000-000000000001',
      title: 'Failure rate is above 5%',
    },
    {
      appId: '*',
      number: 3,
      kind: 'server_outdated',
      severity: 'alert',
      platform: null,
      channel: null,
      releaseId: null,
      title: 'The device Worker is out of date',
    },
  ],
  updated: [],
  resolved: [
    {
      appId: 'myapp',
      number: 7,
      kind: 'rollout_waiting',
      severity: 'reminder',
      platform: 'android',
      channel: 'beta',
      releaseId: '01JG8Q2M-0000-7000-8000-000000000002',
      title: 'Rollout at 50% for over 24 hours',
    },
  ],
  paused: [
    {
      releaseId: '01JG8Q2M-0000-7000-8000-000000000001',
      appId: 'myapp',
      platform: 'ios',
      channel: 'production',
      number: null,
    },
  ],
  ramps: [],
  send: [],
  skipped: 2,
  error: null,
}

describe('torq checks', () => {
  let server: ReturnType<typeof Bun.serve>
  let calls: { method: string; url: string; authorization: string | null }[] = []
  let answer: () => Response = () => Response.json(plan)
  let root: string

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      fetch(request) {
        calls.push({
          method: request.method,
          url: request.url.replace(/^http:\/\/[^/]+/, ''),
          authorization: request.headers.get('authorization'),
        })
        return answer()
      },
    })
    root = await makeApp({ name: 'MyApp' })
    await writeTorqConfig(root, {
      appId: 'myapp',
      channel: 'production',
      server: null,
      workerName: 'torq',
      console: `http://localhost:${server.port}`,
    })
    await mkdir(join(root, '.torq'), { recursive: true })
    await writeFile(join(root, '.torq/admin-token'), `${ADMIN}\n`)
  })
  afterAll(() => server.stop(true))

  async function run(argv: string[], env: Record<string, string> = {}, cwd = root) {
    const { ctx, lines } = makeContext(cwd, env)
    const errors: string[] = []
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
    try {
      const code = await runCli(argv, ctx, realCliDeps)
      return { code, out: lines.join('\n'), err: errors.join('\n') }
    } finally {
      spy.mockRestore()
    }
  }

  test('parses run with its own options, and lists it in the help', () => {
    expect(parseCommand(['checks', 'run', '--dry-run'])).toMatchObject({
      command: 'checks',
      subcommand: 'run',
      values: { 'dry-run': true },
    })
    expect(parseCommand(['checks', 'run', '--dry-run', '--json'])).toMatchObject({
      values: { 'dry-run': true, json: true },
    })
    expect(() => parseCommand(['checks', 'run', '--nope'])).toThrow(/Usage: torq checks run --dry-run/)
    expect(() => parseCommand(['checks', 'nope'])).toThrow(/unknown subcommand "nope"/)
    expect(commandHelp('checks')).toContain('run')
    expect(commandHelp('checks', 'run')).toContain('torq checks run --dry-run [--json]')
    expect(commandHelp('checks', 'run')).toContain('every 15 minutes')
  })

  test('posts a dry run to the console with the credential and prints the five lists', async () => {
    calls = []
    answer = () => Response.json(plan)
    const result = await run(['checks', 'run', '--dry-run'])
    expect(result.code).toBe(0)
    expect(calls).toEqual([{ method: 'POST', url: '/v1/dash/checks/run?dryRun=1', authorization: `Bearer ${ADMIN}` }])
    expect(result.out).toBe(
      [
        'Dry run: nothing was changed.',
        '',
        'Would open (2):',
        '  new  myapp ios/production  Failure rate is above 5%',
        '  #3  deployment  The device Worker is out of date',
        'Would update: none',
        'Would resolve (1):',
        '  #7  myapp android/beta  Rollout at 50% for over 24 hours',
        'Would pause (1):',
        '  myapp ios/production  release 01JG8Q2M-0000-7000-8000-000000000001',
        'Would send: none',
        '',
        '2 releases are not checked, or not checked for regressions.',
      ].join('\n'),
    )
  })

  test('lists a new error group like any other item', async () => {
    calls = []
    answer = () =>
      Response.json({
        ...plan,
        opened: [
          {
            appId: 'myapp',
            number: null,
            kind: 'new_error_group',
            severity: 'report',
            platform: 'ios',
            channel: 'production',
            releaseId: '01JG8Q2M-0000-7000-8000-000000000001',
            title: 'New error group with 38 reports',
          },
        ],
        resolved: [],
        paused: [],
        skipped: 0,
      })
    const result = await run(['checks', 'run', '--dry-run'])
    expect(result.code).toBe(0)
    expect(result.out).toContain('  new  myapp ios/production  New error group with 38 reports')
  })

  test('prints the planned ramp changes after the five lists', async () => {
    const planned = (
      label: number,
      platform: 'ios' | 'android',
      change: ChecksDryRunResponse['ramps'][number]['change'],
      over: Partial<ChecksDryRunResponse['ramps'][number]> = {},
    ): ChecksDryRunResponse['ramps'][number] => ({
      appId: 'myapp',
      releaseId: `r${label}`,
      label,
      platform,
      channel: 'production',
      change,
      fromPercent: 5,
      toPercent: null,
      reason: null,
      endReason: null,
      ...over,
    })
    answer = () =>
      Response.json({
        ...plan,
        opened: [],
        resolved: [],
        paused: [],
        skipped: 0,
        ramps: [
          planned(14, 'ios', 'advance', { toPercent: 25 }),
          planned(15, 'ios', 'hold', { reason: 'failure_rate' }),
          planned(8, 'android', 'wait', { reason: 'sample' }),
          planned(9, 'android', 'done', { fromPercent: 25, toPercent: 100 }),
          planned(10, 'android', 'end', { endReason: 'stopped' }),
          planned(11, 'ios', 'move', { toPercent: 25 }),
          planned(12, 'ios', 'refresh', { reason: 'failure_rate' }),
        ],
      })
    const result = await run(['checks', 'run', '--dry-run'])
    expect(result.out).toBe(
      [
        'Dry run: nothing was changed.',
        '',
        'Would open: none',
        'Would update: none',
        'Would resolve: none',
        'Would pause: none',
        'Would send: none',
        'Would change ramps (6):',
        '  ios v14: would move to 25%',
        '  ios v15: would hold at 5% (failure_rate)',
        '  android v8: waits (sample)',
        '  android v9: would move to 100% and finish the ramp',
        '  android v10: would end the ramp (stopped)',
        '  ios v11: would move to the step at 25% after a raise by hand',
      ].join('\n'),
    )
    // A server older than ramps sends no list, and a run with none prints nothing about ramps.
    answer = () => Response.json({ ...plan, ramps: undefined })
    expect((await run(['checks', 'run', '--dry-run'])).out).not.toContain('ramps')
    answer = () => Response.json(plan)
    expect((await run(['checks', 'run', '--dry-run'])).out).not.toContain('ramps')
  })

  test('uses a personal token before the admin token, as every console command does', async () => {
    calls = []
    await run(['checks', 'run', '--dry-run'], { TORQ_TOKEN: PERSONAL })
    expect(calls[0]?.authorization).toBe(`Bearer ${PERSONAL}`)
  })

  test('--json prints the answer as it came', async () => {
    const result = await run(['checks', 'run', '--dry-run', '--json'])
    expect(JSON.parse(result.out)).toEqual(plan)
  })

  test('says so when the run found nothing, one skipped release, or a problem', async () => {
    answer = () =>
      Response.json({ ...plan, opened: [], resolved: [], paused: [], skipped: 1, error: 'device_health: answered 500' })
    const result = await run(['checks', 'run', '--dry-run'])
    expect(result.out).toContain('Would open: none')
    expect(result.out).toContain('Would pause: none')
    expect(result.out).toContain('1 release is not checked')
    expect(result.out).toContain('Note: device_health: answered 500')
    answer = () => Response.json({ ...plan, opened: [], resolved: [], paused: [], skipped: 0, error: null })
    expect((await run(['checks', 'run', '--dry-run'])).out).not.toContain('not checked')
  })

  test('without --dry-run it explains and sends nothing', async () => {
    calls = []
    const result = await run(['checks', 'run'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('only does a dry run')
    expect(result.err).toContain('--dry-run')
    expect(calls).toEqual([])
  })

  test('a token that may not do it, and a console that is not set up, fail on one line', async () => {
    answer = () => Response.json({ error: 'forbidden', message: 'your role can not do this' }, { status: 403 })
    const denied = await run(['checks', 'run', '--dry-run'])
    expect(denied.code).toBe(1)
    expect(denied.err).toBe('torq: server answered 403 (forbidden: your role can not do this)')
    const bare = await makeApp()
    await writeTorqConfig(bare, { appId: 'myapp', channel: 'production', server: null, workerName: 'torq' })
    const result = await run(['checks', 'run', '--dry-run'], {}, bare)
    expect(result.code).toBe(1)
    expect(result.err).toContain('torq.json has no console yet')
  })

  test('no output holds the admin token or a personal token', async () => {
    const outputs: string[] = []
    for (const [status, body] of [
      [200, plan],
      [403, { error: 'forbidden', message: 'no' }],
      [500, { error: 'internal', message: 'boom' }],
    ] as const) {
      answer = () => Response.json(body, { status })
      for (const argv of [
        ['checks', 'run', '--dry-run'],
        ['checks', 'run', '--dry-run', '--json'],
        ['checks', 'run'],
        ['help', 'checks'],
      ]) {
        const result = await run(argv, { TORQ_TOKEN: PERSONAL, TORQ_ADMIN_TOKEN: 'env-admin' })
        outputs.push(result.out, result.err)
      }
    }
    const everything = outputs.join('\n')
    for (const secret of [ADMIN, PERSONAL, 'env-admin']) expect(everything).not.toContain(secret)
  })
})
