import { canonicalManifest, inRollout, sha256Hex, type DashBinariesResponse, type Manifest } from 'torq-protocol'
import { env } from './target'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LAUNCH_BODY_MAX_BYTES, NEWER_CANDIDATES_SQL, handleLaunch } from '../src/launch'
import {
  FRAMEWORK,
  admin,
  call,
  daysAgo,
  event,
  freshApp,
  freshIp,
  insightRows,
  launch,
  launchBody,
  patchRelease,
  postRelease,
  publish,
  uuidv4,
  uuidv7,
} from './helpers'
import { binaryRow, newestSeq, register, registerBody } from './binary-helpers'
import { adminHeaders, consoleCall } from './console-helpers'
import { certify, check, newReleaseKey, newServerKey, putStatement, v2Body, withKeys } from './server-key-helpers'

describe('the body cap', () => {
  const post = (body: BodyInit, headers: Record<string, string> = {}) =>
    call('/v1/launch', {
      method: 'POST',
      headers: { 'cf-connecting-ip': freshIp(), ...headers },
      body,
      duplex: 'half',
    } as RequestInit)

  it('refuses a body over 256 KiB with 413, and takes a full one', async () => {
    const over = await post(`{"pad":"${'a'.repeat(LAUNCH_BODY_MAX_BYTES)}"}`)
    expect(over.status).toBe(413)
    expect(((await over.json()) as { error: string }).error).toBe('payload_too_large')
    const app = freshApp()
    const { status } = await launch({ appId: app })
    expect(status).toBe(200)
  })

  it('stops reading a chunked body at the cap', async () => {
    const chunk = new TextEncoder().encode('a'.repeat(64 * 1024))
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.byteLength
        controller.enqueue(chunk)
        if (sent > 64 * LAUNCH_BODY_MAX_BYTES) controller.close()
      },
    })
    expect((await post(body)).status).toBe(413)
    expect(sent).toBeLessThan(64 * LAUNCH_BODY_MAX_BYTES)
  })

  it('refuses a declared length over the cap before reading', async () => {
    const response = await post('{}', { 'content-length': String(LAUNCH_BODY_MAX_BYTES + 1) })
    expect(response.status).toBe(413)
  })
})

describe('the notification hook', () => {
  it('is told of each launch that is answered 200, and a hook that throws changes nothing', async () => {
    const app = freshApp()
    const seen: string[] = []
    const answer = async (hook: ((launch: { installId: string }) => void) | undefined) => {
      const installId = uuidv4()
      const response = await handleLaunch(
        { ...env, NOTIFY_LAUNCH: hook } as never,
        new Request('https://torq.test/v1/launch', {
          method: 'POST',
          headers: { 'cf-connecting-ip': freshIp() },
          body: JSON.stringify(launchBody({ appId: app }, { installId })),
        }),
      )
      return { response, installId }
    }
    const plain = await answer(undefined)
    expect(plain.response.status).toBe(200)
    const heard = await answer((launch) => void seen.push(launch.installId))
    expect(heard.response.status).toBe(200)
    expect(seen).toEqual([heard.installId])
    const thrown = await answer(() => {
      throw new Error('the notification code failed')
    })
    expect(thrown.response.status).toBe(200)
    // The same body, the same answer: the hook added and removed nothing.
    expect(await thrown.response.json()).toEqual(await plain.response.json())
    // A launch refused with 400 (the handler throws, and the Worker entry answers) is not announced.
    await expect(
      handleLaunch(
        { ...env, NOTIFY_LAUNCH: (launch: { installId: string }) => void seen.push(launch.installId) } as never,
        new Request('https://torq.test/v1/launch', { method: 'POST', body: '{}' }),
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' })
    expect(seen).toHaveLength(1)
  })
})

describe('decision table', () => {
  it('none + embedded device: none', async () => {
    const app = freshApp()
    const { body, headers } = await launch({ appId: app })
    expect(body).toEqual({ action: 'none', eventsAccepted: true })
    expect(headers.get('cache-control')).toBe('private, max-age=0')
  })

  it('none + device on an update: rollBackToEmbedded', async () => {
    const app = freshApp()
    const { body } = await launch({ appId: app }, { currentUpdateId: uuidv4() })
    expect(body.action).toBe('rollBackToEmbedded')
  })

  it('release X + device on X: none', async () => {
    const app = freshApp()
    const x = await publish({ appId: app })
    const { body } = await launch({ appId: app }, { currentUpdateId: x.id })
    expect(body.action).toBe('none')
  })

  it('release X + device on anything else: update with X', async () => {
    const app = freshApp()
    const x = await publish({ appId: app })
    for (const current of [null, uuidv4()]) {
      const { body } = await launch({ appId: app }, { currentUpdateId: current })
      expect(body.action).toBe('update')
      expect(body.bundleUrl).toBe(`/v1/bundles/${x.sha256}`)
      expect(typeof body.manifest).toBe('string')
      expect(body.signature).toBe('sig')
    }
  })

  it('a critical release is served with its manifest unchanged', async () => {
    const app = freshApp()
    await publish({ appId: app, critical: true })
    const { body } = await launch({ appId: app })
    expect(body.action).toBe('update')
    expect(JSON.parse(body.manifest as string).critical).toBe(true)
    const plain = freshApp()
    await publish({ appId: plain })
    const { body: other } = await launch({ appId: plain })
    expect(other.manifest as string).not.toContain('critical')
  })

  it('a staged release that was then disabled gives the next eligible release, or rollBackToEmbedded', async () => {
    const app = freshApp()
    const older = await publish({ appId: app })
    const staged = await publish({ appId: app })
    const disable = await admin(`/v1/admin/releases/${staged.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    })
    expect(disable.status).toBe(200)
    // Device staged `staged`; the older release is the target now.
    let { body } = await launch({ appId: app }, { currentUpdateId: staged.id })
    expect(body.action).toBe('update')
    expect(body.bundleUrl).toBe(`/v1/bundles/${older.sha256}`)
    // Device already on the older release: nothing to do.
    ;({ body } = await launch({ appId: app }, { currentUpdateId: older.id }))
    expect(body.action).toBe('none')
    // Nothing enabled any more: back to the embedded bundle.
    await admin(`/v1/admin/releases/${older.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: false }) })
    ;({ body } = await launch({ appId: app }, { currentUpdateId: staged.id }))
    expect(body.action).toBe('rollBackToEmbedded')
  })
})

describe('target selection', () => {
  it('serves nothing to a device with another framework id', async () => {
    const app = freshApp()
    await publish({ appId: app })
    const { body } = await launch({ appId: app, frameworkId: 'b'.repeat(64) })
    expect(body.action).toBe('none')
  })

  it('does not mix platforms, channels or apps', async () => {
    const app = freshApp()
    await publish({ appId: app })
    expect((await launch({ appId: app, platform: 'android' })).body.action).toBe('none')
    expect((await launch({ appId: app, channel: 'staging' })).body.action).toBe('none')
    expect((await launch({ appId: freshApp() })).body.action).toBe('none')
  })

  it('skips ids in failedUpdateIds', async () => {
    const app = freshApp()
    const older = await publish({ appId: app })
    const newest = await publish({ appId: app })
    let { body } = await launch({ appId: app }, { failedUpdateIds: [newest.id] })
    expect(body.bundleUrl).toBe(`/v1/bundles/${older.sha256}`)
    ;({ body } = await launch({ appId: app }, { failedUpdateIds: [newest.id, older.id] }))
    expect(body.action).toBe('none')
  })

  it('serves only from the 20 newest enabled releases', async () => {
    const app = freshApp()
    const ids: { id: string; sha256: string }[] = []
    for (let i = 0; i < 25; i++) ids.push(await publish({ appId: app }))
    const newest20 = ids.slice(5)
    // Every one of the newest 20 failed: the older five are never served.
    const { body } = await launch({ appId: app }, { failedUpdateIds: newest20.map((r) => r.id) })
    expect(body.action).toBe('none')
    // With only the newest 19 failed, the 20th newest is served.
    const second = await launch({ appId: app }, { failedUpdateIds: newest20.slice(1).map((r) => r.id) })
    expect(second.body.bundleUrl).toBe(`/v1/bundles/${newest20[0]?.sha256}`)
  })

  // Which devices land in 10% depends on the random release id, so the test checks each device against inRollout
  // rather than a count. The spread of inRollout itself is tested in torq-protocol's rollout.test.ts.
  it('a 10% rollout updates exactly the install ids inRollout puts in it, and the rest get none', async () => {
    const app = freshApp()
    const release = await publish({ appId: app, rolloutPercent: 10 })
    let updated = 0
    for (let i = 0; i < 1000; i++) {
      const installId = `00000000-0000-4000-8000-${i.toString().padStart(12, '0')}`
      const want = await inRollout(installId, release.id, 10)
      const { body } = await launch({ appId: app }, { installId })
      expect(body.action).toBe(want ? 'update' : 'none')
      if (want) updated++
    }
    // Both answers were exercised.
    expect(updated).toBeGreaterThan(0)
    expect(updated).toBeLessThan(1000)
  }, 60_000)

  it('falls through to an older release when the newest rollout excludes the device', async () => {
    const app = freshApp()
    const full = await publish({ appId: app })
    await publish({ appId: app, rolloutPercent: 1 })
    let served = 0
    for (let i = 0; i < 50; i++) {
      const { body } = await launch({ appId: app })
      if (body.bundleUrl === `/v1/bundles/${full.sha256}`) served++
    }
    expect(served).toBeGreaterThan(40)
  })
})

