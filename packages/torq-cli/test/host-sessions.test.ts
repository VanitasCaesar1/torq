import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { gateSettings } from '../src/sim/host/gate/main'
import type { ErrorBody, HostInfo, Session, Started } from '../src/sim/host/protocol'
import type { SimResult } from '../src/sim/types'
import {
  fakeSlot,
  hashOf,
  ordered,
  rawRequest,
  sampleFiles,
  sampleOrder,
  sampleResult,
  settle,
  testGate,
  until,
  type FakeSlot,
  type TestGate,
} from './host-gate-fake'

const MINUTE = 60_000
const open: TestGate[] = []
afterEach(async () => {
  for (const gate of open.splice(0)) await gate.stop()
})

async function start(options: Parameters<typeof testGate>[0] = {}) {
  const gate = await testGate(options)
  open.push(gate)
  const person = await gate.token('person', 'owner')
  return { gate, person, slot: gate.slots[0] as FakeSlot }
}

const refusal = async (answer: Response) => ({ status: answer.status, ...((await answer.json()) as ErrorBody).error })

const host = async (gate: TestGate, token: string) => (await (await gate.call('/v1/host', token)).json()) as HostInfo

const slotState = (gate: TestGate, token: string, state: string) =>
  until(async () => {
    const [slot] = (await host(gate, token)).slots
    return slot?.state === state ? slot : null
  }, `the slot to be ${state}`)

