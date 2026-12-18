import { describe, expect, test } from 'bun:test'
import { versionAtLeast, windowOpensAt, zonedToUtc } from '../../src/notifications/steps'
import {
  backend,
  logOf,
  pushableInstall,
  pushWorkflow,
  rows,
  runsOf,
  settle,
  startPush,
  trigger,
  uploadApns,
  workflowOf,
} from './helpers'

const push = { type: 'push', title: 'Hello', body: 'There' }
const iso = (text: string) => new Date(text)

async function ready(
  steps: unknown[],
  recipient: { timezone?: string; installOverrides?: Record<string, unknown> } = {},
) {
  const run = await startPush()
  await uploadApns(run.server)
  await pushWorkflow(run.server, workflowOf(steps))
  const install = await pushableInstall(run.server, recipient.installOverrides)
  if (recipient.timezone !== undefined) {
    await backend(run.server, '/users/u1', { method: 'PUT', body: { timezone: recipient.timezone } })
  }
  return { ...run, install }
}

/** Binds the install to the user in the database, as an identified install is. */
async function bind(server: Awaited<ReturnType<typeof ready>>['server'], installId: string, userId: string) {
  await server.env.DB.prepare('UPDATE notify_installs SET user_id = ? WHERE install_id = ?')
    .bind(userId, installId)
    .run()
}

const messages = (server: Awaited<ReturnType<typeof ready>>['server']) =>
  rows<{ channel: string; status: string; reason: string | null; title: string | null }>(
    server,
    'SELECT channel, status, reason, title FROM notify_messages ORDER BY created_at, id',
  )