describe('a paused release', () => {
  it('is offered to no new device, and devices that run or staged it keep it', async () => {
    const app = freshApp()
    const x = await publish({ appId: app })
    expect((await patchRelease(x.id, { paused: true })).status).toBe(200)
    // A new device (embedded, or on some other id) is not offered it.
    expect((await launch({ appId: app })).body.action).toBe('none')
    expect((await launch({ appId: app }, { currentUpdateId: uuidv4() })).body.action).toBe('rollBackToEmbedded')
    // A device that runs it, or downloaded it before the pause (the device reports both as its current update).
    expect((await launch({ appId: app }, { currentUpdateId: x.id })).body.action).toBe('none')
    // Unpausing offers it again.
    await patchRelease(x.id, { paused: false })
    const { body } = await launch({ appId: app })
    expect(body.action).toBe('update')
    expect(body.bundleUrl).toBe(`/v1/bundles/${x.sha256}`)
  })

  it('keeps a device on an older live release there while a newer release is paused', async () => {
    const app = freshApp()
    const older = await publish({ appId: app })
    const paused = await publish({ appId: app })
    await patchRelease(paused.id, { paused: true })
    expect((await launch({ appId: app }, { currentUpdateId: older.id })).body.action).toBe('none')
    // A new device gets the newest live release, which is the older one.
    const { body } = await launch({ appId: app })
    expect(body.action).toBe('update')
    expect(body.bundleUrl).toBe(`/v1/bundles/${older.sha256}`)
  })

  it('is replaced by a newer live release for everyone in its rollout, including devices on it', async () => {
    const app = freshApp()
    const paused = await publish({ appId: app })
    await patchRelease(paused.id, { paused: true })
    const newer = await publish({ appId: app })
    for (const current of [null, paused.id]) {
      const { body } = await launch({ appId: app }, { currentUpdateId: current })
      expect(body.action).toBe('update')
      expect(body.bundleUrl).toBe(`/v1/bundles/${newer.sha256}`)
    }
    // The newer release's rollout still decides: a device outside it stays on the paused release.
    await patchRelease(newer.id, { enabled: false })
    expect((await launch({ appId: app }, { currentUpdateId: paused.id })).body.action).toBe('none')
  })

  it('does not let a newer paused release hide the live one under it from a device in a 10% rollout', async () => {
    const app = freshApp()
    const live = await publish({ appId: app })
    const paused = await publish({ appId: app, rolloutPercent: 10 })
    await patchRelease(paused.id, { paused: true })
    for (let i = 0; i < 20; i++) {
      const { body } = await launch({ appId: app })
      expect(body.bundleUrl).toBe(`/v1/bundles/${live.sha256}`)
    }
  })

  it('moves devices off a stopped release even if it was paused first, and back on re-enable', async () => {
    const app = freshApp()
    const x = await publish({ appId: app })
    await patchRelease(x.id, { paused: true })
    await patchRelease(x.id, { enabled: false })
    expect((await launch({ appId: app }, { currentUpdateId: x.id })).body.action).toBe('rollBackToEmbedded')
    expect((await launch({ appId: app })).body.action).toBe('none')
    await patchRelease(x.id, { enabled: true })
    expect((await launch({ appId: app })).body.action).toBe('update')
  })
})

describe('validation', () => {
  it('rejects a bad body with 400 invalid_request', async () => {
    const response = await call('/v1/launch', { method: 'POST', body: JSON.stringify({ appId: 'x' }) })
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: string }).error).toBe('invalid_request')
    const notJson = await call('/v1/launch', { method: 'POST', body: 'nope' })
    expect(notJson.status).toBe(400)
  })

  it('does not look at the content type: a launch without a JSON type behaves as before', async () => {
    const app = freshApp()
    await publish({ appId: app })
    // A valid launch under text/plain, and one in a binary body with no type at all, are both answered.
    const text = await call('/v1/launch', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify(launchBody({ appId: app })),
    })
    expect(text.status).toBe(200)
    expect(((await text.json()) as { action: string }).action).toBe('update')
    const bare = await call('/v1/launch', {
      method: 'POST',
      body: new TextEncoder().encode(JSON.stringify(launchBody({ appId: app }))),
    })
    expect(bare.status).toBe(200)
    // An invalid body is a 400 invalid_request, never a 415.
    const invalid = await call('/v1/launch', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })
    expect(invalid.status).toBe(400)
    expect(((await invalid.json()) as { error: string }).error).toBe('invalid_request')
  })

  it('records the binary once', async () => {
    const app = freshApp()
    await launch({ appId: app })
    await launch({ appId: app })
    const response = await admin(`/v1/admin/binaries?appId=${app}&platform=ios`)
    const { binaries } = (await response.json()) as { binaries: { frameworkId: string }[] }
    expect(binaries).toHaveLength(1)
    expect(binaries[0]?.frameworkId).toBe('a'.repeat(64))
  })
})