describe('a claim', () => {
  test('gets a ready slot, which is sent every file and then the order', async () => {
    const { gate, person, slot } = await start()
    const { session, replaced } = await gate.claim(person)
    expect(replaced).toBeNull()
    expect(session).toMatchObject({
      host: 'vps',
      kind: 'check',
      state: 'starting',
      slot: 'sim-1',
      app: { applicationId: 'com.example.beagle', name: 'Beagle', versionName: '1.0', framework: 'NitroUI 0.7' },
      update: { releaseId: '0193f000-0000-7000-8000-000000000001', commit: 'abc123', subject: 'A change' },
      startedBy: 'owner',
      watchers: 0,
      result: null,
      endedBy: null,
    })
    expect(session.id).toMatch(/^[23456789abcdefghjkmnpqrstuvwxyz]{4}$/)
    expect(session.endsAt).toBe(new Date(gate.now() + 120 * MINUTE).toISOString())
    const order = await ordered(slot)
    const files = sampleFiles()
    expect([...slot.files.keys()].sort()).toEqual(Object.values(files).map(hashOf).sort())
    expect(order.build.apk).toBe(hashOf(files.apk))
    expect((await gate.reaches(person, session.id, 'checking')).android).toBe('15')
  })

  test('waits for a slot that is booting, and sends it nothing until it is ready', async () => {
    const { gate, person, slot } = await start({ slots: [fakeSlot('sim-1', 'booting')] })
    const { session } = await gate.claim(person)
    await settle()
    expect(slot.files.size).toBe(0)
    expect((await gate.session(person, session.id)).state).toBe('starting')
    // Nobody else gets the slot it waits for.
    expect((await gate.order(person)).status).toBe(409)
    // A connection that closes before the first file leaves it starting.
    slot.restart('booting')
    await until(() => slot.connected())
    await settle()
    expect((await gate.session(person, session.id)).state).toBe('starting')
    slot.say('ready')
    await ordered(slot)
    await gate.reaches(person, session.id, 'checking')
  })

  test('is refused with 409 busy and the time the slot is free', async () => {
    const { gate, person } = await start()
    const other = await gate.token('agent')
    const { session } = await gate.claim(person)
    const answer = await refusal(await gate.order(other))
    expect(answer).toMatchObject({ status: 409, code: 'busy', freeAt: session.endsAt })
    // The same token's session is not open, so it does not make room either.
    expect((await refusal(await gate.order(person))).code).toBe('busy')
  })

  test('makes room when the same token has an open session, and only after every other check', async () => {
    const { gate, person, slot } = await start()
    const agent = await gate.token('agent')
    const first = (await gate.claim(person, { keep: true })).session
    await ordered(slot)
    slot.send({ t: 'result', result: sampleResult(), crash: null })
    slot.send({ t: 'opened' })
    await gate.reaches(person, first.id, 'open')
    // Another token's, and an order that is refused, end nothing.
    expect((await gate.order(agent)).status).toBe(409)
    gate.freeBytes(1024 ** 3)
    expect((await gate.order(person)).status).toBe(507)
    gate.freeBytes(100 * 1024 ** 3)
    expect((await gate.session(person, first.id)).state).toBe('open')

    const second = await gate.claim(person)
    expect(second.replaced).toBe(first.id)
    const ended = await gate.reaches(person, first.id, 'ended')
    expect(ended.endedBy).toBe('replaced')
    expect(ended.result?.result).toBe('healthy')
    // The used start gets no second session: the next one waits for the slot to start again.
    await until(() => slot.ends() === 1)
    await settle()
    expect((await gate.session(person, second.session.id)).state).toBe('starting')
    slot.restart()
    await ordered(slot)
    await gate.reaches(person, second.session.id, 'checking')
  })

  test('is refused with 503 no_sim and the reason when the slot is off', async () => {
    const { gate, person } = await start({ slots: [fakeSlot('sim-1', 'no_sdk')] })
    await slotState(gate, person, 'off')
    expect(await refusal(await gate.order(person))).toMatchObject({ status: 503, code: 'no_sim', reason: 'no_sdk' })
  })

  test('is refused with 507 disk_full below 2 GB free', async () => {
    const { gate, person } = await start()
    // Its files are there already, so only the disk is in the way.
    for (const bytes of Object.values(sampleFiles())) await gate.upload(person, bytes)
    gate.freeBytes(2 * 1024 ** 3 - 1)
    expect(await refusal(await gate.order(person))).toMatchObject({ status: 507, code: 'disk_full' })
    const { asset } = sampleFiles()
    expect(await refusal(await gate.upload(person, asset))).toMatchObject({ status: 507, code: 'disk_full' })
    gate.freeBytes(2 * 1024 ** 3)
    expect((await gate.order(person)).status).toBe(201)
  })

  test('takes only an order whose files this token stored, with their sizes, within the limits', async () => {
    const { gate, person } = await start({ gate: { limits: { packageBytes: 30, apkBytes: 20 } } })
    const agent = await gate.token('agent')
    const files = sampleFiles()
    const send = async (token: string, order = sampleOrder(files)) =>
      refusal(await gate.call('/v1/sessions', token, { method: 'POST', body: JSON.stringify(order) }))
    for (const bytes of Object.values(files)) await gate.upload(person, bytes)
    expect(await send(agent)).toMatchObject({ status: 400, code: 'missing_files' })
    const wrongSize = sampleOrder(files)
    ;(wrongSize.update?.assets?.[0] as { size: number }).size = 1
    expect(await send(person, wrongSize)).toMatchObject({ status: 400, code: 'missing_files' })
    const large = new Uint8Array(19).fill(1)
    await gate.upload(person, large)
    const heavy = sampleOrder(files)
    ;(heavy.update as { bundle: string }).bundle = hashOf(large)
    ;(heavy.update?.assets as unknown[]).push({ path: 'b.png', sha256: hashOf(large), size: 19, from: 'update' })
    expect(await send(person, heavy)).toMatchObject({ status: 413, code: 'too_large' })
    expect(await send(person, { ...sampleOrder(files), v: 2 } as never)).toMatchObject({
      status: 400,
      code: 'bad_request',
    })
    expect(await (await gate.call('/v1/sessions', person)).json()).toEqual([])
  })

  test('is one for two that come at once', async () => {
    const { gate, person } = await start()
    const agent = await gate.token('agent')
    const answers = await Promise.all([gate.order(person), gate.order(agent)])
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409])
  })
})