describe('delay steps', () => {
  const weekdays = { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '09:00', to: '18:00' }

  test('a window delay waits for the next 09:00 in the recipient zone', async () => {
    const { server, engine, apns, install } = await ready([{ type: 'delay', window: weekdays }, push], {
      timezone: 'America/New_York',
    })
    await bind(server, install.installId, 'u1')
    await trigger(server, 'order-shipped', { recipients: ['u1'], data: {} })
    // Tuesday 22:00 in New York: past the window, so the next start is Wednesday 09:00 there, 14:00 UTC.
    await settle(engine, iso('2027-01-06T03:00:00Z'), 1)
    const [waiting] = await runsOf(server)
    expect(waiting).toMatchObject({ state: 'waiting', step: 1, wake_at: '2027-01-06T14:00:00.000Z' })
    expect(logOf(waiting as { log: string })[0]).toMatchObject({ step: 0, outcome: 'waiting' })
    expect(apns.requests).toHaveLength(0)
    await settle(engine, iso('2027-01-06T13:59:00Z'))
    expect(apns.requests).toHaveLength(0)
    await settle(engine, iso('2027-01-06T14:00:00Z'))
    expect(apns.requests).toHaveLength(1)
    expect((await runsOf(server))[0]?.state).toBe('done')
  })

  test('inside the window the run goes on at once, and a weekend waits for Monday', async () => {
    const { server, engine, apns, install } = await ready([{ type: 'delay', window: weekdays }, push], {
      timezone: 'America/New_York',
    })
    await bind(server, install.installId, 'u1')
    await trigger(server, 'order-shipped', { recipients: ['u1'], data: {} })
    // Wednesday 11:00 in New York.
    await settle(engine, iso('2027-01-06T16:00:00Z'))
    expect(apns.requests).toHaveLength(1)
    await trigger(server, 'order-shipped', { recipients: ['u1'], data: {} })
    // Friday 19:00 in New York: after the window, and the weekend is not in it.
    await settle(engine, iso('2027-01-09T00:00:00Z'), 1)
    const waiting = (await runsOf(server)).find((run) => run.state === 'waiting')
    expect(waiting?.wake_at).toBe('2027-01-11T14:00:00.000Z')
  })

  test('a time the clocks skip runs at the next valid minute', async () => {
    const { server, engine, install } = await ready(
      [{ type: 'delay', window: { days: ['sun'], from: '02:30', to: '05:00' } }, push],
      { timezone: 'Europe/Berlin' },
    )
    await bind(server, install.installId, 'u1')
    await trigger(server, 'order-shipped', { recipients: ['u1'], data: {} })
    // Sunday 28 March 2027, 00:30 in Berlin. At 02:00 the clocks go to 03:00, so 02:30 does not exist that day.
    await settle(engine, iso('2027-03-27T23:30:00Z'), 1)
    expect((await runsOf(server))[0]?.wake_at).toBe('2027-03-28T01:00:00.000Z')
  })

  test('the zone is the install zone when the user has none, and UTC when nothing says', async () => {
    const withInstall = await ready([{ type: 'delay', window: { days: ['wed'], from: '09:00', to: '10:00' } }, push], {
      installOverrides: { timezone: 'Asia/Tokyo' },
    })
    await trigger(withInstall.server, 'order-shipped', {
      recipients: [{ install: withInstall.install.installId }],
      data: {},
    })
    // Tuesday 2027-01-05 20:00 UTC is Wednesday 05:00 in Tokyo; the window opens at 09:00 there, 00:00 UTC.
    await settle(withInstall.engine, iso('2027-01-05T20:00:00Z'), 1)
    expect((await runsOf(withInstall.server))[0]?.wake_at).toBe('2027-01-06T00:00:00.000Z')

    const none = await ready([{ type: 'delay', window: { days: ['wed'], from: '09:00', to: '10:00' } }, push], {
      installOverrides: { timezone: 'Not/AZone' },
    })
    await trigger(none.server, 'order-shipped', { recipients: [{ install: none.install.installId }], data: {} })
    await settle(none.engine, iso('2027-01-05T20:00:00Z'), 1)
    expect((await runsOf(none.server))[0]?.wake_at).toBe('2027-01-06T09:00:00.000Z')
  })

  test('for and until wait, and the run goes on afterwards', async () => {
    const { server, engine, apns, install } = await ready([
      { type: 'delay', for: '2h' },
      { type: 'delay', until: '{{ data.at }}' },
      push,
    ])
    await trigger(server, 'order-shipped', {
      recipients: [{ install: install.installId }],
      data: { at: '2027-01-02T10:00:00Z' },
    })
    await settle(engine, iso('2027-01-02T00:00:00Z'), 1)
    expect((await runsOf(server))[0]?.wake_at).toBe('2027-01-02T02:00:00.000Z')
    await settle(engine, iso('2027-01-02T02:00:00Z'), 1)
    expect((await runsOf(server))[0]).toMatchObject({ state: 'waiting', step: 2, wake_at: '2027-01-02T10:00:00.000Z' })
    await settle(engine, iso('2027-01-02T10:00:00Z'))
    expect(apns.requests).toHaveLength(1)
  })

  test('an until that is not a time fails the run', async () => {
    const { server, engine, install } = await ready([{ type: 'delay', until: '{{ data.at }}' }, push])
    await trigger(server, 'order-shipped', { recipients: [{ install: install.installId }], data: { at: 'soon' } })
    await settle(engine, iso('2027-01-02T00:00:00Z'), 1)
    const [run] = await runsOf(server)
    expect(run?.state).toBe('failed')
    expect(logOf(run as { log: string }).at(-1)).toMatchObject({ outcome: 'failed', reason: 'bad_until' })
  })
})