describe('events', () => {
  it('a launch with 40 distinct events succeeds and insights equal the events posted', async () => {
    const app = freshApp()
    const release = await publish({ appId: app })
    const types = ['downloaded', 'applied', 'active', 'failed', 'js_error', 'hook_not_run'] as const
    const events = Array.from({ length: 40 }, (_, i) =>
      event(
        release.id,
        types[i % types.length] ?? 'active',
        daysAgo(i % 3),
        i % 4 === 0 ? ['hash', 'signature'][i % 2] : undefined,
      ),
    )
    const { body } = await launch({ appId: app }, { events })
    expect(body.eventsAccepted).toBe(true)
    const rows = await insightRows({ appId: app })
    expect(rows.reduce((sum, row) => sum + (row.count as number), 0)).toBe(40)
    const expected = new Map<string, number>()
    for (const e of events) {
      const key = [e.day, e.type, e.reason ?? ''].join('|')
      expected.set(key, (expected.get(key) ?? 0) + 1)
    }
    for (const row of rows) {
      expect(row.releaseId).toBe(release.id)
      expect(row.count).toBe(expected.get([row.day, row.event, row.reason].join('|')))
    }
    expect(rows).toHaveLength(expected.size)
  })

  it('adds counts across launches', async () => {
    const app = freshApp()
    const release = await publish({ appId: app })
    await launch({ appId: app }, { events: [event(release.id, 'active'), event(release.id, 'active')] })
    await launch({ appId: app }, { events: [event(release.id, 'active')] })
    const rows = await insightRows({ appId: app })
    expect(rows).toEqual([{ releaseId: release.id, label: 1, day: daysAgo(0), event: 'active', reason: '', count: 3 }])
  })

  it('accepts and counts hook_not_run', async () => {
    const app = freshApp()
    const { body } = await launch({ appId: app }, { events: [event('embedded', 'hook_not_run')] })
    expect(body.eventsAccepted).toBe(true)
    const rows = await insightRows({ appId: app })
    expect(rows).toEqual([
      {
        releaseId: `embedded:${app}:ios:production`,
        label: null,
        day: daysAgo(0),
        event: 'hook_not_run',
        reason: '',
        count: 1,
      },
    ])
  })

  it("drops events for an unknown release or another app's release", async () => {
    const app = freshApp()
    const other = await publish({ appId: freshApp() })
    const own = await publish({ appId: app })
    const { body } = await launch(
      { appId: app },
      { events: [event(uuidv4(), 'applied'), event(other.id, 'applied'), event(own.id, 'applied')] },
    )
    expect(body.eventsAccepted).toBe(true)
    const rows = await insightRows({ appId: app })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.releaseId).toBe(own.id)
  })

  it('drops events whose day is far in the future or the past, and keeps the days around today', async () => {
    const app = freshApp()
    const events = [
      { ...event('embedded', 'active'), day: '9999-12-31' },
      { ...event('embedded', 'active'), day: '1000-01-01' },
      { ...event('embedded', 'active'), day: daysAgo(-2) },
      { ...event('embedded', 'active'), day: daysAgo(91) },
      { ...event('embedded', 'active'), day: daysAgo(-1) },
      { ...event('embedded', 'active'), day: daysAgo(90) },
      event('embedded', 'active'),
    ]
    const { body } = await launch({ appId: app }, { events })
    expect(body).toMatchObject({ eventsAccepted: true, eventsDropped: 4 })
    const { results } = await env.DB.prepare('SELECT day FROM stats WHERE release_id = ? ORDER BY day')
      .bind(`embedded:${app}:ios:production`)
      .all<{ day: string }>()
    expect(results.map((row) => row.day)).toEqual([daysAgo(90), daysAgo(0), daysAgo(-1)])
  })

  it('counts a reason no device sends as other, and keeps the reasons devices send', async () => {
    const app = freshApp()
    const release = await publish({ appId: app })
    const reasons = ['hash', 'assets:resolver', 'unsigned', 'made-up-1', 'made-up-2', 'js_error@1.2']
    const events = [
      ...reasons.map((reason, i) => event(release.id, i === 2 ? 'answer_rejected' : 'failed', daysAgo(0), reason)),
      event(release.id, 'failed', daysAgo(0), 'made-up-3'),
    ]
    await launch({ appId: app }, { events })
    const rows = await insightRows({ appId: app })
    expect(rows.map((row) => [row.event, row.reason, row.count]).sort()).toEqual([
      ['answer_rejected', 'unsigned', 1],
      ['failed', 'assets:resolver', 1],
      ['failed', 'hash', 1],
      ['failed', 'js_error', 1],
      ['failed', 'other', 3],
    ])
  })

  it('stores embedded events under a synthetic id per app, platform and channel', async () => {
    const app = freshApp()
    await launch({ appId: app }, { events: [event('embedded', 'active')] })
    await launch({ appId: app, platform: 'android' }, { events: [event('embedded', 'active')] })
    await launch({ appId: app, channel: 'staging' }, { events: [event('embedded', 'active')] })
    expect(await insightRows({ appId: app })).toEqual([
      {
        releaseId: `embedded:${app}:ios:production`,
        label: null,
        day: daysAgo(0),
        event: 'active',
        reason: '',
        count: 1,
      },
    ])
    const { results } = await env.DB.prepare('SELECT release_id FROM stats WHERE release_id LIKE ?')
      .bind(`embedded:${app}:%`)
      .all()
    expect(results).toHaveLength(3)
  })

  it('answers with eventsAccepted false when the batch fails, and still returns the decision', async () => {
    const app = freshApp()
    const release = await publish({ appId: app })
    const realBatch = env.DB.batch.bind(env.DB)
    ;(env.DB as { batch: unknown }).batch = () => Promise.reject(new Error('d1 down'))
    try {
      const { status, body } = await launch({ appId: app }, { events: [event(release.id, 'active')] })
      expect(status).toBe(200)
      expect(body.action).toBe('update')
      expect(body.eventsAccepted).toBe(false)
    } finally {
      ;(env.DB as { batch: unknown }).batch = realBatch
    }
    expect(await insightRows({ appId: app })).toEqual([])
  })

  it('keeps the first 40 of a longer events array and answers 200', async () => {
    const app = freshApp()
    const events = Array.from({ length: 45 }, () => event('embedded', 'active'))
    const { status, body } = await launch({ appId: app }, { events })
    expect(status).toBe(200)
    expect(body.eventsAccepted).toBe(true)
    expect(body.eventsDropped).toBe(5)
    expect((await insightRows({ appId: app })).reduce((sum, row) => sum + (row.count as number), 0)).toBe(40)
  })

  it('drops an invalid event, keeps the valid ones and reports eventsDropped', async () => {
    const app = freshApp()
    const raw = launchBody({ appId: app }, { events: [event('embedded', 'active'), event('embedded', 'active')] })
    const events = [
      ...raw.events,
      { ...event('embedded', 'active'), type: 'from_the_future' },
      { ...event('embedded', 'active'), day: 'nope' },
    ]
    const response = await call('/v1/launch', { method: 'POST', body: JSON.stringify({ ...raw, events }) })
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toEqual({ action: 'none', eventsAccepted: true, eventsDropped: 2 })
    expect((await insightRows({ appId: app })).reduce((sum, row) => sum + (row.count as number), 0)).toBe(2)
  })

  it('still answers 400 for an invalid top-level field, and for events that is not an array', async () => {
    const app = freshApp()
    for (const patch of [{ frameworkId: 'x' }, { events: 'nope' }, { binaryVersion: '' }]) {
      const response = await call('/v1/launch', {
        method: 'POST',
        body: JSON.stringify({ ...launchBody({ appId: app }), ...patch }),
      })
      expect(response.status).toBe(400)
    }
  })

  it('omits eventsDropped when nothing was dropped', async () => {
    const { body } = await launch({ appId: freshApp() }, { events: [event('embedded', 'active')] })
    expect(body).not.toHaveProperty('eventsDropped')
  })
})