describe('a session', () => {
  test('with a check ends as finished when the result comes, with the files written first', async () => {
    const { gate, person, slot } = await start()
    const { session } = await gate.claim(person)
    await ordered(slot)
    slot.send({ t: 'step', at: 5, what: 'Installed the sim build', detail: '1.0 (1)' })
    slot.shot('baseline')
    slot.send({ t: 'log', lines: ['12-22 10:00:00.000 1 1 I ReactNativeJS: hello'] })
    slot.send({ t: 'result', result: sampleResult({ files: ['../../gate.db'] }), crash: 'java.lang.Crash' })
    const ended = await gate.reaches(person, session.id, 'ended')
    expect(ended.endedBy).toBe('finished')
    expect(ended.endsAt).toBeNull()
    const result = ended.result as SimResult
    expect(result).toMatchObject({ id: session.id, session: { host: 'vps', id: session.id, watchUrl: null } })
    expect(result.files).toEqual([
      'shots/baseline.png',
      'app.log',
      'result.json',
      'report.html',
      'summary.md',
      'crash.txt',
    ])
    const folder = join(gate.dataDir, 'evidence', session.id)
    expect(readdirSync(folder).sort()).toEqual([
      'app.log',
      'check',
      'crash.txt',
      'session',
      'session.json',
      'tape.jsonl',
    ])
    expect(await Bun.file(join(folder, 'check', 'result.json')).json()).toEqual(result)
    expect(await Bun.file(join(folder, 'check', 'report.html')).text()).toContain('data:image/png;base64,')
    await until(() => slot.ends() === 1)
  })

  test('with --keep stays open with its result, and a slot that dies then does not change it', async () => {
    const { gate, person, slot } = await start()
    const { session } = await gate.claim(person, { keep: true })
    await ordered(slot)
    slot.send({ t: 'result', result: sampleResult(), crash: null })
    slot.send({ t: 'opened' })
    expect((await gate.reaches(person, session.id, 'open')).result?.result).toBe('healthy')
    slot.restart('booting')
    const ended = await gate.reaches(person, session.id, 'ended')
    expect(ended).toMatchObject({ endedBy: 'slot_died' })
    expect(ended.result?.result).toBe('healthy')
  })

  test('with --keep ends as finished when its sim died', async () => {
    const { gate, person, slot } = await start()
    const { session } = await gate.claim(person, { keep: true })
    await ordered(slot)
    const died = sampleResult({ result: 'inconclusive', exitCode: 3, reason: 'sim_died' })
    slot.send({ t: 'result', result: died, crash: null })
    const ended = await gate.reaches(person, session.id, 'ended')
    expect(ended).toMatchObject({ endedBy: 'finished', result: { reason: 'sim_died' } })
  })

  test('keeps what the order says about a result, whatever the slot says', async () => {
    const { gate, person, slot } = await start()
    const { session } = await gate.claim(person)
    await ordered(slot)
    const other = '9'.repeat(64)
    const { update, build } = sampleResult()
    slot.send({
      t: 'result',
      result: sampleResult({
        appId: 'other',
        nativeCode: 'same',
        update: { ...update, codeSha256: other },
        build: { ...build, apkSha256: other },
      }),
      crash: null,
    })
    const { result } = await gate.reaches(person, session.id, 'ended')
    const order = sampleOrder(sampleFiles())
    expect(result).toMatchObject({
      appId: 'beagle',
      nativeCode: 'unknown',
      update: { commit: 'abc123', codeSha256: order.update?.codeSha256, assetsSha256: order.update?.assetsSha256 },
      build: { apkSha256: order.build.apkSha256 },
    })
  })

  test('keeps its start order only until it has ended', async () => {
    const { gate, person } = await start()
    const { session } = await gate.claim(person)
    await gate.call(`/v1/sessions/${session.id}`, person, { method: 'DELETE' })
    const db = new Database(join(gate.dataDir, 'gate.db'), { readonly: true })
    expect(db.query('SELECT start_order FROM sessions').all()).toEqual([{ start_order: '' }])
    db.close()
  })

  test('without an update opens when the slot says the app is open', async () => {
    const { gate, person, slot } = await start()
    const { session } = await gate.claim(person, { update: null })
    expect(session.kind).toBe('open')
    await ordered(slot)
    slot.send({ t: 'opened' })
    await gate.reaches(person, session.id, 'open')
    const ended = (await (
      await gate.call(`/v1/sessions/${session.id}`, person, { method: 'DELETE' })
    ).json()) as Session
    expect(ended).toMatchObject({ state: 'ended', endedBy: 'stopped', result: null })
  })

  test('stopped before it has a result gets an inconclusive one with the steps received', async () => {
    const { gate, person, slot } = await start()
    const { session } = await gate.claim(person)
    await ordered(slot)
    slot.send({ t: 'step', at: 5, what: 'Installed the sim build', detail: null })
    await gate.reaches(person, session.id, 'checking')
    await until(async () => existsSync(join(gate.dataDir, 'evidence', session.id, 'tape.jsonl')))
    const answer = await gate.call(`/v1/sessions/${session.id}`, person, { method: 'DELETE' })
    const ended = (await answer.json()) as Session
    expect(ended.endedBy).toBe('stopped')
    expect(ended.result).toMatchObject({
      id: session.id,
      result: 'inconclusive',
      reason: 'stopped',
      exitCode: 3,
      sim: null,
      attempts: [],
      extras: [],
      files: [],
      timings: { bootMs: null, firstContactMs: null, downloadMs: null, healthyMs: null },
      steps: [{ at: 5, what: 'Installed the sim build', detail: null }],
      update: { commit: 'abc123', dirty: false, codeSha256: '3'.repeat(64) },
      build: { codeSha256: '5'.repeat(64), versionName: '1.0' },
      session: { host: 'vps', id: session.id, watchUrl: null },
    })
    expect(existsSync(join(gate.dataDir, 'evidence', session.id, 'check', 'result.json'))).toBe(true)
  })

  test('fails with the slot’s message, masked, and without a result', async () => {
    const { gate, person, slot } = await start()
    const { session } = await gate.claim(person)
    await ordered(slot)
    slot.send({ t: 'failed', message: `No screen to open, Bearer abcdefghijklmnop ${slot.secret}` })
    const ended = await gate.reaches(person, session.id, 'ended')
    expect(ended).toMatchObject({ endedBy: 'failed', result: null, message: 'No screen to open, Bearer *** ***' })
  })

  test('fails when the slot takes no file or no order', async () => {
    for (const what of ['files', 'start'] as const) {
      const { gate, person, slot } = await start()
      slot.refuse[what] = true
      const { session } = await gate.claim(person)
      expect((await gate.reaches(person, session.id, 'ended')).endedBy).toBe('failed')
    }
  })

  test('does not follow a slot that sends it to another address', async () => {
    let asked = 0
    const inside = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => (asked++, new Response(null, { status: 204 })),
    })
    try {
      const { gate, person, slot } = await start()
      slot.refuse.redirect = inside.url.href
      const { session } = await gate.claim(person)
      expect((await gate.reaches(person, session.id, 'ended')).endedBy).toBe('slot_died')
      expect(asked).toBe(0)
    } finally {
      await inside.stop(true)
    }
  })

  test('ends as slot_died when the connection closes after the first file', async () => {
    const { gate, person, slot } = await start()
    const { session } = await gate.claim(person)
    await ordered(slot)
    slot.away()
    const ended = await gate.reaches(person, session.id, 'ended')
    expect(ended).toMatchObject({ endedBy: 'slot_died' })
    expect(ended.result).toMatchObject({ result: 'inconclusive', reason: 'sim_died' })
  })

  test('ends as not_started after 10 minutes of starting', async () => {
    const { gate, person, slot } = await start({ slots: [fakeSlot('sim-1', 'booting')] })
    const { session } = await gate.claim(person)
    gate.advance(10 * MINUTE - 1)
    await settle()
    expect((await gate.session(person, session.id)).state).toBe('starting')
    gate.advance(1)
    const ended = await gate.reaches(person, session.id, 'ended')
    expect(ended).toMatchObject({ endedBy: 'not_started' })
    expect(ended.result).toMatchObject({ result: 'inconclusive', reason: 'sim_died' })
    expect(slot.ends()).toBe(0)
  })

  test('ends as not_started when the slot turns off while it waits', async () => {
    const { gate, person, slot } = await start({ slots: [fakeSlot('sim-1', 'booting')] })
    const { session } = await gate.claim(person)
    slot.away()
    await slotState(gate, person, 'busy')
    await settle()
    gate.advance(3 * MINUTE)
    expect((await gate.reaches(person, session.id, 'ended')).endedBy).toBe('not_started')
  })

  test('ends as too_long, open or not', async () => {
    const { gate, person, slot } = await start({ gate: { maxMinutes: 5 } })
    const { session } = await gate.claim(person, { keep: true })
    await ordered(slot)
    await gate.reaches(person, session.id, 'checking')
    gate.advance(5 * MINUTE)
    const ended = await gate.reaches(person, session.id, 'ended')
    expect(ended).toMatchObject({ endedBy: 'too_long' })
    expect(ended.result).toMatchObject({ result: 'inconclusive', reason: 'stopped' })
  })

  test('ends as idle only when open, with no viewer and no request about it', async () => {
    const { gate, person, slot } = await start({ gate: { maxMinutes: 1000 } })
    const { session } = await gate.claim(person, { keep: true })
    await ordered(slot)
    await gate.reaches(person, session.id, 'checking')
    gate.advance(60 * MINUTE)
    slot.send({ t: 'result', result: sampleResult(), crash: null })
    slot.send({ t: 'opened' })
    const opened = await gate.reaches(person, session.id, 'open')
    expect(opened.endsAt).toBe(new Date(gate.now() + 30 * MINUTE).toISOString())

    // A request puts it off.
    gate.advance(29 * MINUTE)
    await gate.session(person, session.id)
    gate.advance(29 * MINUTE)
    await settle()
    // A viewer puts it off for as long as it stays.
    const viewer = gate.live(person, session.id)
    await until(() => viewer.messages.length > 0)
    gate.advance(2 * MINUTE)
    await settle()
    expect(viewer.closed()).toBeNull()
    viewer.close()
    await settle()
    gate.advance(30 * MINUTE)
    await settle()
    const ended = await gate.session(person, session.id)
    expect(ended).toMatchObject({ state: 'ended', endedBy: 'idle' })
    expect(ended.result?.result).toBe('healthy')
  })

  test('ends as revoked when its token is revoked, and runs out when the token only expired', async () => {
    const { gate, person, slot } = await start()
    const { out } = await gate.command(['--kind', 'agent', '--name', 'ci', '--expires', '1'])
    const agent = (out as { token: string }).token
    const { session } = await gate.claim(agent)
    await ordered(slot)
    await gate.command(['--revoke', 'ci'])
    const ended = await gate.reaches(person, session.id, 'ended')
    expect(ended).toMatchObject({ endedBy: 'revoked' })
    expect(ended.result).toMatchObject({ reason: 'stopped' })
    expect((await gate.call('/v1/sessions', agent)).status).toBe(401)
  })

  test('outlives a token that expired', async () => {
    const { gate, person, slot } = await start({ gate: { maxMinutes: 100_000 } })
    const { out } = await gate.command(['--kind', 'agent', '--expires', '1'])
    const { session } = await gate.claim((out as { token: string }).token)
    await ordered(slot)
    // The token's time is the real one, which the test's clock is far from.
    gate.advance(Date.now() + 2 * 24 * 60 * MINUTE - gate.now())
    await settle()
    const found = await gate.session(person, session.id)
    expect(found.endedBy === null || found.endedBy === 'too_long').toBe(true)
  })
})

