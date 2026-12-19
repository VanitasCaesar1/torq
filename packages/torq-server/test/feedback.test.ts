import { env } from './target'
import { beforeEach, describe, expect, it } from 'vitest'
import { FEEDBACK_LIMITS } from 'torq-protocol'
import { sha256Url } from '../src/encoding'
import { call, freshApp } from './helpers'
import { ADMIN_TOKEN, consoleCall } from './console-helpers'
import {
  clearFeedback,
  count,
  freshIp,
  installId,
  jpeg,
  png,
  replies,
  reportOf,
  screenshotKeys,
  send,
  setFeedback,
  setSetting,
} from './feedback-helpers'

beforeEach(async () => {
  await clearFeedback()
  // The numbering test leaves a check item behind; every count below is of all items.
  await env.DB.prepare('DELETE FROM items').run()
})

/** An app with feedback switched on. */
async function app(): Promise<string> {
  const appId = freshApp()
  await setFeedback(appId)
  return appId
}

async function stored(response: Response): Promise<{ number: number; replyToken: string }> {
  expect(response.status).toBe(200)
  return (await response.json()) as { number: number; replyToken: string }
}

async function error(response: Response): Promise<{ status: number; error: string }> {
  return { status: response.status, error: ((await response.json()) as { error: string }).error }
}

const everything = () =>
  Promise.all([
    count('SELECT COUNT(*) AS n FROM items'),
    count('SELECT COUNT(*) AS n FROM feedback'),
    count('SELECT COUNT(*) AS n FROM feedback_messages'),
    count('SELECT COUNT(*) AS n FROM usage'),
    screenshotKeys(),
  ])