describe('no release older than the binary', () => {
  it('gives a never-seen binary no update on its first launch, even with enabled releases', async () => {
    const app = freshApp()
    await publish({ appId: app })
    await publish({ appId: app })
    const { body } = await launch({ appId: app }, { binaryVersion: '2.0.0/7' })
    expect(body.action).toBe('none')
  })

  it('never serves that binary releases published before it was first seen, but serves later ones', async () => {
    const app = freshApp()
    const before = await publish({ appId: app })
    await launch({ appId: app }, { installId: uuidv4(), binaryVersion: '2.0.0/7' })
    // A second launch of the same binary version still gets nothing from before the first.
    expect((await launch({ appId: app }, { binaryVersion: '2.0.0/7' })).body.action).toBe('none')
    // Another binary version known from before gets the old release.
    const old = await launch({ appId: app }, { binaryVersion: '1.0.0' })
    expect(old.body.bundleUrl).toBe(`/v1/bundles/${before.sha256}`)
    const after = await publish({ appId: app })
    const next = await launch({ appId: app }, { binaryVersion: '2.0.0/7' })
    expect(next.body.action).toBe('update')
    expect(next.body.bundleUrl).toBe(`/v1/bundles/${after.sha256}`)
  })

  it("keeps the device's current release eligible when it is at or below the floor", async () => {
    const app = freshApp()
    const running = await publish({ appId: app })
    // The binary version is first seen after `running` was published (for example after the
    // 0002 migration recreated binaries), so `running` is at or below its min_seq.
    const first = await launch({ appId: app }, { binaryVersion: '4.0.0/1', currentUpdateId: running.id })
    expect(first.body.action).toBe('none')
    // A device on embedded with the same binary still gets nothing older than the binary.
    expect((await launch({ appId: app }, { binaryVersion: '4.0.0/1' })).body.action).toBe('none')
    // A newer release still wins over the current one.
    const newer = await publish({ appId: app })
    const next = await launch({ appId: app }, { binaryVersion: '4.0.0/1', currentUpdateId: running.id })
    expect(next.body.bundleUrl).toBe(`/v1/bundles/${newer.sha256}`)
    // Disabling the current release still rolls the device back as before.
    await env.DB.prepare('UPDATE releases SET enabled = 0 WHERE app_id = ?').bind(app).run()
    const gone = await launch({ appId: app }, { binaryVersion: '4.0.0/1', currentUpdateId: running.id })
    expect(gone.body.action).toBe('rollBackToEmbedded')
  })

  it('keys min_seq by binary version, so each version has its own floor', async () => {
    const app = freshApp()
    await publish({ appId: app })
    await launch({ appId: app }, { binaryVersion: '3.0.0/1' })
    const second = await publish({ appId: app })
    await launch({ appId: app }, { binaryVersion: '3.0.0/2' })
    await publish({ appId: app })
    const rows = await env.DB.prepare(
      'SELECT binary_version, min_seq, first_seen FROM binaries WHERE app_id = ? ORDER BY min_seq',
    )
      .bind(app)
      .all<{ binary_version: string; min_seq: number; first_seen: string }>()
    expect(rows.results.map((r) => r.binary_version)).toEqual(['1.0.0', '3.0.0/1', '3.0.0/2'])
    expect(rows.results[0]!.min_seq).toBeLessThan(rows.results[1]!.min_seq)
    expect(rows.results[1]!.min_seq).toBeLessThan(rows.results[2]!.min_seq)
    expect(rows.results[2]!.first_seen).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    const target = await launch({ appId: app }, { binaryVersion: '3.0.0/2' })
    expect(target.body.action).toBe('update')
    expect(target.body.bundleUrl).not.toBe(`/v1/bundles/${second.sha256}`)
  })
})