describe('a slot', () => {
  test('is off with no_answer after 3 minutes without a connection, and booting before', async () => {
    const { gate, person, slot } = await start()
    await slotState(gate, person, 'ready')
    slot.away()
    await slotState(gate, person, 'booting')
    gate.advance(3 * MINUTE - 1)
    await settle()
    await slotState(gate, person, 'booting')
    gate.advance(1)
    expect((await slotState(gate, person, 'off')).reason).toBe('no_answer')
    slot.back()
    await slotState(gate, person, 'ready')
  })

  const nextStart = async (slot: FakeSlot, state: 'booting' | 'ready') => {
    slot.restart(state)
    await until(() => slot.connected())
    await settle()
  }

  test('is broken after four starts that ended by themselves, until one gets to ready', async () => {
    const { gate, person, slot } = await start({ slots: [fakeSlot('sim-1', 'booting')] })
    await until(() => slot.connected())
    await settle()
    for (let ended = 0; ended < 3; ended++) await nextStart(slot, 'booting')
    await slotState(gate, person, 'booting')
    await nextStart(slot, 'booting')
    const broken = await slotState(gate, person, 'off')
    expect(broken).toMatchObject({ reason: 'broken', lines: ['a line of sim-1'] })
    slot.say('ready')
    await slotState(gate, person, 'ready')
  })

  test('counts no start that had got to ready, or that the gate ended', async () => {
    const { gate, person, slot } = await start()
    for (let round = 0; round < 5; round++) {
      await slotState(gate, person, 'ready')
      const { session } = await gate.claim(person)
      await ordered(slot)
      await gate.call(`/v1/sessions/${session.id}`, person, { method: 'DELETE' })
      await until(() => slot.ends() === round + 1)
      await nextStart(slot, 'booting')
      slot.say('ready')
    }
    await slotState(gate, person, 'ready')
  })

  test('with a used boot id never gets a second session, also after the gate restarts', async () => {
    const { gate, person, slot } = await start()
    const { session } = await gate.claim(person)
    await ordered(slot)
    await gate.call(`/v1/sessions/${session.id}?evidence=1`, person, { method: 'DELETE' })
    await gate.restart()
    await slotState(gate, person, 'booting')
    const next = (await gate.claim(person)).session
    await settle()
    expect((await gate.session(person, next.id)).state).toBe('starting')
    slot.restart()
    await gate.reaches(person, next.id, 'checking')
  })

  test('that is used and does not go is told again and its connection closed', async () => {
    const { gate, person, slot } = await start()
    const { session } = await gate.claim(person)
    await ordered(slot)
    await gate.call(`/v1/sessions/${session.id}`, person, { method: 'DELETE' })
    await until(() => slot.ends() === 1)
    await settle()
    gate.advance(10_000)
    await until(() => slot.ends() === 2)
  })

  test('that is used and does not go is told again while the next session waits for it', async () => {
    const { gate, person, slot } = await start()
    const first = (await gate.claim(person, { keep: true })).session
    await ordered(slot)
    slot.send({ t: 'result', result: sampleResult(), crash: null })
    slot.send({ t: 'opened' })
    await gate.reaches(person, first.id, 'open')
    await gate.claim(person)
    await until(() => slot.ends() === 1)
    await settle()
    gate.advance(10_000)
    await until(() => slot.ends() === 2)
  })

  test('that says hello with another boot on the same connection loses the session', async () => {
    const { gate, person, slot } = await start()
    const { session } = await gate.claim(person)
    await ordered(slot)
    slot.send({
      t: 'hello',
      protocol: 1,
      version: '0',
      boot: 'another-boot-00000000',
      android: null,
      state: 'ready',
      lines: [],
    })
    expect((await gate.reaches(person, session.id, 'ended')).endedBy).toBe('slot_died')
  })
})