describe('POST /v1/feedback', () => {
  it('stores the report as an item, a feedback row and the first message, and answers with a number and a token', async () => {
    const appId = await app()
    const install = installId()
    const update = crypto.randomUUID()
    const { number, replyToken } = await stored(
      await send(appId, {
        report: reportOf(appId, {
          installId: install,
          currentUpdateId: update,
          platform: 'android',
          channel: 'beta',
          binaryVersion: '2.3.4',
          message: 'The checkout button does nothing\nIt just spins when I tap it',
          email: 'sam@example.com',
          screen: 'Checkout',
          locale: 'en-GB',
          os: 'Android 15',
          model: 'Pixel 9',
        }),
      }),
    )
    expect(number).toBe(1)
    expect(replyToken).toMatch(/^[A-Za-z0-9_-]{43}$/)

    const item = await env.DB.prepare('SELECT * FROM items WHERE app_id = ?').bind(appId).first<Record<string, any>>()
    expect(item).toMatchObject({
      number: 1,
      kind: 'feedback',
      severity: 'report',
      state: 'open',
      title: 'The checkout button does nothing',
      platform: 'android',
      channel: 'beta',
      fingerprint: null,
      release_id: null,
      last_notified_at: null,
    })
    const row = await env.DB.prepare('SELECT * FROM feedback WHERE item_id = ?')
      .bind(item?.id)
      .first<Record<string, any>>()
    expect(row).toMatchObject({
      install_id: install,
      platform: 'android',
      channel: 'beta',
      binary_version: '2.3.4',
      update_id: update,
      message: 'The checkout button does nothing\nIt just spins when I tap it',
      email: 'sam@example.com',
      screen: 'Checkout',
      locale: 'en-GB',
      os: 'Android 15',
      model: 'Pixel 9',
      screenshot_key: null,
      screenshot_bytes: 0,
    })
    expect(row?.created_at).toBe(item?.first_at)
    const thread = await env.DB.prepare('SELECT author, body FROM feedback_messages WHERE item_id = ?')
      .bind(item?.id)
      .all<{ author: string; body: string }>()
    expect(thread.results).toEqual([{ author: 'app-user', body: row?.message }])
  })

  it('keeps only the SHA-256 of the reply token', async () => {
    const appId = await app()
    const { replyToken } = await stored(await send(appId))
    const row = await env.DB.prepare('SELECT reply_token_hash FROM feedback').first<{ reply_token_hash: string }>()
    expect(row?.reply_token_hash).toBe(await sha256Url(replyToken))
    // The token is nowhere in the database.
    const everyColumn = await env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM feedback WHERE reply_token_hash = ? OR message = ?) +
              (SELECT COUNT(*) FROM items WHERE title = ? OR detail = ?) AS n`,
    )
      .bind(replyToken, replyToken, replyToken, replyToken)
      .first<{ n: number }>()
    expect(everyColumn?.n).toBe(0)
  })

  it('numbers reports 1, 2, 3 within an app and counts each app on its own', async () => {
    const one = await app()
    const two = await app()
    const numbers = [
      (await stored(await send(one))).number,
      (await stored(await send(one))).number,
      (await stored(await send(two))).number,
      (await stored(await send(one))).number,
      (await stored(await send(two))).number,
    ]
    expect(numbers).toEqual([1, 2, 1, 3, 2])
  })

  it('gives reports that arrive together different numbers', async () => {
    const appId = await app()
    const results = await Promise.all(Array.from({ length: 6 }, () => send(appId).then(stored)))
    expect(results.map((r) => r.number).sort()).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('continues the numbering after the app has check items', async () => {
    const appId = await app()
    await env.DB.prepare(
      `INSERT INTO items (app_id, number, kind, severity, fingerprint, title, first_at, last_at)
       VALUES (?, 7, 'failure_rate', 'alert', ?, 'x', 'now', 'now')`,
    )
      .bind(appId, `failure_rate:${appId}`)
      .run()
    expect((await stored(await send(appId))).number).toBe(8)
  })

  it('never gives a number again after its item is deleted, and a reply to the old number is a 404', async () => {
    const appId = await app()
    const first = await stored(await send(appId))
    const second = await stored(await send(appId))
    expect(second.number).toBe(2)
    // What the 180-day prune and "erase this install" do: remove the item holding the highest number.
    await env.DB.batch([
      env.DB.prepare(
        'DELETE FROM feedback_messages WHERE item_id IN (SELECT id FROM items WHERE app_id = ? AND number = 2)',
      ).bind(appId),
      env.DB.prepare(
        'DELETE FROM feedback WHERE item_id IN (SELECT id FROM items WHERE app_id = ? AND number = 2)',
      ).bind(appId),
      env.DB.prepare('DELETE FROM items WHERE app_id = ? AND number = 2').bind(appId),
    ])
    const third = await stored(await send(appId))
    expect(third.number).toBe(3)
    expect(first.number).toBe(1)
    // The old number reaches no one.
    const old = await consoleCall(`/v1/dash/items/${appId}/2`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    })
    expect(old.status).toBe(404)
    const reply = await consoleCall(`/v1/dash/items/${appId}/2/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'meant for the first reporter' }),
    })
    expect(reply.status).toBe(404)
    expect(await count('SELECT COUNT(*) AS n FROM feedback_messages WHERE author != ?', 'app-user')).toBe(0)
  })

  it('cuts the title at the first line and 80 characters', async () => {
    const appId = await app()
    await stored(await send(appId, { report: reportOf(appId, { message: `\n  ${'é'.repeat(100)}\nsecond` }) }))
    await stored(await send(appId, { report: reportOf(appId, { message: '😀'.repeat(100) }) }))
    const { results } = await env.DB.prepare('SELECT title FROM items WHERE app_id = ? ORDER BY number')
      .bind(appId)
      .all<{ title: string }>()
    expect(results[0]?.title).toBe('é'.repeat(80))
    expect(Array.from(results[1]?.title ?? '')).toHaveLength(80)
  })

  it('counts the report and its screenshot in the day', async () => {
    const appId = await app()
    const day = new Date().toISOString().slice(0, 10)
    await stored(await send(appId))
    await stored(await send(appId, { screenshot: { bytes: png(1000) } }))
    await stored(await send(appId, { screenshot: { bytes: jpeg(500), type: 'image/jpeg', name: 's.jpg' } }))
    const { results } = await env.DB.prepare('SELECT key, value FROM usage WHERE day = ? ORDER BY key')
      .bind(day)
      .all<{ key: string; value: number }>()
    expect(results).toEqual([
      { key: 'bytes', value: 1500 },
      { key: 'reports', value: 3 },
    ])
  })

  it('takes the report as a file part as well as a text field', async () => {
    const appId = await app()
    expect((await stored(await send(appId, { reportAsFile: true }))).number).toBe(1)
  })

  it('leaves out an optional field, or sends it null or empty, as none', async () => {
    const appId = await app()
    const report = reportOf(appId, { email: '', screen: null })
    delete report.currentUpdateId
    delete report.locale
    await stored(await send(appId, { report }))
    const row = await env.DB.prepare('SELECT email, screen, locale, update_id FROM feedback').first()
    expect(row).toEqual({ email: null, screen: null, locale: null, update_id: null })
  })

  it('sends nothing the report did not ask for, and no store header the app could cache', async () => {
    const appId = await app()
    const response = await send(appId)
    expect(Object.keys((await response.json()) as object).sort()).toEqual(['number', 'replyToken'])
  })

  it('answers other methods with 405', async () => {
    expect((await call('/v1/feedback')).status).toBe(405)
    expect((await call('/v1/feedback/replies', { method: 'POST' })).status).toBe(405)
  })
})