describe('launch query plan (A7)', () => {
  it('answers the first read from releases_target_v2', async () => {
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${NEWER_CANDIDATES_SQL}`)
      .bind('app', 'ios', 'production', 'f', 'nitro-ui', 'app', 'ios', 'f', '1.0.0')
      .all<{ detail: string }>()
    const details = plan.results.map((r) => r.detail)
    // The index covers the whole filter and the order, so there is no scan of `releases` and no sort step.
    expect(
      details.some((d) =>
        /SEARCH releases USING (COVERING )?INDEX releases_target_v2 \(app_id=\? AND platform=\? AND channel=\? AND framework_id=\? AND enabled=\? AND paused=\? AND seq>\?\)/.test(
          d,
        ),
      ),
    ).toBe(true)
    expect(details.some((d) => /USE TEMP B-TREE/.test(d))).toBe(false)
  })
})

describe('protocol v2: signed answers', () => {
  const post = (body: string) => call('/v1/launch', { method: 'POST', body })

  /** Both slots hold a key, so a test can name either. The returned object carries what a test needs. */
  async function setup() {
    const app = freshApp()
    const [a, b, release] = await Promise.all([newServerKey(), newServerKey(), newReleaseKey()])
    return { app, a, b, release }
  }

  it('wraps a 200 in an envelope that a device with signed answers accepts', async () => {
    const { app, a, release } = await setup()
    await withKeys({ TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const statement = await certify(app, a, release)
      expect((await putStatement(app, statement.text, statement.signature)).status).toBe(200)
      const x = await publish({ appId: app })
      const body = v2Body({ appId: app }, { statementSeq: 0 })
      const response = await post(body)
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('private, max-age=0')
      const text = await response.text()
      const result = await check(release, app, 200, body, text)
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(JSON.parse(result.answer)).toMatchObject({ action: 'update', bundleUrl: `/v1/bundles/${x.sha256}` })
      const envelope = JSON.parse(text) as Record<string, string>
      expect(Object.keys(envelope)).toEqual(['answer', 'sig', 'statement', 'statementSig'])
      expect(envelope.statement).toBe(statement.text)
    })
  })

  it('signs a 400 too, with the key of the app the raw body names', async () => {
    const { app, a, release } = await setup()
    await withKeys({ TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const statement = await certify(app, a, release)
      await putStatement(app, statement.text, statement.signature)
      // Valid JSON with a nonce and an app, but no platform: validation fails.
      const body = JSON.stringify({ appId: app, nonce: 'A'.repeat(22) })
      const response = await post(body)
      expect(response.status).toBe(400)
      const text = await response.text()
      const result = await check(release, app, 400, body, text)
      expect(result.ok).toBe(true)
      if (result.ok) expect(JSON.parse(result.answer)).toMatchObject({ error: 'invalid_request' })
    })
  })

  it('wraps a 400 with no usable appId in an envelope that has only the answer', async () => {
    const { a } = await setup()
    await withKeys({ TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      for (const body of [
        JSON.stringify({ nonce: 'A'.repeat(22) }),
        JSON.stringify({ nonce: 'x', appId: 'NOT A SLUG' }),
      ]) {
        const response = await post(body)
        expect(response.status).toBe(400)
        const envelope = (await response.json()) as Record<string, string>
        expect(Object.keys(envelope)).toEqual(['answer'])
        expect(JSON.parse(envelope.answer ?? '')).toMatchObject({ error: 'invalid_request' })
      }
    })
  })

  it('answers unparseable JSON, and a body with no nonce, with the plain 400 a v1 device gets', async () => {
    const { a } = await setup()
    await withKeys({ TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const broken = await post('{"nonce":')
      expect(broken.status).toBe(400)
      expect(await broken.json()).toEqual({ error: 'invalid_request', message: 'body is not valid JSON' })
      const plain = await post(JSON.stringify({ appId: 'x' }))
      expect(plain.status).toBe(400)
      expect(((await plain.json()) as { error: string }).error).toBe('invalid_request')
    })
  })

  it('signs with the slot the app’s statement names, whichever is current', async () => {
    const { app, a, b, release } = await setup()
    const keys = { TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_B: b.secret }
    await withKeys({ ...keys, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const statement = await certify(app, a, release)
      await putStatement(app, statement.text, statement.signature)
    })
    // After a rotation B is current, and this app is not certified for it yet: it still gets answers signed with A.
    await withKeys({ ...keys, TORQ_SERVER_KEY_CURRENT: 'B' }, async () => {
      const body = v2Body({ appId: app })
      const text = await (await post(body)).text()
      expect((await check(release, app, 200, body, text)).ok).toBe(true)
    })
  })

  it('gives a v1 request today’s body, byte for byte, even when the server holds keys', async () => {
    const { app, a, release } = await setup()
    await withKeys({ TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const statement = await certify(app, a, release)
      await putStatement(app, statement.text, statement.signature)
      const response = await post(JSON.stringify(launchBody({ appId: app })))
      expect(await response.text()).toBe('{"action":"none","eventsAccepted":true}')
    })
  })

  it('sends only the answer when the server holds no key, or not the key the statement names', async () => {
    const { app, a, b, release } = await setup()
    await withKeys({ TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const statement = await certify(app, a, release)
      await putStatement(app, statement.text, statement.signature)
    })
    const only = async () => {
      const response = await post(v2Body({ appId: app }))
      expect(response.status).toBe(200)
      const envelope = (await response.json()) as Record<string, string>
      expect(Object.keys(envelope)).toEqual(['answer'])
      expect(JSON.parse(envelope.answer ?? '')).toMatchObject({ action: 'none' })
    }
    await withKeys({}, only)
    await withKeys({ TORQ_SERVER_KEY_B: b.secret, TORQ_SERVER_KEY_CURRENT: 'B' }, only)
    // An app with no statement at all.
    await withKeys({ TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const response = await post(v2Body({ appId: freshApp() }))
      expect(Object.keys((await response.json()) as object)).toEqual(['answer'])
    })
  })

  it('refuses a replayed answer: the request hash differs', async () => {
    const { app, a, release } = await setup()
    await withKeys({ TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const statement = await certify(app, a, release)
      await putStatement(app, statement.text, statement.signature)
      const first = v2Body({ appId: app })
      const text = await (await post(first)).text()
      expect((await check(release, app, 200, first, text)).ok).toBe(true)
      expect(await check(release, app, 200, v2Body({ appId: app }), text)).toEqual({
        ok: false,
        reason: 'bad_signature',
      })
    })
  })

  describe('events a device would reject', () => {
    const sent = (id: string) => [event(id, 'active')]
    const rows = async (id: string) =>
      (await env.DB.prepare('SELECT event, count FROM stats WHERE release_id = ?').bind(id).all()).results

    it('are recorded when the answer verifies, and not when the device will reject it', async () => {
      const { app, a, release } = await setup()
      const x = await publish({ appId: app })
      await withKeys({ TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
        // No statement yet: the device rejects, so nothing is recorded, but the binary is.
        const first = await post(
          v2Body({ appId: app }, { binaryVersion: '7.0.0', statementSeq: 0, events: sent(x.id) }),
        )
        expect(first.status).toBe(200)
        expect(await rows(x.id)).toEqual([])
        expect(
          await env.DB.prepare('SELECT signed_answers FROM binaries WHERE app_id = ? AND binary_version = ?')
            .bind(app, '7.0.0')
            .first('signed_answers'),
        ).toBe(1)

        const statement = await certify(app, a, release, { seq: 1000 })
        await putStatement(app, statement.text, statement.signature)
        // The device has seen a newer statement than the stored one: it rejects this answer, too.
        await post(v2Body({ appId: app }, { statementSeq: 1001, events: sent(x.id) }))
        expect(await rows(x.id)).toEqual([])
        // Verifies: recorded.
        await post(v2Body({ appId: app }, { statementSeq: 1000, events: sent(x.id) }))
        expect(await rows(x.id)).toEqual([{ event: 'active', count: 1 }])
      })
    })

    it('are recorded for a request with no statementSeq, whatever the server holds', async () => {
      const { app } = await setup()
      const x = await publish({ appId: app })
      await withKeys({}, async () => {
        await post(v2Body({ appId: app }, { events: sent(x.id) }))
        await post(JSON.stringify(launchBody({ appId: app }, { events: sent(x.id) })))
      })
      expect(await rows(x.id)).toEqual([{ event: 'active', count: 2 }])
    })
  })

  it('marks a binary as one with signed answers only when its first request carries statementSeq', async () => {
    const { app } = await setup()
    await post(JSON.stringify(launchBody({ appId: app }, { binaryVersion: '1.0.0' })))
    await post(v2Body({ appId: app }, { binaryVersion: '2.0.0', statementSeq: 5 }))
    const flags = await env.DB.prepare(
      'SELECT binary_version, signed_answers FROM binaries WHERE app_id = ? ORDER BY binary_version',
    )
      .bind(app)
      .all()
    expect(flags.results).toEqual([
      { binary_version: '1.0.0', signed_answers: 0 },
      { binary_version: '2.0.0', signed_answers: 1 },
    ])
  })
})

describe('release labels', () => {
  it('puts the offered release label on an update answer', async () => {
    const app = freshApp()
    await publish({ appId: app })
    const second = await publish({ appId: app })
    const { body } = await launch({ appId: app })
    expect(body).toMatchObject({ action: 'update', bundleUrl: `/v1/bundles/${second.sha256}`, label: 2 })
    // No release is current, so there is no currentLabel.
    expect(body).not.toHaveProperty('currentLabel')
  })

  it('names the label of a current release that is the candidate, an older one, or a stopped one', async () => {
    const app = freshApp()
    const first = await publish({ appId: app })
    const second = await publish({ appId: app })
    const third = await publish({ appId: app })
    // On the newest: nothing to do, and the label says which one.
    expect((await launch({ appId: app }, { currentUpdateId: third.id })).body).toEqual({
      action: 'none',
      currentLabel: 3,
      eventsAccepted: true,
    })
    // On an older one: offered the newest, and both labels are named.
    expect((await launch({ appId: app }, { currentUpdateId: first.id })).body).toMatchObject({
      action: 'update',
      label: 3,
      currentLabel: 1,
    })
    // On a stopped one: it is still not offered, but its label is named.
    expect((await patchRelease(second.id, { enabled: false })).status).toBe(200)
    const stopped = (await launch({ appId: app }, { currentUpdateId: second.id })).body
    expect(stopped).toMatchObject({ action: 'update', label: 3, currentLabel: 2 })
    expect(stopped.bundleUrl).toBe(`/v1/bundles/${third.sha256}`)
    // Stopped with nothing else enabled: back to the embedded bundle, and the label is still named.
    expect((await patchRelease(first.id, { enabled: false })).status).toBe(200)
    expect((await patchRelease(third.id, { enabled: false })).status).toBe(200)
    expect((await launch({ appId: app }, { currentUpdateId: second.id })).body).toEqual({
      action: 'rollBackToEmbedded',
      currentLabel: 2,
      eventsAccepted: true,
    })
  })

  it('names a paused current release', async () => {
    const app = freshApp()
    const first = await publish({ appId: app })
    expect((await patchRelease(first.id, { paused: true })).status).toBe(200)
    expect((await launch({ appId: app }, { currentUpdateId: first.id })).body).toEqual({
      action: 'none',
      currentLabel: 1,
      eventsAccepted: true,
    })
  })

  it('names no label for the embedded bundle, an unknown id, or a release of another target', async () => {
    const app = freshApp()
    const mine = await publish({ appId: app })
    const otherApp = await publish({ appId: freshApp() })
    const android = await publish({ appId: app, platform: 'android' })
    const beta = await publish({ appId: app, channel: 'beta' })
    for (const currentUpdateId of [null, uuidv4(), otherApp.id, android.id, beta.id]) {
      const { body } = await launch({ appId: app }, { currentUpdateId })
      expect(body).not.toHaveProperty('currentLabel')
    }
    // Another framework id is another binary: its release does not name a label either.
    const { body } = await launch({ appId: app }, { currentUpdateId: mine.id, frameworkId: 'b'.repeat(64) })
    expect(body).not.toHaveProperty('currentLabel')
    expect(body).not.toHaveProperty('label')
  })

  it('counts labels per platform and channel in the answers', async () => {
    const app = freshApp()
    await publish({ appId: app })
    await publish({ appId: app })
    await publish({ appId: app, platform: 'android' })
    expect((await launch({ appId: app, platform: 'android' })).body).toMatchObject({ label: 1 })
    expect((await launch({ appId: app })).body).toMatchObject({ label: 2 })
  })

  it('signs both fields, and a v1 request gets them unsigned in the plain body', async () => {
    const app = freshApp()
    const [a, release] = await Promise.all([newServerKey(), newReleaseKey()])
    await withKeys({ TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const statement = await certify(app, a, release)
      expect((await putStatement(app, statement.text, statement.signature)).status).toBe(200)
      const first = await publish({ appId: app })
      await publish({ appId: app })
      const body = v2Body({ appId: app }, { statementSeq: 0, currentUpdateId: first.id })
      const response = await call('/v1/launch', { method: 'POST', body })
      const text = await response.text()
      const result = await check(release, app, 200, body, text)
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(JSON.parse(result.answer)).toMatchObject({ action: 'update', label: 2, currentLabel: 1 })
      // Changing the labels in the envelope breaks the signature, so a proxy cannot forge them.
      const forged = JSON.stringify({
        ...(JSON.parse(text) as Record<string, string>),
        answer: result.answer.replace('"currentLabel":1', '"currentLabel":9'),
      })
      expect((await check(release, app, 200, body, forged)).ok).toBe(false)
    })
    // A v1 request has no envelope; the fields sit in the plain body.
    const second = await launch({ appId: app }, { currentUpdateId: null })
    expect(second.body).toMatchObject({ action: 'update', label: 2 })
  })
})

describe('framework', () => {
  async function publishFor(app: string, framework?: string) {
    const bytes = new TextEncoder().encode(`bundle-${crypto.randomUUID()}`)
    const id = uuidv7()
    const manifest: Manifest = {
      v: 1,
      id,
      keyId: 'deadbeef',
      appId: app,
      platform: 'ios',
      channel: 'production',
      frameworkId: FRAMEWORK,
      bundle: { sha256: await sha256Hex(bytes), size: bytes.byteLength },
      requires: { classes: [], images: [], fonts: [] },
      createdAt: new Date().toISOString(),
      ...(framework ? { framework: framework as 'react-native' } : {}),
    }
    const response = await postRelease(canonicalManifest(manifest), 'sig', bytes)
    expect(response.status).toBe(200)
    return id
  }

  it('offers a device only releases of its own framework, and treats a missing one as nitro-ui', async () => {
    const app = freshApp()
    await publish({ appId: app })
    const native = await publishFor(app, 'react-native')
    const nitro = await publishFor(app)
    const answer = async (framework?: string) =>
      (await launch({ appId: app }, framework === undefined ? {} : { framework })).body
    expect(await answer()).toMatchObject({ action: 'update' })
    expect(JSON.parse(((await answer()).manifest as string) ?? '{}').id).toBe(nitro)
    expect(JSON.parse(((await answer('nitro-ui')).manifest as string) ?? '{}').id).toBe(nitro)
    expect(JSON.parse(((await answer('react-native')).manifest as string) ?? '{}').id).toBe(native)
  })

  it('offers a React Native binary only React Native releases, on the fingerprint it reported', async () => {
    const app = freshApp()
    const native = { appId: app, framework: 'react-native' as const }
    const otherId = 'd'.repeat(64)
    const first = (await publish(native)).id
    // A NitroUI release on the same id and channel is newer, and still not for a React Native binary.
    const nitro = (await publish({ appId: app })).id
    const manifestId = (body: Record<string, unknown>) => JSON.parse(body.manifest as string).id
    const device = await launch(native, { framework: 'react-native' })
    expect(device.body.action).toBe('update')
    expect(manifestId(device.body)).toBe(first)
    expect(manifestId((await launch({ appId: app })).body)).toBe(nitro)
    // A React Native binary on another fingerprint has no release at all.
    const stranger = { ...native, frameworkId: otherId }
    await launch(stranger)
    expect((await launch(stranger)).body.action).toBe('none')
  })

  it('matches no release for an unknown framework, and does not refuse the request', async () => {
    const app = freshApp()
    await publish({ appId: app })
    const { status, body } = await launch({ appId: app }, { framework: 'flutter' })
    expect(status).toBe(200)
    expect(body.action).toBe('none')
  })

  it('does not keep a device on the current release of another framework', async () => {
    const app = freshApp()
    const x = await publish({ appId: app })
    const { body } = await launch({ appId: app }, { framework: 'flutter', currentUpdateId: x.id })
    expect(body.action).toBe('rollBackToEmbedded')
  })

  it('is stored on the release row, with nitro-ui as the default', async () => {
    const app = freshApp()
    const x = await publish({ appId: app })
    const native = await publishFor(app, 'react-native')
    const framework = (id: string) =>
      env.DB.prepare('SELECT framework FROM releases WHERE id = ?').bind(id).first('framework')
    expect(await framework(x.id)).toBe('nitro-ui')
    expect(await framework(native)).toBe('react-native')
  })
})

describe('a registered build (binary-registration.md)', () => {
  const VERSION = '2.0.0/7'

  it('is offered a release published after registration on its first launch, and keeps its floor', async () => {
    const app = freshApp()
    await publish({ appId: app })
    const registered = await register(registerBody(app, { commit: 'c'.repeat(40) }))
    expect(registered.status).toBe(201)
    const floor = await newestSeq()
    const after = await publish({ appId: app })
    const before = await binaryRow(app)
    expect(before).toMatchObject({ launched: 0, min_seq: floor, signed_answers: 0 })

    const first = await launch({ appId: app }, { binaryVersion: VERSION, statementSeq: 1 })
    expect(first.body.action).toBe('update')
    expect(first.body.bundleUrl).toBe(`/v1/bundles/${after.sha256}`)
    const row = await binaryRow(app)
    expect(row).toMatchObject({
      launched: 1,
      min_seq: floor,
      signed_answers: 1,
      // What the registration recorded stays.
      registered_at: before?.registered_at,
      framework: 'nitro-ui',
      engine: 'nitro-ui@0.3.0',
      bytecode_version: 96,
      bundle_sha256: 'b'.repeat(64),
      registered_channel: 'production',
      registered_commit: 'c'.repeat(40),
      registration_id: before?.registration_id,
    })
    expect(String(row?.first_seen) >= String(before?.first_seen)).toBe(true)

    // The second launch changes nothing.
    await launch({ appId: app }, { binaryVersion: VERSION })
    expect(await binaryRow(app)).toEqual(row)
  })

  it('is not offered a release published before registration', async () => {
    const app = freshApp()
    await publish({ appId: app })
    await register(registerBody(app))
    const { body } = await launch({ appId: app }, { binaryVersion: VERSION })
    expect(body.action).toBe('none')
  })

  it('keeps launched, first_seen and min_seq when a launched build is registered', async () => {
    const app = freshApp()
    await publish({ appId: app })
    await launch({ appId: app }, { binaryVersion: VERSION })
    const launched = await binaryRow(app)
    expect(launched).toMatchObject({ launched: 1, registered_at: null })
    await publish({ appId: app })
    expect((await register(registerBody(app))).status).toBe(201)
    expect(await binaryRow(app)).toMatchObject({
      launched: 1,
      first_seen: launched?.first_seen,
      min_seq: launched?.min_seq,
      bundle_sha256: 'b'.repeat(64),
    })
    expect((await binaryRow(app))?.registered_at).not.toBeNull()
  })

  it('stores the framework the request names, on a launch and on a registration', async () => {
    const app = freshApp()
    await launch({ appId: app }, { binaryVersion: '3.0.0/1', framework: 'react-native' })
    expect((await binaryRow(app, '3.0.0/1'))?.framework).toBe('react-native')
    await launch({ appId: app }, { binaryVersion: '3.0.0/2' })
    expect((await binaryRow(app, '3.0.0/2'))?.framework).toBe('nitro-ui')
    await register(registerBody(app, { framework: 'react-native' }))
    expect((await binaryRow(app))?.framework).toBe('react-native')
  })

  it('inserts one launched row for a build nobody registered, and writes none on its second launch', async () => {
    const app = freshApp()
    await publish({ appId: app })
    await publish({ appId: app })
    const floor = await newestSeq()
    const startedAt = new Date().toISOString()
    await launch({ appId: app }, { binaryVersion: VERSION })
    const row = await binaryRow(app)
    expect(row).toMatchObject({ launched: 1, min_seq: floor, registered_at: null, bundle_sha256: null })
    expect(String(row?.first_seen) >= startedAt).toBe(true)
    await launch({ appId: app }, { binaryVersion: VERSION })
    expect(await binaryRow(app)).toEqual(row)
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM binaries WHERE binary_version = ? AND app_id = ?')
      .bind(VERSION, app)
      .first<number>('n')
    expect(count).toBe(1)
  })
})

describe('a reported bytecode version (reported-bytecode.md)', () => {
  const VERSION = '4.0.0/1'
  const reported = async (app: string, version = VERSION) =>
    (await binaryRow(app, version))?.reported_bytecode_version ?? null

  it('stores the first version a build reports, and keeps it', async () => {
    const app = freshApp()
    await launch({ appId: app }, { binaryVersion: VERSION, bytecodeVersion: 99 })
    expect(await reported(app)).toBe(99)
    const row = await binaryRow(app)
    await launch({ appId: app }, { binaryVersion: VERSION, bytecodeVersion: 100 })
    await launch({ appId: app }, { binaryVersion: VERSION })
    expect(await binaryRow(app)).toEqual(row)
  })

  it('fills a launched row that has none once, without moving its first launch or signed answers', async () => {
    const app = freshApp()
    await launch({ appId: app }, { binaryVersion: VERSION })
    const before = await binaryRow(app, VERSION)
    expect(before).toMatchObject({ launched: 1, signed_answers: 0, reported_bytecode_version: null })
    await launch({ appId: app }, { binaryVersion: VERSION, bytecodeVersion: 99, statementSeq: 1 })
    expect(await binaryRow(app, VERSION)).toEqual({ ...before, reported_bytecode_version: 99 })
  })

  it("never touches a registered build's proven version, and register never touches the reported one", async () => {
    const app = freshApp()
    expect((await register(registerBody(app))).status).toBe(201)
    await launch({ appId: app }, { binaryVersion: '2.0.0/7', bytecodeVersion: 7 })
    expect(await binaryRow(app, '2.0.0/7')).toMatchObject({
      launched: 1,
      bytecode_version: 96,
      reported_bytecode_version: 7,
    })

    await launch({ appId: app }, { binaryVersion: VERSION, bytecodeVersion: 7 })
    expect((await register(registerBody(app, { binaryVersion: VERSION, bytecodeVersion: 99 }))).status).toBe(201)
    expect(await binaryRow(app, VERSION)).toMatchObject({ bytecode_version: 99, reported_bytecode_version: 7 })
  })

  it('drops a version outside 1 to 2^31 - 1 and still records the launch', async () => {
    const app = freshApp()
    const bad: unknown[] = [0, -1, 2 ** 31, 1.5, '99', null, true]
    for (const [i, value] of bad.entries()) {
      const version = `5.0.0/${i}`
      const { status } = await launch({ appId: app }, { binaryVersion: version, bytecodeVersion: value as number })
      expect(status).toBe(200)
      expect(await binaryRow(app, version)).toMatchObject({ launched: 1, reported_bytecode_version: null })
    }
    await launch({ appId: app }, { binaryVersion: '5.0.0/9', bytecodeVersion: 2 ** 31 - 1 })
    expect(await reported(app, '5.0.0/9')).toBe(2 ** 31 - 1)
  })

  it('shows the reported version in the console beside the registered one', async () => {
    const app = freshApp()
    await launch({ appId: app }, { binaryVersion: VERSION, bytecodeVersion: 99 })
    const response = await consoleCall(`/v1/dash/binaries?appId=${app}&platform=ios`, { headers: adminHeaders })
    expect(response.status).toBe(200)
    const { binaries } = (await response.json()) as DashBinariesResponse
    expect(binaries).toHaveLength(1)
    expect(binaries[0]).toMatchObject({ binaryVersion: VERSION, bytecodeVersion: null, reportedBytecodeVersion: 99 })
  })
})

describe('error frames in a launch (error-reports.md, "In the device Worker")', () => {
  const groupsOf = async (releaseId: string) =>
    (
      await env.DB.prepare(
        'SELECT key, top, sample, reports, failed, err FROM error_groups WHERE release_id = ? ORDER BY key',
      )
        .bind(releaseId)
        .all()
    ).results

  it('counts encoded reasons in stats as before: failed as js_error, js_error with no reason', async () => {
    const app = freshApp()
    const release = await publish({ appId: app })
    const { body } = await launch(
      { appId: app },
      {
        events: [
          event(release.id, 'failed', daysAgo(0), 'js_error@3217.3301.40'),
          event(release.id, 'js_error', daysAgo(0), 'js_error@5.6'),
          event(release.id, 'js_error', daysAgo(0)),
          event(release.id, 'failed', daysAgo(0), 'js_error'),
        ],
      },
    )
    expect(body.eventsAccepted).toBe(true)
    const rows = await insightRows({ appId: app })
    expect(rows.map((row) => [row.event, row.reason, row.count]).sort()).toEqual([
      ['failed', 'js_error', 2],
      ['js_error', '', 2],
    ])
  })

  it('has written its group when the answer is back, and counts one report per launch request', async () => {
    const app = freshApp()
    const release = await publish({ appId: app })
    const events = [
      event(release.id, 'failed', daysAgo(0), 'js_error@3217.3301.40.7'),
      event(release.id, 'js_error', daysAgo(0), 'js_error@3217.3301.40.9'),
    ]
    await launch({ appId: app }, { events })
    expect(await groupsOf(release.id)).toEqual([
      { key: '3217.3301.40', top: 3217, sample: '3217.3301.40.7', reports: 1, failed: 1, err: 0 },
    ])
    await launch({ appId: app }, { events: [event(release.id, 'js_error', daysAgo(0), 'js_error@3217.3301.40')] })
    expect(await groupsOf(release.id)).toMatchObject([{ key: '3217.3301.40', reports: 2, failed: 1 }])
  })

  it('adds no group for the embedded bundle, an unknown release, another app, or a reason that does not parse', async () => {
    const app = freshApp()
    const own = await publish({ appId: app })
    const other = await publish({ appId: freshApp() })
    const { body } = await launch(
      { appId: app },
      {
        events: [
          event('embedded', 'js_error', daysAgo(0), 'js_error@1.2.3'),
          event('embedded', 'failed', daysAgo(0), 'js_error@1.2.3'),
          event(uuidv4(), 'js_error', daysAgo(0), 'js_error@1.2.3'),
          event(other.id, 'js_error', daysAgo(0), 'js_error@1.2.3'),
          event(own.id, 'js_error', daysAgo(0), 'js_error@abc'),
          event(own.id, 'js_error', daysAgo(0), 'js_error@1.2.3.4.5.6.7.8.9'),
          // Not an error event: the reason is stored as sent and never read.
          event(own.id, 'applied', daysAgo(0), 'js_error@1.2.3'),
        ],
      },
    )
    expect(body.eventsAccepted).toBe(true)
    expect((await groupsOf(own.id)).concat(await groupsOf(other.id))).toEqual([])
    // The embedded events are in stats as plain js_error and failed events.
    const embedded = (await insightRows({ appId: app })).filter((row) => String(row.releaseId).startsWith('embedded:'))
    expect(embedded.map((row) => [row.event, row.reason, row.count]).sort()).toEqual([
      ['failed', 'js_error', 1],
      ['js_error', '', 1],
    ])
  })

  /** The launch request for `releaseId` with one framed error, sent straight to `handleLaunch`. */
  const framed = (app: string, releaseId: string) =>
    new Request('https://torq.test/v1/launch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': freshIp() },
      body: JSON.stringify(
        launchBody({ appId: app }, { events: [event(releaseId, 'failed', daysAgo(0), 'js_error@8.9.10')] }),
      ),
    })

  it('answers eventsAccepted true and keeps its stats when recordErrorGroups throws', async () => {
    const app = freshApp()
    const release = await publish({ appId: app })
    const broken = {
      ...env,
      ERRORS_IP_LIMIT: {
        limit: async () => {
          throw new Error('the limit is down')
        },
      },
    }
    const response = await handleLaunch(broken as never, framed(app, release.id))
    expect(response.status).toBe(200)
    expect(((await response.json()) as { eventsAccepted: boolean }).eventsAccepted).toBe(true)
    expect(await insightRows({ appId: app })).toMatchObject([{ event: 'failed', reason: 'js_error', count: 1 }])
    expect(await groupsOf(release.id)).toEqual([])
  })

  it('answers eventsAccepted true when the group batch fails', async () => {
    const app = freshApp()
    const release = await publish({ appId: app })
    // The first batch is `stats`; the second, the group statements, fails.
    let batches = 0
    const db = {
      prepare: env.DB.prepare.bind(env.DB),
      batch: (statements: D1PreparedStatement[]) =>
        ++batches === 1 ? env.DB.batch(statements) : Promise.reject(new Error('the group batch failed')),
    }
    const response = await handleLaunch({ ...env, DB: db } as never, framed(app, release.id))
    expect(((await response.json()) as { eventsAccepted: boolean }).eventsAccepted).toBe(true)
    expect(await insightRows({ appId: app })).toMatchObject([{ event: 'failed', reason: 'js_error', count: 1 }])
  })

  it('with an execution context, answers first and leaves the group write to waitUntil', async () => {
    const app = freshApp()
    const release = await publish({ appId: app })
    const pending: Promise<unknown>[] = []
    const response = await handleLaunch(env as never, framed(app, release.id), {
      waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
    })
    expect(((await response.json()) as { eventsAccepted: boolean }).eventsAccepted).toBe(true)
    expect(pending).toHaveLength(1)
    await Promise.all(pending)
    expect(await groupsOf(release.id)).toMatchObject([{ key: '8.9.10', reports: 1, failed: 1 }])
  })

  it('a launch with no frames starts no group work', async () => {
    const app = freshApp()
    const release = await publish({ appId: app })
    const pending: Promise<unknown>[] = []
    const request = new Request('https://torq.test/v1/launch', {
      method: 'POST',
      body: JSON.stringify(
        launchBody({ appId: app }, { events: [event(release.id, 'failed', daysAgo(0), 'js_error')] }),
      ),
    })
    await handleLaunch(env as never, request, { waitUntil: (promise: Promise<unknown>) => void pending.push(promise) })
    expect(pending).toHaveLength(0)
  })
})

describe('daily budgets on new rows (hardening-0.5.md, 3)', () => {
  const clear = () =>
    env.DB.batch([
      env.DB.prepare("DELETE FROM usage WHERE day = date('now') AND key LIKE 'new:%'"),
      env.DB.prepare("DELETE FROM settings WHERE key IN ('launch_new_binaries', 'launch_new_embedded_rows')"),
    ])
  const setting = (key: string, value: number) =>
    env.DB.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    )
      .bind(key, String(value))
      .run()
  const spent = async (key: string) =>
    (
      await env.DB.prepare("SELECT value FROM usage WHERE day = date('now') AND key = ?")
        .bind(key)
        .first<{ value: number }>()
    )?.value ?? 0
  const statRows = async (releaseId: string) =>
    (
      await env.DB.prepare('SELECT event, count FROM stats WHERE release_id = ? ORDER BY event')
        .bind(releaseId)
        .all<{ event: string; count: number }>()
    ).results
  const embeddedId = (app: string) => `embedded:${app}:ios:production`

  beforeEach(async () => {
    await clear()
  })
  afterEach(async () => {
    await clear()
  })

  it('records two new builds and not a third, and answers every launch, with no releases', async () => {
    await setting('launch_new_binaries', 2)
    const app = freshApp()
    const answers = []
    for (const version of ['5.0.0/1', '5.0.0/2', '5.0.0/3']) {
      answers.push(await launch({ appId: app }, { binaryVersion: version, events: [event('embedded', 'active')] }))
    }
    expect(answers.map((a) => [a.status, a.body.action, a.body.eventsAccepted])).toEqual([
      [200, 'none', true],
      [200, 'none', true],
      [200, 'none', true],
    ])
    expect(await binaryRow(app, '5.0.0/1')).not.toBeNull()
    expect(await binaryRow(app, '5.0.0/2')).not.toBeNull()
    expect(await binaryRow(app, '5.0.0/3')).toBeNull()
    expect(await spent('new:binaries')).toBe(2)
    // The refused launch's events are still counted.
    expect(await statRows(embeddedId(app))).toEqual([{ event: 'active', count: 3 }])
  })

  it('does the same with releases, and gives a build written under budget its floor at the newest release', async () => {
    const app = freshApp()
    await publish({ appId: app })
    await publish({ appId: app })
    await clear()
    await setting('launch_new_binaries', 2)
    const floor = await newestSeq()
    const first = await launch({ appId: app }, { binaryVersion: '5.0.0/1' })
    await launch({ appId: app }, { binaryVersion: '5.0.0/2' })
    const third = await launch({ appId: app }, { binaryVersion: '5.0.0/3' })
    expect([first.status, third.status]).toEqual([200, 200])
    expect(first.body.action).toBe('none')
    expect(third.body.action).toBe('none')
    expect(await binaryRow(app, '5.0.0/1')).toMatchObject({ launched: 1, min_seq: floor })
    expect(await binaryRow(app, '5.0.0/2')).toMatchObject({ launched: 1, min_seq: floor })
    expect(await binaryRow(app, '5.0.0/3')).toBeNull()
    // A build the server knew before still gets the releases.
    expect((await launch({ appId: app }, { binaryVersion: '1.0.0' })).body.action).toBe('update')
  })

  it('still marks a registered or known build launched when the budget is spent', async () => {
    const app = freshApp()
    await setting('launch_new_binaries', 2)
    expect((await register(registerBody(app, { binaryVersion: '6.0.0/1' }))).status).toBe(201)
    await launch({ appId: app }, { binaryVersion: '5.0.0/1' })
    expect(await spent('new:binaries')).toBe(2)
    expect((await launch({ appId: app }, { binaryVersion: '5.0.0/2' })).status).toBe(200)
    expect(await binaryRow(app, '5.0.0/2')).toBeNull()

    expect(await binaryRow(app, '6.0.0/1')).toMatchObject({ launched: 0 })
    const registered = await launch({ appId: app }, { binaryVersion: '6.0.0/1', statementSeq: 1 })
    expect(registered.status).toBe(200)
    expect(await binaryRow(app, '6.0.0/1')).toMatchObject({ launched: 1, signed_answers: 1 })
    // The update of an existing row is not a new row.
    expect(await spent('new:binaries')).toBe(2)
    // A launched build stays as it was.
    const row = await binaryRow(app, '5.0.0/1')
    await launch({ appId: app }, { binaryVersion: '5.0.0/1' })
    expect(await binaryRow(app, '5.0.0/1')).toEqual(row)
  })

  it('counts a new embedded row against its budget, counts up an existing row, and never budgets a real release', async () => {
    await setting('launch_new_embedded_rows', 2)
    const first = freshApp()
    const second = freshApp()
    const third = freshApp()
    for (const app of [first, second, third]) {
      const { status, body } = await launch({ appId: app }, { events: [event('embedded', 'active')] })
      expect([status, body.eventsAccepted]).toEqual([200, true])
    }
    expect(await statRows(embeddedId(first))).toEqual([{ event: 'active', count: 1 }])
    expect(await statRows(embeddedId(second))).toEqual([{ event: 'active', count: 1 }])
    expect(await statRows(embeddedId(third))).toEqual([])
    expect(await spent('new:embedded')).toBe(2)

    // With the budget spent, an existing row still counts up, and a new event of an existing app is a new row.
    const again = await launch(
      { appId: first },
      { events: [event('embedded', 'active'), event('embedded', 'hook_not_run')] },
    )
    expect(again.body.eventsAccepted).toBe(true)
    expect(await statRows(embeddedId(first))).toEqual([{ event: 'active', count: 2 }])
    expect(await spent('new:embedded')).toBe(2)

    // Rows for a real release are not budgeted.
    const release = await publish({ appId: third })
    const real = await launch({ appId: third }, { events: [event(release.id, 'active'), event('embedded', 'active')] })
    expect(real.body.eventsAccepted).toBe(true)
    expect(await statRows(release.id)).toEqual([{ event: 'active', count: 1 }])
    expect(await statRows(embeddedId(third))).toEqual([])
    expect(await spent('new:embedded')).toBe(2)
  })

  it('offers a build no release published while its row was refused, once its row is written', async () => {
    const app = freshApp()
    await publish({ appId: app })
    await clear()
    await setting('launch_new_binaries', 1)
    await launch({ appId: app }, { binaryVersion: '5.0.0/1' })
    expect((await launch({ appId: app }, { binaryVersion: '5.0.0/2' })).body.action).toBe('none')
    expect(await binaryRow(app, '5.0.0/2')).toBeNull()

    const missed = await publish({ appId: app })
    await setting('launch_new_binaries', 1000)
    const written = await launch({ appId: app }, { binaryVersion: '5.0.0/2' })
    expect(written.body.action).toBe('none')
    expect(await binaryRow(app, '5.0.0/2')).toMatchObject({ launched: 1, min_seq: await newestSeq() })
    expect((await launch({ appId: app }, { binaryVersion: '5.0.0/2' })).body.action).toBe('none')
    // A build with a row from before still gets it.
    const known = await launch({ appId: app }, { binaryVersion: '1.0.0' })
    expect(known.body.bundleUrl).toBe(`/v1/bundles/${missed.sha256}`)
  })
})