describe('a gate that restarts', () => {
  test('ends what was not finished, with a result for a check, and drops half an upload', async () => {
    const { gate, person, slot } = await start()
    const { session } = await gate.claim(person)
    await ordered(slot)
    slot.send({ t: 'step', at: 5, what: 'Installed the sim build', detail: '1.0 (1)' })
    await gate.reaches(person, session.id, 'checking')
    await settle()
    await Bun.write(join(gate.dataDir, 'files', 'tmp', 'half'), 'half')
    await gate.restart()
    expect(existsSync(join(gate.dataDir, 'files', 'tmp', 'half'))).toBe(false)
    const ended = await gate.session(person, session.id)
    expect(ended).toMatchObject({ state: 'ended', endedBy: 'gate_restarted', android: '15' })
    expect(ended.result).toMatchObject({ result: 'inconclusive', reason: 'sim_died' })
    expect(ended.result?.steps).toEqual([{ at: 0, what: 'Installed the sim build: 1.0 (1)', detail: null }])
    // A slot had it, so its reports are written.
    expect(existsSync(join(gate.dataDir, 'evidence', session.id, 'session', 'report.html'))).toBe(true)
    expect(existsSync(join(gate.dataDir, 'evidence', session.id, 'check', 'report.html'))).toBe(true)
  })

  test('keeps the result of an open session', async () => {
    const { gate, person, slot } = await start()
    const { session } = await gate.claim(person, { keep: true })
    await ordered(slot)
    slot.send({ t: 'result', result: sampleResult(), crash: null })
    slot.send({ t: 'opened' })
    await gate.reaches(person, session.id, 'open')
    await gate.restart()
    const ended = await gate.session(person, session.id)
    expect(ended).toMatchObject({ endedBy: 'gate_restarted' })
    expect(ended.result?.result).toBe('healthy')
  })
})

