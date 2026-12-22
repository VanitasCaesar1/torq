// `torq sim open` and `torq sim share`, against a real gate with a slot that the test plays.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { realCliDeps } from '../src/cli'
import { saveHost } from '../src/sim/host/hosts'
import type { Session } from '../src/sim/host/protocol'
import { project, torq, world, type Ran, type World, forwards, keeperAt } from './host-cli-helpers'
import { fakeSlot, ordered, testGate, until, type FakeSlot, type TestGate } from './host-gate-fake'

let gate: TestGate
let slot: FakeSlot
let person: string
let p: Awaited<ReturnType<typeof project>>
let on: World

beforeEach(async () => {
  slot = fakeSlot()
  gate = await testGate({ slots: [slot] })
  person = await gate.token('person', 'owner')
  p = await project(gate)
  await saveHost(p.root, 'vps', { url: gate.url, token: person, tokenName: 'owner' })
  on = world()
})
afterEach(() => gate.stop())

const run = (argv: string[], env?: Record<string, string>): Promise<Ran> => torq(p.root, ['sim', ...argv], on, env)
const enter = (link: string) => {
  const { pathname, hash } = new URL(link)
  const body = JSON.stringify({ session: pathname.slice('/s/'.length), secret: hash.slice(1) })
  return gate.call('/v1/enter', null, { method: 'POST', body, headers: { origin: gate.url } })
}
const sessions = async () => (await (await gate.call('/v1/sessions', person)).json()) as Session[]
async function opened(token = person): Promise<string> {
  const { id } = (await gate.claim(token, { update: null })).session
  await ordered(slot)
  slot.send({ t: 'opened' })
  await gate.reaches(person, id, 'open')
  return id
}