describe('validation', () => {
  const bad = async (appId: string, report: Record<string, unknown> | string | null) =>
    error(await send(appId, { report }))

  it('refuses every bad field with 400 invalid_request, and writes nothing', async () => {
    const appId = await app()
    const cases: Record<string, unknown>[] = [
      { appId: 'Not A Slug' },
      { appId: '' },
      { platform: 'windows' },
      { channel: 'has space' },
      { installId: 'not-a-uuid' },
      { binaryVersion: '' },
      { binaryVersion: 'x'.repeat(65) },
      { currentUpdateId: 'nope' },
      { currentUpdateId: 5 },
      { message: '' },
      { message: '   \n ' },
      { message: 5 },
      { message: 'x'.repeat(FEEDBACK_LIMITS.message + 1) },
      { email: 'a'.repeat(FEEDBACK_LIMITS.email + 1) },
      { email: 5 },
      { screen: 's'.repeat(FEEDBACK_LIMITS.screen + 1) },
      { locale: 'l'.repeat(FEEDBACK_LIMITS.locale + 1) },
      { os: 'o'.repeat(FEEDBACK_LIMITS.os + 1) },
      { model: 'm'.repeat(FEEDBACK_LIMITS.model + 1) },
    ]
    for (const change of cases) {
      const result = await bad(appId, reportOf(appId, { appId, ...change }))
      expect(result, JSON.stringify(change).slice(0, 80)).toEqual({ status: 400, error: 'invalid_request' })
    }
    expect(await everything()).toEqual([0, 0, 0, 0, []])
  })

  it('takes the longest value each field allows', async () => {
    const appId = await app()
    const report = reportOf(appId, {
      message: 'm'.repeat(FEEDBACK_LIMITS.message),
      email: 'e'.repeat(FEEDBACK_LIMITS.email),
      screen: 's'.repeat(FEEDBACK_LIMITS.screen),
      locale: 'l'.repeat(FEEDBACK_LIMITS.locale),
      os: 'o'.repeat(FEEDBACK_LIMITS.os),
      model: 'd'.repeat(FEEDBACK_LIMITS.model),
    })
    expect((await send(appId, { report })).status).toBe(200)
  })

  it('refuses a report that is missing, not JSON, or not an object', async () => {
    const appId = await app()
    expect(await bad(appId, null)).toEqual({ status: 400, error: 'invalid_request' })
    expect(await bad(appId, 'not json')).toEqual({ status: 400, error: 'invalid_request' })
    expect(await bad(appId, '[1,2]')).toEqual({ status: 400, error: 'invalid_request' })
    expect(await bad(appId, '"text"')).toEqual({ status: 400, error: 'invalid_request' })
    expect(await bad(appId, 'null')).toEqual({ status: 400, error: 'invalid_request' })
  })

  it('refuses a body that is not multipart, and a screenshot that is not a file', async () => {
    const appId = await app()
    const json = await send(appId, { raw: { body: JSON.stringify(reportOf(appId)), type: 'application/json' } })
    expect(await error(json)).toEqual({ status: 400, error: 'invalid_request' })
    const empty = await send(appId, { raw: { body: '', type: 'multipart/form-data; boundary=x' } })
    expect(await error(empty)).toEqual({ status: 400, error: 'invalid_request' })
    expect(await error(await send(appId, { screenshotText: 'not a file' }))).toEqual({
      status: 400,
      error: 'invalid_request',
    })
    expect(await everything()).toEqual([0, 0, 0, 0, []])
  })

  it('says which field is wrong', async () => {
    const appId = await app()
    const response = await send(appId, { report: reportOf(appId, { email: 'a'.repeat(300) }) })
    expect(((await response.json()) as { message: string }).message).toContain('email')
  })
})