test('the list has the newest first, and an agent’s only its own', async () => {
  const { gate, person, slot } = await start()
  const agent = await gate.token('agent')
  const list = async (token: string) =>
    ((await (await gate.call('/v1/sessions', token)).json()) as Session[]).map((session) => session.id)
  const first = (await gate.claim(agent)).session.id
  await ordered(slot)
  await gate.call(`/v1/sessions/${first}`, person, { method: 'DELETE' })
  gate.advance(1000)
  const second = ((await (await gate.order(person)).json()) as Started).session.id
  expect(await list(person)).toEqual([second, first])
  expect(await list(agent)).toEqual([first])
})

test('the settings of the gate’s container are read by name, and a secret is never repeated', () => {
  const env = { SIM_NAME: 'vps', SIM_SLOTS: 'sim-1,sim-2', SIM_SECRET_1: 'a'.repeat(43), SIM_SECRET_2: 'b'.repeat(43) }
  expect(gateSettings(env)).toMatchObject({
    dataDir: '/gate',
    hostname: '0.0.0.0',
    port: 7788,
    name: 'vps',
    origin: null,
    slots: [
      { name: 'sim-1', url: 'http://sim-1:7789', secret: 'a'.repeat(43) },
      { name: 'sim-2', url: 'http://sim-2:7789', secret: 'b'.repeat(43) },
    ],
    idleMinutes: 30,
    maxMinutes: 120,
    keepDays: 7,
    keepBytes: 10 * 1024 ** 3,
  })
  expect(gateSettings({ ...env, SIM_ORIGIN: 'https://sims.example.com/', SIM_KEEP_GB: '2' })).toMatchObject({
    origin: 'https://sims.example.com',
    keepBytes: 2 * 1024 ** 3,
  })
  for (const [name, value] of [
    ['SIM_NAME', undefined],
    ['SIM_SLOTS', 'sim 1'],
    ['SIM_SECRET_2', undefined],
    ['SIM_SECRET_2', 'short'],
    ['SIM_ORIGIN', 'https://sims.example.com/path'],
    ['SIM_IDLE_MINUTES', 'soon'],
    ['SIM_MAX_MINUTES', '0'],
  ] as const) {
    const problem = (() => {
      try {
        gateSettings({ ...env, [name]: value })
        return ''
      } catch (error) {
        return (error as Error).message
      }
    })()
    expect(problem).toContain(name)
    if (value !== undefined && name === 'SIM_SECRET_2') expect(problem).not.toContain(value)
  }
})