describe('throttle steps', () => {
  test('a throttle of 1 in 1 hour lets the first run through and ends the second throttled', async () => {
    const { server, engine, apns, install } = await ready([
      { type: 'throttle', window: '1h', key: '{{ data.topic }}' },
      push,
    ])
    const send = (topic: string) =>
      trigger(server, 'order-shipped', { recipients: [{ install: install.installId }], data: { topic } })
    const now = iso('2027-01-02T00:00:00Z')
    await send('a')
    await send('a')
    await send('b')
    await settle(engine, now)
    const runs = await runsOf(server)
    expect(runs.map((run) => run.state).sort()).toEqual(['done', 'done', 'exited'])
    const exited = runs.find((run) => run.state === 'exited')
    expect(logOf(exited as { log: string }).at(-1)).toMatchObject({ outcome: 'exited', reason: 'throttled' })
    expect(apns.requests).toHaveLength(2)
    // The window ends after an hour, and a run then counts anew.
    await send('a')
    await settle(engine, iso('2027-01-02T01:00:01Z'))
    expect(apns.requests).toHaveLength(3)
  })

  test('a limit above 1 lets that many through, and a step run again is not counted twice', async () => {
    const { server, engine, install } = await ready([{ type: 'throttle', window: '1d', limit: 2 }, push])
    for (let n = 0; n < 3; n++)
      await trigger(server, 'order-shipped', { recipients: [{ install: install.installId }], data: {} })
    await settle(engine, iso('2027-01-02T00:00:00Z'))
    expect((await runsOf(server)).map((run) => run.state).sort()).toEqual(['done', 'done', 'exited'])
    const row = (await rows<{ count: number }>(server, 'SELECT count FROM notify_throttles'))[0]
    expect(row?.count).toBe(2)
  })

  test('a key longer than 64 characters fails the run', async () => {
    const { server, engine, install } = await ready([{ type: 'throttle', window: '1h', key: '{{ data.k }}' }, push])
    await trigger(server, 'order-shipped', {
      recipients: [{ install: install.installId }],
      data: { k: 'x'.repeat(65) },
    })
    await settle(engine, iso('2027-01-02T00:00:00Z'))
    const [run] = await runsOf(server)
    expect(run?.state).toBe('failed')
    expect(logOf(run as { log: string }).at(-1)?.reason).toBe('key_too_long')
  })
})