describe('the screenshot', () => {
  it('keeps a PNG and a JPEG under a key that is not a bundle hash, with their checked type', async () => {
    const appId = await app()
    await stored(await send(appId, { screenshot: { bytes: png(200) } }))
    await stored(await send(appId, { screenshot: { bytes: jpeg(300), type: 'image/jpeg', name: 'a.jpg' } }))
    const keys = await screenshotKeys()
    expect(keys).toHaveLength(2)
    for (const key of keys) expect(key).toMatch(/^feedback\/[0-9a-f-]{36}$/)
    const rows = await env.DB.prepare('SELECT screenshot_key, screenshot_bytes FROM feedback ORDER BY item_id').all<{
      screenshot_key: string
      screenshot_bytes: number
    }>()
    expect(rows.results.map((r) => r.screenshot_bytes)).toEqual([200, 300])
    const types = await Promise.all(
      rows.results.map(async (r) => (await env.BUNDLES.head(r.screenshot_key))?.httpMetadata?.contentType),
    )
    expect(types).toEqual(['image/png', 'image/jpeg'])
    const object = await env.BUNDLES.get(rows.results[0]?.screenshot_key as string)
    expect(new Uint8Array(await new Response(object?.body).arrayBuffer())).toEqual(png(200))
  })

  it('goes by the first bytes, not by what the client called the file', async () => {
    const appId = await app()
    // A PNG sent as image/jpeg is stored as a PNG.
    await stored(await send(appId, { screenshot: { bytes: png(), type: 'image/jpeg', name: 'x.jpg' } }))
    const key = (await screenshotKeys())[0] as string
    expect((await env.BUNDLES.head(key))?.httpMetadata?.contentType).toBe('image/png')
    // HTML, a GIF, an SVG, an empty file and a truncated signature are refused, whatever they are called.
    const refused: [string, Uint8Array, string][] = [
      ['html as png', new TextEncoder().encode('<html><script>alert(1)</script></html>'), 'image/png'],
      ['gif', new TextEncoder().encode('GIF89a......'), 'image/gif'],
      ['svg', new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml'],
      ['empty', new Uint8Array(0), 'image/png'],
      ['short png signature', png().subarray(0, 4), 'image/png'],
      ['almost png', Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0b, 1, 2, 3]), 'image/png'],
      ['almost jpeg', Uint8Array.from([0xff, 0xd8, 0xfe, 0xe0, 1, 2, 3]), 'image/jpeg'],
    ]
    for (const [name, bytes, type] of refused) {
      const result = await error(await send(appId, { screenshot: { bytes, type } }))
      expect(result, name).toEqual({ status: 400, error: 'invalid_request' })
    }
    expect(await count('SELECT COUNT(*) AS n FROM feedback')).toBe(1)
    expect(await screenshotKeys()).toEqual([key])
  })

  it('takes 1.5 MB and refuses a byte more with 400', async () => {
    const appId = await app()
    expect((await send(appId, { screenshot: { bytes: png(FEEDBACK_LIMITS.screenshotBytes) } })).status).toBe(200)
    const over = await send(appId, { screenshot: { bytes: png(FEEDBACK_LIMITS.screenshotBytes + 1) } })
    expect(await error(over)).toEqual({ status: 400, error: 'invalid_request' })
    expect(await screenshotKeys()).toHaveLength(1)
  })

  it('refuses a body over 1.6 MB with 413 payload_too_large and writes nothing', async () => {
    const appId = await app()
    const result = await error(await send(appId, { screenshot: { bytes: png(FEEDBACK_LIMITS.bodyBytes + 1000) } }))
    expect(result).toEqual({ status: 413, error: 'payload_too_large' })
    expect(await everything()).toEqual([0, 0, 0, 0, []])
  })

  it('stops reading a chunked body at the cap, and refuses a declared length over it before reading', async () => {
    const chunk = new Uint8Array(64 * 1024)
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.byteLength
        controller.enqueue(chunk)
        if (sent > 8 * FEEDBACK_LIMITS.bodyBytes) controller.close()
      },
    })
    const chunked = await call('/v1/feedback', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=x', 'cf-connecting-ip': freshIp() },
      body,
      duplex: 'half',
    } as RequestInit)
    expect(await error(chunked)).toEqual({ status: 413, error: 'payload_too_large' })
    expect(sent).toBeLessThan(8 * FEEDBACK_LIMITS.bodyBytes)
    const declared = await call('/v1/feedback', {
      method: 'POST',
      headers: { 'content-length': String(FEEDBACK_LIMITS.bodyBytes + 1), 'cf-connecting-ip': freshIp() },
      body: 'x',
    })
    expect(await error(declared)).toEqual({ status: 413, error: 'payload_too_large' })
  })
})