describe('a body that is not a file', () => {
  test('to enter is refused as soon as it says, or shows, that it is over 1 KB', async () => {
    const { gate } = await start()
    const announced = await rawRequest(gate.url, '/v1/enter', { 'content-length': '2000' }, '')
    expect(await announced.status()).toBe(413)
    announced.close()
    const chunk = `${(1100).toString(16)}\r\n${'a'.repeat(1100)}\r\n`
    const chunked = await rawRequest(gate.url, '/v1/enter', { 'transfer-encoding': 'chunked' }, chunk)
    expect(await chunked.status()).toBe(413)
    chunked.close()
  })

  test('is read for 8 requests of a token at once, and a ninth is told to try again', async () => {
    const { gate, person } = await start()
    const other = await gate.token('person', 'other')
    const { session } = await gate.claim(person)
    const headers = { authorization: `Bearer ${person}`, 'content-length': '2' }
    const held = await Promise.all(Array.from({ length: 8 }, () => rawRequest(gate.url, '/v1/sessions', headers, '{')))
    await settle()
    const post = (token: string) => gate.call('/v1/sessions', token, { method: 'POST', body: '{}' })
    expect(await refusal(await post(person))).toMatchObject({ status: 429, code: 'too_many' })
    // A link's order is one of them.
    const link = await gate.call(`/v1/sessions/${session.id}/links`, person, { method: 'POST', body: '{}' })
    expect(await refusal(link)).toMatchObject({ status: 429, code: 'too_many' })
    expect((await post(other)).status).toBe(400)
    for (const one of held) one.send('}')
    expect(await Promise.all(held.map((one) => one.status()))).toEqual(Array(8).fill(400))
    expect((await post(person)).status).toBe(400)
    for (const one of held) one.close()
  })

  test('is taken for 8 uploads of a token at once, and a ninth is told to try again', async () => {
    const { gate, person } = await start()
    const agent = await gate.token('agent')
    const headers = { authorization: `Bearer ${agent}`, 'content-length': '2' }
    const address = (digit: number) => `/v1/files/${String(digit).repeat(64)}`
    const held = await Promise.all(
      Array.from({ length: 8 }, (_, digit) => rawRequest(gate.url, address(digit), headers, 'a', 'PUT')),
    )
    await settle()
    const put = (token: string) => gate.call(address(9), token, { method: 'PUT', body: 'ab' })
    expect(await refusal(await put(agent))).toMatchObject({ status: 429, code: 'too_many' })
    // Another token's are its own, and this one's other bodies are counted apart.
    expect((await put(person)).status).toBe(400)
    expect((await gate.call('/v1/sessions', agent, { method: 'POST', body: '{}' })).status).toBe(400)
    for (const one of held) one.send('b')
    expect(await Promise.all(held.map((one) => one.status()))).toEqual(Array(8).fill(400))
    expect((await put(agent)).status).toBe(400)
    for (const one of held) one.close()
  })
})