describe('branch steps and conditions', () => {
  const eq = (path: string, argument: unknown) => [{ variable: path, operator: 'equal_to', argument }]
  const branching = {
    type: 'branch',
    branches: [
      { conditions: eq('data.kind', 'a'), steps: [{ type: 'inbox', title: 'A' }] },
      {
        conditions: eq('data.kind', 'b'),
        steps: [
          { type: 'inbox', title: 'B' },
          { type: 'inbox', title: 'B2' },
        ],
      },
    ],
    default: { steps: [{ type: 'inbox', title: 'Default' }] },
  }

  test('the first matching branch runs, with no match the default runs, and the steps after the branch always do', async () => {
    const { server, engine, install } = await ready([branching, { type: 'inbox', title: 'After' }])
    let second = 0
    for (const kind of ['b', 'a', 'z', 'b']) {
      await trigger(server, 'order-shipped', { recipients: [{ install: install.installId }], data: { kind } })
      await settle(engine, new Date(Date.parse('2027-01-02T00:00:00Z') + 1000 * second++))
    }
    const titles = (await messages(server)).map((m) => m.title)
    expect(titles).toEqual(['B', 'B2', 'After', 'A', 'After', 'Default', 'After', 'B', 'B2', 'After'])
  })

  test('with no matching branch and no default the run goes past the branch', async () => {
    const { server, engine, install } = await ready([
      { type: 'branch', branches: [{ conditions: eq('data.kind', 'a'), steps: [{ type: 'inbox', title: 'A' }] }] },
      { type: 'inbox', title: 'After' },
    ])
    await trigger(server, 'order-shipped', { recipients: [{ install: install.installId }], data: { kind: 'q' } })
    await settle(engine, iso('2027-01-02T00:00:00Z'))
    expect((await messages(server)).map((m) => m.title)).toEqual(['After'])
  })

  test('a run can wait inside a branch and come back to the same place', async () => {
    const { server, engine, install } = await ready([
      {
        type: 'branch',
        branches: [
          {
            conditions: eq('data.kind', 'a'),
            steps: [
              { type: 'delay', for: '1h' },
              { type: 'inbox', title: 'A' },
            ],
          },
        ],
        default: { steps: [{ type: 'inbox', title: 'Default' }] },
      },
      { type: 'inbox', title: 'After' },
    ])
    await trigger(server, 'order-shipped', { recipients: [{ install: install.installId }], data: { kind: 'a' } })
    await settle(engine, iso('2027-01-02T00:00:00Z'))
    expect((await messages(server)).map((m) => m.title)).toEqual([])
    await settle(engine, iso('2027-01-02T01:00:00Z'))
    expect((await messages(server)).map((m) => m.title)).toEqual(['A', 'After'])
  })

  test('a step whose conditions fail is skipped, a branch whose own conditions fail is skipped whole', async () => {
    const { server, engine, install } = await ready([
      { type: 'inbox', title: 'One', conditions: eq('data.kind', 'a') },
      { ...branching, conditions: eq('data.kind', 'never') },
      { type: 'inbox', title: 'After' },
    ])
    await trigger(server, 'order-shipped', { recipients: [{ install: install.installId }], data: { kind: 'b' } })
    await settle(engine, iso('2027-01-02T00:00:00Z'))
    expect((await messages(server)).map((m) => m.title)).toEqual(['After'])
    const [run] = await runsOf(server)
    expect(logOf(run as { log: string }).slice(0, 2)).toEqual([
      { step: 0, outcome: 'skipped', reason: 'conditions', at: expect.any(String) },
      { step: 1, outcome: 'skipped', reason: 'conditions', at: expect.any(String) },
    ])
  })

  test('version_at_least 1.4.0 holds for 1.10.0, and install.* needs exactly one install', async () => {
    const { server, engine, install } = await ready(
      [
        {
          type: 'inbox',
          title: 'New enough',
          conditions: [{ variable: 'install.binaryVersion', operator: 'version_at_least', argument: '1.4.0' }],
        },
        { type: 'inbox', title: 'iOS', conditions: eq('install.platform', 'ios') },
        {
          type: 'inbox',
          title: 'Not ios',
          conditions: [{ variable: 'install.platform', operator: 'not_equal_to', argument: 'ios' }],
        },
      ],
      { installOverrides: { binaryVersion: '1.10.0/3' } },
    )
    await trigger(server, 'order-shipped', { recipients: [{ install: install.installId }], data: {} })
    await settle(engine, iso('2027-01-02T00:00:00Z'))
    // `not_equal_to` on a defined install variable that equals the argument is false.
    expect((await messages(server)).map((m) => m.title)).toEqual(['New enough', 'iOS'])

    // A user with two phones has no single install: a condition on it is false, even `not_equal_to`.
    const second = await pushableInstall(server, { binaryVersion: '1.10.0/3' })
    await bind(server, install.installId, 'u7')
    await bind(server, second.installId, 'u7')
    await backend(server, '/users/u7', { method: 'PUT', body: {} })
    await trigger(server, 'order-shipped', { recipients: ['u7'], data: {} })
    await settle(engine, iso('2027-01-02T00:00:00Z'))
    expect((await messages(server)).map((m) => m.title)).toEqual(['New enough', 'iOS'])
  })

  test('refs.<ref>.status reads what became of an earlier step', async () => {
    const { server, engine, install } = await ready(
      [
        { ref: 'first', type: 'push', title: 'Hi' },
        { type: 'inbox', title: 'Fallback', conditions: eq('refs.first.status', 'skipped') },
        { type: 'inbox', title: 'Not needed', conditions: eq('refs.first.status', 'queued') },
      ],
      { installOverrides: { permission: 'denied' } },
    )
    await trigger(server, 'order-shipped', { recipients: [{ install: install.installId }], data: {} })
    await settle(engine, iso('2027-01-02T00:00:00Z'))
    expect((await messages(server)).map((m) => `${m.channel}:${m.title}`)).toEqual(['push:Hi', 'inbox:Fallback'])
  })

  test('other operators', async () => {
    const { server, engine, install } = await ready([
      { type: 'inbox', title: 'gt', conditions: [{ variable: 'data.n', operator: 'greater_than', argument: 5 }] },
      { type: 'inbox', title: 'lt', conditions: [{ variable: 'data.n', operator: 'less_than', argument: 5 }] },
      { type: 'inbox', title: 'has', conditions: [{ variable: 'data.tags', operator: 'contains', argument: 'x' }] },
      {
        type: 'inbox',
        title: 'hasnt',
        conditions: [{ variable: 'data.tags', operator: 'not_contains', argument: 'x' }],
      },
      { type: 'inbox', title: 'text', conditions: [{ variable: 'data.s', operator: 'contains', argument: 'ell' }] },
      { type: 'inbox', title: 'exists', conditions: [{ variable: 'data.s', operator: 'exists' }] },
      { type: 'inbox', title: 'missing', conditions: [{ variable: 'data.gone', operator: 'not_exists' }] },
      { type: 'inbox', title: 'kind', conditions: eq('recipient.kind', 'install') },
    ])
    await trigger(server, 'order-shipped', {
      recipients: [{ install: install.installId }],
      data: { n: '7', tags: ['x', 'y'], s: 'hello' },
    })
    await settle(engine, iso('2027-01-02T00:00:00Z'))
    expect((await messages(server)).map((m) => m.title)).toEqual(['gt', 'has', 'text', 'exists', 'missing', 'kind'])
  })
})