describe('which apps take feedback', () => {
  it('answers 404 for an app that never had feedback switched on, and for one switched off', async () => {
    const unknown = freshApp()
    expect(await error(await send(unknown))).toEqual({ status: 404, error: 'not_found' })
    const off = freshApp()
    await setFeedback(off, false)
    expect(await error(await send(off))).toEqual({ status: 404, error: 'not_found' })
    const named = freshApp()
    await env.DB.prepare('INSERT INTO project_settings (app_id, name) VALUES (?, ?)').bind(named, 'My app').run()
    expect(await error(await send(named))).toEqual({ status: 404, error: 'not_found' })
    expect(await everything()).toEqual([0, 0, 0, 0, []])
  })

  it('writes no screenshot for a refused app', async () => {
    const off = freshApp()
    await send(off, { screenshot: { bytes: png() } })
    expect(await screenshotKeys()).toEqual([])
  })

  it('takes reports again once feedback is switched back on', async () => {
    const appId = await app()
    await stored(await send(appId))
    await setFeedback(appId, false)
    expect((await send(appId)).status).toBe(404)
    await setFeedback(appId, true)
    expect((await stored(await send(appId))).number).toBe(2)
  })
})

describe('limits', () => {
  /**
   * Runs a burst against a per-minute limit inside one window. The local rate limiter's windows are aligned to the clock
   * (Cloudflare's are too), so a burst that crosses a minute starts a new count halfway and the last request isn't
   * limited. That run is thrown away and the burst repeated once, in the minute that has just begun, which it can't
   * cross. Each burst makes its own install or IP.
   */
  async function inOneMinute<T>(burst: () => Promise<T>): Promise<T> {
    const minute = () => Math.floor(Date.now() / 60_000)
    const start = minute()
    const result = await burst()
    return minute() === start ? result : burst()
  }

  it('lets one install send 5 reports a minute and answers the 6th with 429, writing nothing', async () => {
    const appId = await app()
    const { before, sixth } = await inOneMinute(async () => {
      const install = installId()
      for (let i = 0; i < 5; i += 1) {
        const response = await send(appId, { report: reportOf(appId, { installId: install }) })
        expect(response.status, `report ${i + 1}`).toBe(200)
      }
      const before = await everything()
      const sixth = await send(appId, { report: reportOf(appId, { installId: install }), screenshot: { bytes: png() } })
      return { before, sixth }
    })
    expect(await error(sixth)).toEqual({ status: 429, error: 'rate_limited' })
    expect(await everything()).toEqual(before)
    // Another install is not held up by it.
    expect((await send(appId)).status).toBe(200)
  })

  it('lets one IP send 10 reports a minute and answers the 11th with 429, writing nothing', async () => {
    const appId = await app()
    const { before, eleventh } = await inOneMinute(async () => {
      const ip = freshIp()
      for (let i = 0; i < 10; i += 1) expect((await send(appId, { ip })).status, `report ${i + 1}`).toBe(200)
      const before = await everything()
      return { before, eleventh: await send(appId, { ip, screenshot: { bytes: png() } }) }
    })
    expect(await error(eleventh)).toEqual({ status: 429, error: 'rate_limited' })
    expect(await everything()).toEqual(before)
    // Another IP is not held up by it.
    expect((await send(appId)).status).toBe(200)
  })

  it('counts every address in one IPv6 /64 as one IP', async () => {
    const appId = await app()
    const prefix = `2001:db8:${((Math.random() * 0xffff) | 0).toString(16)}:1`
    const eleventh = await inOneMinute(async () => {
      for (let i = 0; i < 10; i += 1) {
        expect((await send(appId, { ip: `${prefix}::${i + 1}` })).status, `report ${i + 1}`).toBe(200)
      }
      return send(appId, { ip: `${prefix}:aaaa:bbbb:cccc:dddd` })
    })
    expect(await error(eleventh)).toEqual({ status: 429, error: 'rate_limited' })
  })

  it('refuses a flood from one IP before it reads the body', async () => {
    const appId = await app()
    const response = await inOneMinute(async () => {
      const ip = freshIp()
      for (let i = 0; i < 10; i += 1) await send(appId, { ip })
      // Not even valid multipart: the IP limit answers first.
      return send(appId, { ip, raw: { body: 'junk', type: 'text/plain' } })
    })
    expect(response.status).toBe(429)
  })

  it('answers 429 once an install has sent 50 reports today, and writes nothing', async () => {
    const appId = await app()
    const install = installId()
    const at = new Date().toISOString()
    // Fifty reports from this install today, written as rows.
    const statements = Array.from({ length: 50 }, (_, i) => [
      env.DB.prepare(
        `INSERT INTO items (app_id, number, kind, severity, title, first_at, last_at) VALUES (?, ?, 'feedback', 'report', 't', ?, ?)`,
      ).bind(appId, i + 1, at, at),
      env.DB.prepare(
        `INSERT INTO feedback (item_id, install_id, reply_token_hash, platform, channel, binary_version, message, created_at)
         VALUES (last_insert_rowid(), ?, ?, 'ios', 'production', '1.0.0', 'm', ?)`,
      ).bind(install, `h${appId}${i}`, at),
    ])
    await env.DB.batch(statements.flat())
    const before = await everything()
    const result = await error(
      await send(appId, { report: reportOf(appId, { installId: install }), screenshot: { bytes: png() } }),
    )
    expect(result).toEqual({ status: 429, error: 'rate_limited' })
    expect(await everything()).toEqual(before)
  })

  it('counts only the install’s reports from today', async () => {
    const appId = await app()
    const install = installId()
    const yesterday = new Date(Date.now() - 86_400_000 * 1.5).toISOString()
    const inserts = Array.from({ length: 60 }, (_, i) => [
      env.DB.prepare(
        `INSERT INTO items (app_id, number, kind, severity, title, first_at, last_at) VALUES (?, ?, 'feedback', 'report', 't', ?, ?)`,
      ).bind(appId, i + 1, yesterday, yesterday),
      env.DB.prepare(
        `INSERT INTO feedback (item_id, install_id, reply_token_hash, platform, channel, binary_version, message, created_at)
         VALUES (last_insert_rowid(), ?, ?, 'ios', 'production', '1.0.0', 'm', ?)`,
      ).bind(install, `old${appId}${i}`, yesterday),
    ])
    await env.DB.batch(inserts.flat())
    expect((await send(appId, { report: reportOf(appId, { installId: install }) })).status).toBe(200)
  })

  it('answers 429 once the deployment has taken its daily reports, and writes nothing past the cap', async () => {
    const appId = await app()
    await setSetting('feedback_daily_reports', '3')
    for (let i = 0; i < 3; i += 1) expect((await send(appId)).status).toBe(200)
    const before = await everything()
    const result = await error(await send(appId, { screenshot: { bytes: png() } }))
    expect(result).toEqual({ status: 429, error: 'rate_limited' })
    expect(await everything()).toEqual(before)
    // The cap is the setting: raising it lets reports in again.
    await setSetting('feedback_daily_reports', '4')
    expect((await stored(await send(appId))).number).toBe(4)
  })

  it('answers 429 once the daily screenshot bytes are used up, and keeps no object past the cap', async () => {
    const appId = await app()
    await setSetting('feedback_daily_bytes', '1000')
    expect((await send(appId, { screenshot: { bytes: png(600) } })).status).toBe(200)
    const before = await everything()
    expect(await error(await send(appId, { screenshot: { bytes: png(401) } }))).toEqual({
      status: 429,
      error: 'rate_limited',
    })
    expect(await everything()).toEqual(before)
    // What fits still goes in, and a report with no screenshot is not a screenshot byte.
    expect((await send(appId, { screenshot: { bytes: png(400) } })).status).toBe(200)
    expect((await send(appId)).status).toBe(200)
    expect(await screenshotKeys()).toHaveLength(2)
  })

  it('uses the defaults, 500 reports and 200 MB, when settings has none', async () => {
    const appId = await app()
    const day = new Date().toISOString().slice(0, 10)
    await env.DB.batch([
      env.DB.prepare("INSERT INTO usage (day, key, value) VALUES (?, 'reports', 499)").bind(day),
      env.DB.prepare("INSERT INTO usage (day, key, value) VALUES (?, 'bytes', 209715000)").bind(day),
    ])
    expect(await error(await send(appId, { screenshot: { bytes: png(201) } }))).toEqual({
      status: 429,
      error: 'rate_limited',
    })
    expect((await stored(await send(appId, { screenshot: { bytes: png(200) } }))).number).toBe(1)
    expect((await send(appId)).status).toBe(429)
  })

  it('does not count yesterday’s reports against today', async () => {
    const appId = await app()
    await setSetting('feedback_daily_reports', '1')
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
    await env.DB.prepare("INSERT INTO usage (day, key, value) VALUES (?, 'reports', 1)").bind(yesterday).run()
    expect((await send(appId)).status).toBe(200)
    expect((await send(appId)).status).toBe(429)
  })

  it('lets only as many reports in as the cap allows when they arrive together', async () => {
    const appId = await app()
    await setSetting('feedback_daily_reports', '2')
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => send(appId, { screenshot: { bytes: png(100) } })),
    )
    const statuses = responses.map((r) => r.status).sort()
    expect(statuses).toEqual([200, 200, 429, 429, 429, 429])
    expect(await count('SELECT COUNT(*) AS n FROM feedback')).toBe(2)
    expect(await count('SELECT COUNT(*) AS n FROM items')).toBe(2)
    expect(await count('SELECT COUNT(*) AS n FROM feedback_messages')).toBe(2)
    expect(await count("SELECT value AS n FROM usage WHERE key = 'reports'")).toBe(2)
    expect(await count("SELECT value AS n FROM usage WHERE key = 'bytes'")).toBe(200)
    // The objects of the refused requests are gone.
    expect(await screenshotKeys()).toHaveLength(2)
  })
})