describe('torq sim open', () => {
  test('gives the person who runs it control over a session, an agent’s too', async () => {
    const id = await opened(await gate.token('agent', 'ci'))
    const ran = await run(['open', id])
    expect(ran.code).toBe(0)
    expect(ran.out).toMatch(new RegExp(`^${gate.url}/s/${id}#p\\.[\\w-]{43}$`))
    expect(on.opened).toEqual([ran.out])
    expect((await enter(ran.out)).status).toBe(200)
    expect((await enter(ran.out)).status).toBe(401)
  })

  test('--print opens no browser, and a browser that does not open leaves the link', async () => {
    const id = await opened()
    const printed = await run(['open', `vps/${id}`, '--print'])
    expect(on.opened).toEqual([])
    expect(printed.err).toBe('The link works once, within 10 minutes')
    on.deps.open = () => Promise.reject(new Error('no browser'))
    const ran = await run(['open', id])
    expect(ran.code).toBe(0)
    expect(ran.err).toContain('No browser could be opened')
    expect((await enter(ran.out)).status).toBe(200)
  })

  test('--host starts a session without a check, and gives its link before the sim is ready', async () => {
    const running = run(['open', '--host', 'vps', '--build', 'simbuild'])
    await until(() => on.opened.length === 1)
    const [session] = await sessions()
    expect(session).toMatchObject({ kind: 'open', state: 'starting', update: null, app: { versionName: '2.4.0' } })
    expect((await enter(on.opened[0] as string)).status).toBe(200)
    await ordered(slot)
    expect(JSON.stringify(slot.order())).not.toContain('PRIVATE KEY')
    slot.send({ t: 'opened' })
    const ran = await running
    expect(ran.code).toBe(0)
    expect(ran.out).toBe(on.opened[0] as string)
    expect(ran.err).toContain(`vps/${session?.id} is open until`)
    expect((await gate.session(person, session?.id as string)).state).toBe('open')
  })

  test('--host exits 1 with the reason when the session ends first', async () => {
    const running = run(['open', '--host', 'vps', '--build', 'simbuild'])
    await ordered(slot)
    slot.send({ t: 'failed', message: 'The app did not start' })
    const ran = await running
    expect(ran.code).toBe(1)
    expect(ran.err).toContain('The app did not start')
  })

  test('Ctrl+C before it is open ends the session', async () => {
    const running = run(['open', '--host', 'vps', '--build', 'simbuild'])
    await until(() => on.opened.length === 1)
    on.interrupt()
    expect((await running).err).toContain('stopped, and ended vps/')
    expect((await sessions())[0]).toMatchObject({ state: 'ended', endedBy: 'stopped' })
  })

  test('is refused for an agent’s token before anything starts, and its open session stays', async () => {
    const agent = await gate.token('agent', 'ci')
    const mine = await opened(agent)
    await saveHost(p.root, 'vps', { url: gate.url, token: agent, tokenName: 'ci' })
    // A build that is not there: the refusal comes first.
    const ran = await run(['open', '--host', 'vps', '--build', 'nothing'])
    expect(ran.code).toBe(1)
    expect(ran.err).toContain(
      "is an agent's, and only a person gets a page with control. `torq sim check --host vps --keep` gives you a sim",
    )
    expect(on.opened).toEqual([])
    expect((await sessions()).map(({ id, state }) => [id, state])).toEqual([[mine, 'open']])
  })

  test('with a host that does not say the kind of the token, is refused once the session is there', async () => {
    await saveHost(p.root, 'vps', { url: gate.url, token: await gate.token('agent', 'ci'), tokenName: 'ci' })
    const real = globalThis.fetch
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const response = await real(input, init)
      if (!String(input).endsWith('/v1/host')) return response
      const { tokenKind: _, ...older } = (await response.json()) as Record<string, unknown>
      return Response.json(older)
    }) as typeof fetch
    try {
      const ran = await run(['open', '--host', 'vps', '--build', 'simbuild'])
      expect(ran.err).toContain('`torq sim share vps/')
    } finally {
      globalThis.fetch = real
    }
    expect((await sessions()).filter(({ state }) => state !== 'ended')).toEqual([])
  })

  test('says what does not go together', async () => {
    expect((await run(['open'])).err).toContain('say which sim')
    expect((await run(['open', 'vps/7f3k', '--host', 'vps'])).err).toContain('say which sim')
    expect((await run(['open', 'vps/7f3k', '--build', 'simbuild'])).err).toContain('--build goes with --host')
    expect((await run(['open', 'vps/7f3k'], { GITHUB_ACTIONS: 'true' })).err).toContain('GitHub Actions')
    expect((await run(['open', 'vps/aaaa'])).code).toBe(1)
  })

  test('on an SSH host, the page uses the tunnel that stays', async () => {
    const id = await opened()
    const port = Number(new URL(gate.url).port)
    let keepers = 0
    on.deps.tunnel = {
      ...realCliDeps.simHost.tunnel,
      ssh: (argv) => {
        const stop = forwards(argv, port)
        return { pid: 4242, exited: new Promise<number>(() => {}), kill: stop }
      },
      keeper: (file) => {
        keeperAt(file, port)
        return { pid: 4343, unref: () => void keepers++ }
      },
      processStart: async () => 'then',
      kill: () => {},
    }
    await saveHost(p.root, 'vps', { ssh: 'me@vps', dir: 'torq-sim', token: person, tokenName: null })
    const ran = await run(['open', id])
    expect(ran.code).toBe(0)
    expect(keepers).toBe(1)
    expect((await enter(ran.out)).status).toBe(200)
    expect((await run(['open', id, '--print'])).err).toBe(
      'The link works once, within 10 minutes, on this computer only',
    )
    expect((await run(['share', `vps/${id}`])).err).toContain('vps has no address that others can open')
    // Another host saved by its address may be the same server.
    await saveHost(p.root, 'web', { url: gate.url, token: person, tokenName: null })
    expect((await run(['share', `vps/${id}`])).err).toContain(
      `vps is reached over SSH, so nobody else can open a link of it. If web is the same server, share it as \`web/${id}\``,
    )
  })
})

describe('torq sim share', () => {
  test('prints a link that only watches, for as long as --for says, until --revoke', async () => {
    const id = await opened()
    const ran = await run(['share', id])
    expect(ran.out).toMatch(new RegExp(`^${gate.url}/s/${id}#w\\.[\\w-]{43}$`))
    expect((await enter(ran.out)).status).toBe(200)
    expect(ran.err).toContain('can watch the sim until the session ends.')
    const limited = await run(['share', id, '--for', '2h'])
    expect(limited.err).toContain('can watch the sim for 2h, or until the session ends if that is sooner.')
    const short = limited.out
    gate.advance(29 * 60_000)
    expect((await enter(short)).status).toBe(200)
    expect((await run(['share', id, '--revoke'])).out).toBe(`Nobody can watch vps/${id} by link any more`)
    for (const link of [ran.out, short]) expect((await enter(link)).status).toBe(401)
  })

  test('takes a time of a day at most', async () => {
    for (const time of ['0', '10', '25h', '1d', '1441m'])
      expect((await run(['share', '7f3k', '--for', time])).err).toContain('--for takes a time')
    expect((await run(['share', '7f3k', '--for', '5m', '--revoke'])).err).toContain('not both')
  })
})