describe('time and version helpers', () => {
  test('versionAtLeast compares numbers', () => {
    expect(versionAtLeast('1.10.0', '1.4.0')).toBe(true)
    expect(versionAtLeast('1.4.0', '1.4.0')).toBe(true)
    expect(versionAtLeast('1.3.9', '1.4.0')).toBe(false)
    expect(versionAtLeast('2.0', '1.9.9')).toBe(true)
    expect(versionAtLeast('1.4.0/45', '1.4.0/50')).toBe(false)
  })

  test('zonedToUtc follows daylight saving', () => {
    const wall = (text: string) => Date.parse(`${text}Z`)
    expect(new Date(zonedToUtc(wall('2027-01-06T09:00:00'), 'America/New_York')).toISOString()).toBe(
      '2027-01-06T14:00:00.000Z',
    )
    expect(new Date(zonedToUtc(wall('2027-07-06T09:00:00'), 'America/New_York')).toISOString()).toBe(
      '2027-07-06T13:00:00.000Z',
    )
    expect(new Date(zonedToUtc(wall('2027-03-28T02:30:00'), 'Europe/Berlin')).toISOString()).toBe(
      '2027-03-28T01:00:00.000Z',
    )
    expect(new Date(zonedToUtc(wall('2027-10-31T02:30:00'), 'Europe/Berlin')).toISOString()).toBe(
      '2027-10-31T01:30:00.000Z',
    )
    expect(new Date(zonedToUtc(wall('2027-01-06T09:00:00'), 'Nowhere/Land')).toISOString()).toBe(
      '2027-01-06T09:00:00.000Z',
    )
  })

  test('windowOpensAt', () => {
    const window = { days: [0, 1, 2, 3, 4], from: 540, to: 1080 }
    const at = (text: string, zone = 'UTC') => new Date(windowOpensAt(Date.parse(text), zone, window)).toISOString()
    expect(at('2027-01-06T10:00:00Z')).toBe('2027-01-06T10:00:00.000Z')
    expect(at('2027-01-06T08:00:00Z')).toBe('2027-01-06T09:00:00.000Z')
    expect(at('2027-01-06T18:00:00Z')).toBe('2027-01-07T09:00:00.000Z')
    expect(at('2027-01-09T10:00:00Z')).toBe('2027-01-11T09:00:00.000Z')
  })
})