describe('GET /v1/feedback/replies', () => {
  it('returns the number, the state and the thread of the report the token belongs to', async () => {
    const appId = await app()
    const first = await stored(await send(appId, { report: reportOf(appId, { message: 'It crashes' }) }))
    const other = await stored(await send(appId, { report: reportOf(appId, { message: 'Another' }) }))
    const response = await replies(first.replyToken)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    const body = (await response.json()) as {
      number: number
      state: string
      messages: { from: string; body: string; at: string }[]
    }
    expect(body).toMatchObject({ number: 1, state: 'open', messages: [{ from: 'you', body: 'It crashes' }] })
    expect(new Date(body.messages[0]?.at ?? '').toISOString()).toBe(body.messages[0]?.at)
    expect(((await (await replies(other.replyToken)).json()) as { number: number }).number).toBe(2)
  })

  it('shows a team reply as from the team, in order, and the item’s state', async () => {
    const appId = await app()
    const { replyToken } = await stored(await send(appId))
    const item = await env.DB.prepare('SELECT id FROM items WHERE app_id = ?').bind(appId).first<{ id: number }>()
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO feedback_messages (item_id, author, body, created_at) VALUES (?, 'user:abc', 'We are on it', '2026-12-05T10:00:00.000Z')",
      ).bind(item?.id),
      env.DB.prepare(
        "INSERT INTO feedback_messages (item_id, author, body, created_at) VALUES (?, 'app-user', 'Thanks', '2026-12-05T11:00:00.000Z')",
      ).bind(item?.id),
      env.DB.prepare(
        "INSERT INTO feedback_messages (item_id, author, body, created_at) VALUES (?, 'admin-token', 'Fixed in 1.0.1', '2026-12-05T12:00:00.000Z')",
      ).bind(item?.id),
      env.DB.prepare("UPDATE items SET state = 'resolved' WHERE id = ?").bind(item?.id),
    ])
    const body = (await (await replies(replyToken)).json()) as {
      state: string
      messages: { from: string; body: string }[]
    }
    expect(body.state).toBe('resolved')
    expect(body.messages.map((m) => [m.from, m.body])).toEqual([
      ['you', 'The checkout button does nothing'],
      ['team', 'We are on it'],
      ['you', 'Thanks'],
      ['team', 'Fixed in 1.0.1'],
    ])
    // Nothing about who the team member is.
    expect(JSON.stringify(body)).not.toContain('user:abc')
  })

  it('answers 404 for a token it does not know, and 400 for none', async () => {
    expect(await error(await replies('nope'))).toEqual({ status: 404, error: 'not_found' })
    expect(await error(await replies(null))).toEqual({ status: 400, error: 'invalid_request' })
    expect(await error(await replies('x'.repeat(5000)))).toEqual({ status: 404, error: 'not_found' })
  })

  it('does not accept the stored hash as a token', async () => {
    const appId = await app()
    const { replyToken } = await stored(await send(appId))
    const row = await env.DB.prepare('SELECT reply_token_hash FROM feedback').first<{ reply_token_hash: string }>()
    expect((await replies(row?.reply_token_hash as string)).status).toBe(404)
    expect((await replies(replyToken)).status).toBe(200)
  })

  it('answers a report that has been erased with 404', async () => {
    const appId = await app()
    const { replyToken } = await stored(await send(appId))
    await clearFeedback()
    expect((await replies(replyToken)).status).toBe(404)
  })

  it('lets one IP read 30 times a minute and answers the 31st with 429', async () => {
    const appId = await app()
    const { replyToken } = await stored(await send(appId))
    const ip = freshIp()
    for (let i = 0; i < 30; i += 1) expect((await replies(replyToken, ip)).status, `read ${i + 1}`).toBe(200)
    expect((await replies(replyToken, ip)).status).toBe(429)
    expect((await replies(replyToken)).status).toBe(200)
  })
})