describe('an agent that starts and stops in a loop', () => {
  test('leaves only session.json of a session that no slot took', async () => {
    const { gate, person } = await start({ slots: [fakeSlot('sim-1', 'booting')] })
    const { session } = await gate.claim(person)
    await gate.call(`/v1/sessions/${session.id}`, person, { method: 'DELETE' })
    const folder = join(gate.dataDir, 'evidence', session.id)
    const left = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((name) => name.includes('.'))
    expect(left).toEqual(['session.json'])
    // A command that waits for the check still hears how it ended.
    expect((await gate.session(person, session.id)).result?.result).toBe('inconclusive')
    // Said, so that the live page offers none.
    expect((await gate.session(person, session.id)).report).toBe(false)
    const report = await gate.call(`/v1/sessions/${session.id}/report`, person, { method: 'POST' })
    expect(await refusal(report)).toMatchObject({ status: 404, message: 'This session has no report' })
  })

  test('starts 30 sessions in an hour at most, also over a restart of the gate', async () => {
    const { gate, person } = await start({ slots: [fakeSlot('sim-1', 'booting')] })
    const agent = await gate.token('agent')
    const round = async (token: string): Promise<void> => {
      const { session } = await gate.claim(token, { update: null })
      await gate.call(`/v1/sessions/${session.id}`, token, { method: 'DELETE' })
    }
    for (let done = 0; done < 30; done++) await round(agent)
    await gate.restart()
    gate.advance(50 * MINUTE)
    expect(await refusal(await gate.order(agent, { update: null }))).toMatchObject({
      status: 429,
      code: 'too_many',
      message: 'An agent token starts at most 30 sessions in an hour. Try again in 10 min',
    })
    // A person's token has no such limit.
    for (let done = 0; done < 31; done++) await round(person)
    gate.advance(10 * MINUTE)
    await round(agent)
  })
})

test('a busy host says when the other session ends at the latest, not when it would end unused', async () => {
  const { gate, person, slot } = await start()
  const agent = await gate.token('agent')
  const { session } = await gate.claim(person, { update: null })
  await ordered(slot)
  slot.send({ t: 'opened' })
  const opened = await gate.reaches(person, session.id, 'open')
  expect(opened.endsAt).toBe(new Date(gate.now() + 30 * MINUTE).toISOString())
  expect(await refusal(await gate.order(agent))).toMatchObject({
    code: 'busy',
    freeAt: new Date(gate.now() + 120 * MINUTE).toISOString(),
  })
})

test('the host says which kind of token asked', async () => {
  const { gate, person } = await start()
  expect((await host(gate, person)).tokenKind).toBe('person')
  expect((await host(gate, await gate.token('agent'))).tokenKind).toBe('agent')
})