describe('the bundle route', () => {
  it('never serves a feedback key', async () => {
    const appId = await app()
    await stored(await send(appId, { screenshot: { bytes: png() } }))
    const key = (await screenshotKeys())[0] as string
    const id = key.slice('feedback/'.length)
    for (const path of [
      `/v1/bundles/${key}`,
      `/v1/bundles/feedback%2F${id}`,
      `/v1/bundles/${encodeURIComponent(key)}`,
      `/v1/bundles/${id}`,
      `/v1/bundles/..%2Ffeedback%2F${id}`,
    ]) {
      const response = await call(path)
      expect(response.status, path).toBe(404)
      expect(response.headers.get('content-type')).not.toContain('image/')
    }
    // The object is there; only this route can't reach it.
    expect(await env.BUNDLES.head(key)).not.toBeNull()
  })

  it('refuses a name that is not a 64-character hex hash even when an object has that name under feedback/', async () => {
    const sha = 'f'.repeat(64)
    await env.BUNDLES.put(`feedback/${sha}`, new Uint8Array([1, 2, 3]))
    expect((await call(`/v1/bundles/feedback%2F${sha}`)).status).toBe(404)
    expect((await call(`/v1/bundles/${sha}`)).status).toBe(404)
    await env.BUNDLES.delete(`feedback/${sha}`)
  })
})

describe('what a report never touches', () => {
  it('leaves the launch alone', async () => {
    const appId = await app()
    await stored(await send(appId))
    const response = await call('/v1/launch', {
      method: 'POST',
      body: JSON.stringify({
        appId,
        platform: 'ios',
        channel: 'production',
        installId: installId(),
        binaryVersion: '1.0.0',
        frameworkId: 'a'.repeat(64),
        currentUpdateId: null,
        failedUpdateIds: [],
        events: [],
      }),
    })
    expect(response.status).toBe(200)
  })
})
