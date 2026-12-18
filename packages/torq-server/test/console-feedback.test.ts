import { env } from './target'
import { beforeEach, describe, expect, it } from 'vitest'
import type { FeedbackExport, ItemResponse } from 'torq-protocol'
import { ADMIN_TOKEN, browserCall, consoleCall, seedMember, type SeededMember } from './console-helpers'
import { auditRows, clearChecks, itemsOf, release, run } from './checks-helpers'
import {
  clearFeedback,
  count,
  installId,
  jpeg,
  png,
  replies,
  reportOf,
  screenshotKeys,
  send,
  setFeedback,
} from './feedback-helpers'
import { freshApp } from './helpers'
import { outbox, sunk, target } from './notify-helpers'
import { seedToken } from './token-helpers'

beforeEach(async () => {
  await clearChecks()
  await clearFeedback()
  await sunk()
  await env.DB.batch([
    env.DB.prepare('DELETE FROM members'),
    env.DB.prepare('DELETE FROM users'),
    env.DB.prepare('DELETE FROM project_settings'),
    env.DB.prepare('DELETE FROM tokens'),
    env.DB.prepare("DELETE FROM settings WHERE key IN ('console_url', 'name')"),
  ])
})

type Who = SeededMember | 'admin'

async function request(who: Who, method: string, path: string, body?: unknown) {
  const response =
    who === 'admin'
      ? await consoleCall(path, {
          method,
          headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      : await browserCall(path, { method, body, cookie: who.cookie })
  // An image answer is read by the test itself, as bytes.
  const isJson = (response.headers.get('content-type') ?? '').includes('json')
  return { status: response.status, body: isJson ? ((await response.clone().json()) as any) : null, response }
}

/** An app with a release and feedback switched on, and one report from it. */
async function reported(options: { screenshot?: Uint8Array; message?: string; install?: string } = {}) {
  const appId = freshApp()
  await release({ appId })
  await setFeedback(appId)
  const install = options.install ?? installId()
  const response = await send(appId, {
    report: reportOf(appId, { installId: install, message: options.message ?? 'The checkout button does nothing' }),
    screenshot: options.screenshot ? { bytes: options.screenshot } : null,
  })
  expect(response.status).toBe(200)
  const { number, replyToken } = (await response.json()) as { number: number; replyToken: string }
  return { appId, install, number, replyToken }
}

const roles = async () => ({
  viewer: await seedMember('viewer'),
  releaser: await seedMember('releaser'),
  owner: await seedMember('owner'),
})

describe('reading a report', () => {
  it('GET item carries the feedback details and the thread, and none for a check item', async () => {
    const { appId, number, install } = await reported({ screenshot: png(321) })
    const viewer = await seedMember('viewer')
    const { status, body } = await request(viewer, 'GET', `/v1/dash/items/${appId}/${number}`)
    expect(status).toBe(200)
    const found = body as ItemResponse
    expect(found.item).toMatchObject({ appId, number, kind: 'feedback', severity: 'report', state: 'open' })
    expect(found.feedback).toMatchObject({
      installId: install,
      platform: 'ios',
      channel: 'production',
      binaryVersion: '1.0.0',
      updateId: null,
      message: 'The checkout button does nothing',
      hasScreenshot: true,
      screenshotBytes: 321,
    })
    expect(found.messages).toMatchObject([
      { author: 'app-user', authorName: null, body: 'The checkout button does nothing' },
    ])
    expect(found.tags).toEqual([])
    // What the app keeps to read replies is not in the answer.
    expect(JSON.stringify(body)).not.toContain('reply')

    const other = freshApp()
    await release({ appId: other })
    await env.DB.prepare(
      `INSERT INTO items (app_id, number, kind, severity, fingerprint, title, first_at, last_at)
       VALUES (?, 1, 'rollout_waiting', 'reminder', ?, 'x', 'now', 'now')`,
    )
      .bind(other, `rollout_waiting:${other}`)
      .run()
    const plain = (await request(viewer, 'GET', `/v1/dash/items/${other}/1`)).body
    expect(plain.feedback).toBeUndefined()
    expect(plain.messages).toBeUndefined()
  })

  it('lists reports in the inbox with kind=feedback, newest first', async () => {
    const one = await reported()
    const two = await reported()
    const viewer = await seedMember('viewer')
    const { body } = await request(viewer, 'GET', '/v1/dash/items?kind=feedback')
    expect(body.items.map((i: any) => [i.appId, i.number])).toEqual([
      [two.appId, 1],
      [one.appId, 1],
    ])
    expect(body.items[0]).toMatchObject({
      kind: 'feedback',
      severity: 'report',
      title: 'The checkout button does nothing',
    })
  })

  it('gives a report the lifecycle of a reminder: a member’s change is item.updated', async () => {
    const { appId, number } = await reported()
    const releaser = await seedMember('releaser')
    expect(
      (await request(releaser, 'POST', `/v1/dash/items/${appId}/${number}`, { state: 'acknowledged' })).status,
    ).toBe(200)
    expect((await request(releaser, 'POST', `/v1/dash/items/${appId}/${number}`, { state: 'resolved' })).status).toBe(
      200,
    )
    expect((await auditRows('item.updated')).map((r) => r.detail)).toMatchObject([
      { appId, number, kind: 'feedback', state: 'acknowledged' },
      { appId, number, kind: 'feedback', state: 'resolved' },
    ])
    // The app sees the state.
    const { replyToken } = (await (await send(appId)).json()) as { replyToken: string }
    expect(((await (await replies(replyToken)).json()) as { state: string }).state).toBe('open')
  })

  it('shows the project’s feedback switch in the project list', async () => {
    const { appId } = await reported()
    const viewer = await seedMember('viewer')
    const { body } = await request(viewer, 'GET', '/v1/dash/projects')
    expect(body.projects.find((p: any) => p.appId === appId)).toMatchObject({ feedbackEnabled: true })
  })
})

describe('POST /v1/dash/items/:appId/:number/messages', () => {
  it('lets a releaser, an owner, the admin token and a releaser service token reply, and not a viewer', async () => {
    const { appId, number } = await reported()
    const path = `/v1/dash/items/${appId}/${number}/messages`
    const { viewer, releaser, owner } = await roles()
    expect((await request(viewer, 'POST', path, { body: 'hi' })).status).toBe(403)
    expect((await request(releaser, 'POST', path, { body: 'one' })).status).toBe(200)
    expect((await request(owner, 'POST', path, { body: 'two' })).status).toBe(200)
    expect((await request('admin', 'POST', path, { body: 'three' })).status).toBe(200)
    const service = await seedToken('svc', 'releaser')
    const viaService = await consoleCall(path, {
      method: 'POST',
      headers: { ...service.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'four' }),
    })
    expect(viaService.status).toBe(200)
    const viewerService = await seedToken('svc', 'viewer')
    const refused = await consoleCall(path, {
      method: 'POST',
      headers: { ...viewerService.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'five' }),
    })
    expect(refused.status).toBe(403)
    // No cookie and no token: refused as unauthorized, once the browser rules are met.
    expect((await browserCall(path, { body: { body: 'six' } })).status).toBe(401)
    expect(await count('SELECT COUNT(*) AS n FROM feedback_messages')).toBe(5)
  })

  it('writes the reply with its author, an item.reply audit row, and the app reads it as the team’s', async () => {
    const { appId, number, replyToken } = await reported()
    const releaser = await seedMember('releaser', { name: 'Riley' })
    const { status, body } = await request(releaser, 'POST', `/v1/dash/items/${appId}/${number}/messages`, {
      body: 'We are looking into it',
    })
    expect(status).toBe(200)
    expect(body.message).toMatchObject({
      author: `user:${releaser.userId}`,
      authorName: 'Riley',
      body: 'We are looking into it',
    })
    expect(new Date(body.message.at).toISOString()).toBe(body.message.at)

    const viewer = await seedMember('viewer')
    const thread = (await request(viewer, 'GET', `/v1/dash/items/${appId}/${number}`)).body as ItemResponse
    expect(thread.messages?.map((m) => [m.author === 'app-user' ? 'app' : m.authorName, m.body])).toEqual([
      ['app', 'The checkout button does nothing'],
      ['Riley', 'We are looking into it'],
    ])
    expect(await auditRows('item.reply')).toEqual([
      {
        actor: `user:${releaser.userId}`,
        action: 'item.reply',
        target: null,
        detail: { appId, number, kind: 'feedback' },
      },
    ])
    const seen = (await (await replies(replyToken)).json()) as { messages: { from: string; body: string }[] }
    expect(seen.messages.map((m) => [m.from, m.body])).toEqual([
      ['you', 'The checkout button does nothing'],
      ['team', 'We are looking into it'],
    ])
    // The app learns nothing about who answered.
    expect(JSON.stringify(seen)).not.toContain('Riley')
    expect(JSON.stringify(seen)).not.toContain(releaser.userId)
  })

  it('names a token’s reply by its actor, and a personal token’s by its member', async () => {
    const { appId, number } = await reported()
    const path = `/v1/dash/items/${appId}/${number}/messages`
    const personal = await seedToken('pat', 'releaser')
    const service = await seedToken('svc', 'releaser')
    const call = (headers: Record<string, string>, body: string) =>
      consoleCall(path, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ body }),
      })
    await call(personal.headers, 'from pat')
    await call(service.headers, 'from svc')
    await request('admin', 'POST', path, { body: 'from admin' })
    const { results } = await env.DB.prepare('SELECT author, body FROM feedback_messages WHERE author <> ? ORDER BY id')
      .bind('app-user')
      .all()
    expect(results).toEqual([
      { author: `user:${personal.userId}`, body: 'from pat' },
      { author: `svc:${service.id}`, body: 'from svc' },
      { author: 'admin-token', body: 'from admin' },
    ])
    expect((await auditRows('item.reply')).map((r) => r.actor)).toEqual([
      `pat:${personal.id}`,
      `svc:${service.id}`,
      'admin-token',
    ])
  })

  it('refuses a bad body, a missing report and an item that takes no reply', async () => {
    const { appId, number } = await reported()
    const owner = await seedMember('owner')
    const path = `/v1/dash/items/${appId}/${number}/messages`
    for (const body of [{}, { body: '' }, { body: '   ' }, { body: 5 }, { body: 'x'.repeat(4001) }, { body: null }]) {
      expect((await request(owner, 'POST', path, body)).status, JSON.stringify(body).slice(0, 30)).toBe(400)
    }
    expect((await request(owner, 'POST', path, { body: 'x'.repeat(4000) })).status).toBe(200)
    expect((await request(owner, 'POST', `/v1/dash/items/${appId}/99/messages`, { body: 'hi' })).status).toBe(404)
    const alert = freshApp()
    await env.DB.prepare(
      `INSERT INTO items (app_id, number, kind, severity, fingerprint, title, first_at, last_at)
       VALUES (?, 1, 'failure_rate', 'alert', ?, 'x', 'now', 'now')`,
    )
      .bind(alert, `failure_rate:${alert}`)
      .run()
    const refused = await request(owner, 'POST', `/v1/dash/items/${alert}/1/messages`, { body: 'hi' })
    expect(refused.status).toBe(409)
    expect(refused.body.error).toBe('conflict')
    expect(await count('SELECT COUNT(*) AS n FROM feedback_messages WHERE body = ?', 'hi')).toBe(0)
    expect((await auditRows('item.reply')).length).toBe(1)
  })

  it('needs the console’s own headers on a cookie request', async () => {
    const { appId, number } = await reported()
    const releaser = await seedMember('releaser')
    const response = await consoleCall(`/v1/dash/items/${appId}/${number}/messages`, {
      method: 'POST',
      headers: { cookie: releaser.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'hi' }),
    })
    expect(response.status).toBe(403)
  })
})

describe('GET /v1/dash/items/:appId/:number/screenshot', () => {
  it('serves the image with its type, nosniff, a sandbox policy and a private cache', async () => {
    const { appId, number } = await reported({ screenshot: png(100) })
    const viewer = await seedMember('viewer')
    const { response, status } = await request(viewer, 'GET', `/v1/dash/items/${appId}/${number}/screenshot`)
    expect(status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('content-security-policy')).toBe('sandbox')
    expect(response.headers.get('cache-control')).toBe('private, max-age=300')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(png(100))
  })

  it('serves a JPEG as image/jpeg, and a PNG sent under the wrong name as a PNG', async () => {
    const appId = freshApp()
    await release({ appId })
    await setFeedback(appId)
    await send(appId, { screenshot: { bytes: jpeg(80), type: 'image/jpeg', name: 'a.jpg' } })
    await send(appId, { screenshot: { bytes: png(80), type: 'image/jpeg', name: 'b.jpg' } })
    const viewer = await seedMember('viewer')
    const first = await request(viewer, 'GET', `/v1/dash/items/${appId}/1/screenshot`)
    const second = await request(viewer, 'GET', `/v1/dash/items/${appId}/2/screenshot`)
    expect([first.response.headers.get('content-type'), second.response.headers.get('content-type')]).toEqual([
      'image/jpeg',
      'image/png',
    ])
  })

  it('answers 404 for a report with no screenshot, no report, or an object of another type', async () => {
    const plain = await reported()
    const viewer = await seedMember('viewer')
    expect((await request(viewer, 'GET', `/v1/dash/items/${plain.appId}/${plain.number}/screenshot`)).status).toBe(404)
    expect((await request(viewer, 'GET', `/v1/dash/items/${plain.appId}/9/screenshot`)).status).toBe(404)
    const shot = await reported({ screenshot: png() })
    const key = (
      await env.DB.prepare('SELECT screenshot_key FROM feedback WHERE screenshot_key IS NOT NULL').first<{
        screenshot_key: string
      }>()
    )?.screenshot_key as string
    // Whatever is stored with another type is never served, so a stored page could never run in the console.
    await env.BUNDLES.put(key, new TextEncoder().encode('<script>alert(1)</script>'), {
      httpMetadata: { contentType: 'text/html' },
    })
    const html = await request(viewer, 'GET', `/v1/dash/items/${shot.appId}/${shot.number}/screenshot`)
    expect(html.status).toBe(404)
    expect(html.response.headers.get('content-type')).not.toContain('html')
    await env.BUNDLES.delete(key)
    expect((await request(viewer, 'GET', `/v1/dash/items/${shot.appId}/${shot.number}/screenshot`)).status).toBe(404)
  })

  it('needs a sign-in', async () => {
    const { appId, number } = await reported({ screenshot: png() })
    expect((await consoleCall(`/v1/dash/items/${appId}/${number}/screenshot`)).status).toBe(401)
    expect((await request('admin', 'GET', `/v1/dash/items/${appId}/${number}/screenshot`)).status).toBe(200)
  })
})

describe('PUT /v1/dash/projects/:appId', () => {
  const put = (who: Who, appId: string, body: unknown) => request(who, 'PUT', `/v1/dash/projects/${appId}`, body)

  it('belongs to owners and the admin token', async () => {
    const appId = freshApp()
    await release({ appId })
    const { viewer, releaser, owner } = await roles()
    expect((await put(viewer, appId, { feedbackEnabled: true })).status).toBe(403)
    expect((await put(releaser, appId, { feedbackEnabled: true })).status).toBe(403)
    const service = await seedToken('svc', 'releaser')
    const viaService = await consoleCall(`/v1/dash/projects/${appId}`, {
      method: 'PUT',
      headers: { ...service.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ feedbackEnabled: true }),
    })
    expect(viaService.status).toBe(403)
    expect((await put(owner, appId, { feedbackEnabled: true })).status).toBe(200)
    expect((await put('admin', appId, { feedbackEnabled: false })).status).toBe(200)
    expect(await count('SELECT COUNT(*) AS n FROM project_settings WHERE feedback_enabled = 0')).toBe(1)
  })

  it('switches feedback on and off, and the device Worker follows', async () => {
    const appId = freshApp()
    await release({ appId })
    const owner = await seedMember('owner')
    expect((await send(appId)).status).toBe(404)
    const on = await put(owner, appId, { feedbackEnabled: true })
    expect(on.body).toEqual({ appId, name: null, feedbackEnabled: true, errorReports: true })
    expect((await send(appId)).status).toBe(200)
    const off = await put(owner, appId, { feedbackEnabled: false })
    expect(off.body).toEqual({ appId, name: null, feedbackEnabled: false, errorReports: true })
    expect((await send(appId)).status).toBe(404)
    // The reports already taken stay.
    expect(await count('SELECT COUNT(*) AS n FROM feedback')).toBe(1)
  })

  it('renames a project, keeps the name when only the switch changes, and clears it with null', async () => {
    const appId = freshApp()
    await release({ appId })
    const owner = await seedMember('owner')
    expect((await put(owner, appId, { name: '  Studio  ' })).body).toEqual({
      appId,
      name: 'Studio',
      feedbackEnabled: false,
      errorReports: true,
    })
    expect((await put(owner, appId, { feedbackEnabled: true })).body).toEqual({
      appId,
      name: 'Studio',
      feedbackEnabled: true,
      errorReports: true,
    })
    expect((await put(owner, appId, { name: null })).body).toEqual({
      appId,
      name: null,
      feedbackEnabled: true,
      errorReports: true,
    })
    const viewer = await seedMember('viewer')
    await put(owner, appId, { name: 'Again' })
    const { body } = await request(viewer, 'GET', '/v1/dash/projects')
    expect(body.projects.find((p: any) => p.appId === appId)).toMatchObject({ name: 'Again', feedbackEnabled: true })
  })

  it('logs only what changed, as project.updated, and nothing for a request that changes nothing', async () => {
    const appId = freshApp()
    await release({ appId })
    const owner = await seedMember('owner')
    await put(owner, appId, { feedbackEnabled: true, name: 'Studio' })
    await put(owner, appId, { feedbackEnabled: true, name: 'Studio' })
    await put(owner, appId, { feedbackEnabled: false })
    await put('admin', appId, { name: null })
    expect((await auditRows('project.updated')).map((r) => [r.actor, r.target, r.detail])).toEqual([
      [`user:${owner.userId}`, null, { appId, name: 'Studio', feedbackEnabled: true }],
      [`user:${owner.userId}`, null, { appId, feedbackEnabled: false }],
      ['admin-token', null, { appId, name: null }],
    ])
  })

  it('switches error reports off and on, beside feedback, in the same upsert and audit row', async () => {
    const appId = freshApp()
    await release({ appId })
    const owner = await seedMember('owner')
    const viewer = await seedMember('viewer')
    const projectOf = async () =>
      (await request(viewer, 'GET', '/v1/dash/projects')).body.projects.find((p: any) => p.appId === appId)
    // An app with no row is on.
    expect(await projectOf()).toMatchObject({ errorReports: true, feedbackEnabled: false })
    const off = await put(owner, appId, { errorReports: false, feedbackEnabled: true })
    expect(off.body).toEqual({ appId, name: null, feedbackEnabled: true, errorReports: false })
    expect(await projectOf()).toMatchObject({ errorReports: false, feedbackEnabled: true })
    // Another field's change keeps the switch.
    expect((await put(owner, appId, { name: 'Studio' })).body).toMatchObject({ errorReports: false })
    expect((await put(owner, appId, { errorReports: true })).body).toMatchObject({ errorReports: true })
    expect(await projectOf()).toMatchObject({ errorReports: true })
    expect((await auditRows('project.updated')).map((r) => r.detail)).toEqual([
      { appId, feedbackEnabled: true, errorReports: false },
      { appId, name: 'Studio' },
      { appId, errorReports: true },
    ])
    // An app that never switched feedback keeps error reports on when a row is first written for its name.
    const other = freshApp()
    await release({ appId: other })
    expect((await put(owner, other, { name: 'Other' })).body).toMatchObject({ errorReports: true })
  })

  it('refuses an unknown project, bad fields, and an empty change', async () => {
    const appId = freshApp()
    await release({ appId })
    const owner = await seedMember('owner')
    expect((await put(owner, freshApp(), { feedbackEnabled: true })).status).toBe(404)
    for (const body of [
      {},
      { feedbackEnabled: 'yes' },
      { feedbackEnabled: 1 },
      { errorReports: 'no' },
      { errorReports: 0 },
      { name: '' },
      { name: '  ' },
      { name: 5 },
      { name: 'x'.repeat(61) },
      { other: 1 },
    ]) {
      expect((await put(owner, appId, body)).status, JSON.stringify(body)).toBe(400)
    }
    expect((await put(owner, appId, { name: 'x'.repeat(60) })).status).toBe(200)
    expect(await count('SELECT COUNT(*) AS n FROM audit WHERE action = ?', 'project.updated')).toBe(1)
  })
})

describe('the feedback limits and retention settings', () => {
  it('PATCH settings changes what the device Worker allows', async () => {
    const { appId } = await reported()
    const owner = await seedMember('owner')
    const patch = await request(owner, 'PATCH', '/v1/dash/settings', { feedbackDailyReports: 2 })
    expect(patch.body.feedbackDailyReports).toBe(2)
    expect((await send(appId)).status).toBe(200)
    expect((await send(appId)).status).toBe(429)
    await request(owner, 'PATCH', '/v1/dash/settings', { feedbackDailyReports: 3 })
    expect((await send(appId)).status).toBe(200)
    await request(owner, 'PATCH', '/v1/dash/settings', { feedbackDailyBytes: 50 })
    expect((await send(appId, { screenshot: { bytes: png(60) } })).status).toBe(429)
    expect(await screenshotKeys()).toEqual([])
  })

  it('reads retention and the caps with their defaults', async () => {
    const owner = await seedMember('owner')
    const { body } = await request(owner, 'GET', '/v1/dash/settings')
    expect(body).toMatchObject({ retentionDays: 180, feedbackDailyReports: 500, feedbackDailyBytes: 209_715_200 })
  })
})

describe('DELETE /v1/dash/feedback', () => {
  const erase = (who: Who, appId: string, install: string) =>
    request(who, 'DELETE', `/v1/dash/feedback?appId=${appId}&installId=${install}`)

  async function more(appId: string, install: string, options: { screenshot?: boolean } = {}) {
    const response = await send(appId, {
      report: reportOf(appId, { installId: install, message: 'again' }),
      screenshot: options.screenshot ? { bytes: png(50) } : null,
    })
    expect(response.status).toBe(200)
    return ((await response.json()) as { number: number }).number
  }

  it('belongs to owners and the admin token', async () => {
    const { appId, install } = await reported()
    const { viewer, releaser, owner } = await roles()
    expect((await erase(viewer, appId, install)).status).toBe(403)
    expect((await erase(releaser, appId, install)).status).toBe(403)
    expect(await count('SELECT COUNT(*) AS n FROM feedback')).toBe(1)
    expect((await erase(owner, appId, install)).body).toEqual({ erased: 1 })
    const again = await reported()
    expect((await erase('admin', again.appId, again.install)).body).toEqual({ erased: 1 })
    expect(
      (await browserCall(`/v1/dash/feedback?appId=${appId}&installId=${install}`, { method: 'DELETE' })).status,
    ).toBe(401)
  })

  it('erases an install’s reports, threads, tags, items and screenshots, and no one else’s', async () => {
    const { appId, install, number, replyToken } = await reported({ screenshot: png() })
    await more(appId, install, { screenshot: true })
    await more(appId, install)
    const stay = await more(appId, installId(), { screenshot: true })
    const elsewhere = await reported({ screenshot: png(), install })
    const releaser = await seedMember('releaser')
    await request(releaser, 'POST', `/v1/dash/items/${appId}/${number}/messages`, { body: 'looking' })
    await request(releaser, 'POST', `/v1/dash/items/${appId}/${number}`, { addTags: ['billing'] })
    expect(await screenshotKeys()).toHaveLength(4)

    const owner = await seedMember('owner')
    const result = await erase(owner, appId, install)
    expect(result.body).toEqual({ erased: 3 })

    const left = await itemsOf(appId)
    expect(left.map((i) => i.number)).toEqual([stay])
    expect(await count('SELECT COUNT(*) AS n FROM feedback WHERE install_id = ?', install)).toBe(1)
    expect(
      await count(
        'SELECT COUNT(*) AS n FROM feedback_messages WHERE item_id IN (SELECT id FROM items WHERE app_id = ?)',
        appId,
      ),
    ).toBe(1)
    expect(await count('SELECT COUNT(*) AS n FROM item_tags')).toBe(0)
    // The two screenshots that stay: the other install's, and the same install's report to another app.
    expect(await screenshotKeys()).toHaveLength(2)
    const kept = await env.DB.prepare('SELECT screenshot_key FROM feedback WHERE screenshot_key IS NOT NULL').all<{
      screenshot_key: string
    }>()
    expect((await screenshotKeys()).sort()).toEqual(kept.results.map((r) => r.screenshot_key).sort())
    // The app can no longer read the thread, and the other app’s report is intact.
    expect((await replies(replyToken)).status).toBe(404)
    const viewer = await seedMember('viewer')
    expect((await request(viewer, 'GET', `/v1/dash/items/${appId}/${number}`)).status).toBe(404)
    expect((await request(viewer, 'GET', `/v1/dash/items/${elsewhere.appId}/${elsewhere.number}`)).status).toBe(200)
    expect((await request(viewer, 'GET', `/v1/dash/items/${appId}/${stay}/screenshot`)).status).toBe(200)
  })

  it('logs it as feedback.erased with the counts, and nothing when there was nothing to erase', async () => {
    const { appId, install } = await reported()
    await more(appId, install)
    const owner = await seedMember('owner')
    await erase(owner, appId, install)
    expect((await erase(owner, appId, install)).body).toEqual({ erased: 0 })
    expect((await erase(owner, appId, installId())).body).toEqual({ erased: 0 })
    expect(await auditRows('feedback.erased')).toEqual([
      {
        actor: `user:${owner.userId}`,
        action: 'feedback.erased',
        target: null,
        detail: { appId, installId: install, erased: 2 },
      },
    ])
  })

  it('erases an install’s reports in rounds when there are more than 500, screenshots included', async () => {
    const appId = freshApp()
    await release({ appId })
    const install = installId()
    const at = new Date().toISOString()
    const statements = Array.from({ length: 520 }, (_, i) => [
      env.DB.prepare(
        `INSERT INTO items (app_id, number, kind, severity, title, first_at, last_at) VALUES (?, ?, 'feedback', 'report', 't', ?, ?)`,
      ).bind(appId, i + 1, at, at),
      env.DB.prepare(
        `INSERT INTO feedback (item_id, install_id, reply_token_hash, platform, channel, binary_version, message, screenshot_key, screenshot_bytes, created_at)
         VALUES (last_insert_rowid(), ?, ?, 'ios', 'production', '1.0.0', 'm', ?, 1, ?)`,
      ).bind(install, `bulk-${appId}-${i}`, i < 3 ? `feedback/${crypto.randomUUID()}` : null, at),
      env.DB.prepare(
        'INSERT INTO feedback_messages (item_id, author, body, created_at) VALUES (last_insert_rowid(), ?, ?, ?)',
      ).bind('app-user', 'm', at),
    ])
    await env.DB.batch(statements.flat())
    const keys = (
      await env.DB.prepare('SELECT screenshot_key FROM feedback WHERE screenshot_key IS NOT NULL').all<{
        screenshot_key: string
      }>()
    ).results.map((r) => r.screenshot_key)
    await Promise.all(keys.map((key) => env.BUNDLES.put(key, png(), { httpMetadata: { contentType: 'image/png' } })))
    const owner = await seedMember('owner')
    expect((await erase(owner, appId, install)).body).toEqual({ erased: 520 })
    expect(await count('SELECT COUNT(*) AS n FROM feedback')).toBe(0)
    expect(await count('SELECT COUNT(*) AS n FROM items')).toBe(0)
    expect(await count('SELECT COUNT(*) AS n FROM feedback_messages')).toBe(0)
    expect(await screenshotKeys()).toEqual([])
    expect((await auditRows('feedback.erased')).map((r) => r.detail?.erased)).toEqual([500, 20])
  })

  it('needs both an app id and an install id', async () => {
    const owner = await seedMember('owner')
    expect((await request(owner, 'DELETE', '/v1/dash/feedback')).status).toBe(400)
    expect((await request(owner, 'DELETE', '/v1/dash/feedback?appId=x')).status).toBe(400)
    expect((await request(owner, 'DELETE', '/v1/dash/feedback?installId=x')).status).toBe(400)
  })

  it('leaves the other items of the app alone', async () => {
    const { appId, install } = await reported()
    await env.DB.prepare(
      `INSERT INTO items (app_id, number, kind, severity, fingerprint, title, first_at, last_at)
       VALUES (?, 50, 'failure_rate', 'alert', ?, 'alert', 'now', 'now')`,
    )
      .bind(appId, `failure_rate:${appId}`)
      .run()
    const owner = await seedMember('owner')
    await erase(owner, appId, install)
    expect((await itemsOf(appId)).map((i) => i.kind)).toEqual(['failure_rate'])
  })
})

describe('GET /v1/dash/feedback/:appId/:number/export', () => {
  const exported = (who: Who, appId: string, number: number) =>
    request(who, 'GET', `/v1/dash/feedback/${appId}/${number}/export`)

  it('belongs to owners and the admin token', async () => {
    const { appId, number } = await reported()
    const { viewer, releaser, owner } = await roles()
    expect((await exported(viewer, appId, number)).status).toBe(403)
    expect((await exported(releaser, appId, number)).status).toBe(403)
    expect((await exported(owner, appId, number)).status).toBe(200)
    expect((await exported('admin', appId, number)).status).toBe(200)
  })

  it('returns the report, its thread, its tags and the screenshot’s address as a download', async () => {
    const { appId, number, install } = await reported({ screenshot: png() })
    const releaser = await seedMember('releaser', { name: 'Riley' })
    await request(releaser, 'POST', `/v1/dash/items/${appId}/${number}/messages`, { body: 'looking' })
    await request(releaser, 'POST', `/v1/dash/items/${appId}/${number}`, { addTags: ['crash'] })
    const owner = await seedMember('owner')
    const { body, response } = await exported(owner, appId, number)
    const found = body as FeedbackExport
    expect(found.item).toMatchObject({ appId, number, kind: 'feedback' })
    expect(found.feedback).toMatchObject({ installId: install, hasScreenshot: true })
    expect(found.messages.map((m) => m.body)).toEqual(['The checkout button does nothing', 'looking'])
    expect(found.tags).toEqual(['crash'])
    expect(found.screenshotUrl).toBe(`https://console.test/v1/dash/items/${appId}/${number}/screenshot`)
    expect(response.headers.get('content-disposition')).toBe(`attachment; filename="feedback-${appId}-${number}.json"`)
    expect(JSON.stringify(body)).not.toContain('reply_token')
  })

  it('has no screenshot address when the report has none, and 404 for what is not a report', async () => {
    const { appId, number } = await reported()
    const owner = await seedMember('owner')
    expect((await exported(owner, appId, number)).body.screenshotUrl).toBeNull()
    expect((await exported(owner, appId, 99)).status).toBe(404)
    const alert = freshApp()
    await env.DB.prepare(
      `INSERT INTO items (app_id, number, kind, severity, fingerprint, title, first_at, last_at)
       VALUES (?, 1, 'failure_rate', 'alert', ?, 'x', 'now', 'now')`,
    )
      .bind(alert, `failure_rate:${alert}`)
      .run()
    expect((await exported(owner, alert, 1)).status).toBe(404)
  })
})

describe('reports in notifications', () => {
  it('sends a report once to the targets that take reports, with its title and a link to it', async () => {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO settings (key, value) VALUES ('console_url', 'https://console.test')",
    ).run()
    const reports = await target({ kind: 'slack', severities: 'report' })
    const alertsOnly = await target({ kind: 'slack', severities: 'alert' })
    const { appId, number } = await reported({ message: 'The checkout button does nothing\nIt just spins' })
    const now = new Date()
    await run(now)
    const sent = await sunk()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.url).toContain(reports)
    const text = JSON.parse(sent[0]?.body as string).text as string
    expect(text).toContain('[Torq] The checkout button does nothing')
    expect(text).not.toContain('It just spins')
    expect(text).toContain(`<https://console.test/inbox/${appId}/${number}|Open report>`)
    expect(await outbox(alertsOnly)).toEqual([])
    await run(new Date(now.getTime() + 25 * 3_600_000))
    expect(await sunk()).toEqual([])
    expect(await outbox(reports)).toHaveLength(1)
  })

  it('escapes what the app user typed for the channel it goes to', async () => {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO settings (key, value) VALUES ('console_url', 'https://console.test')",
    ).run()
    await target({ kind: 'slack', severities: 'report' })
    await target({ kind: 'discord', severities: 'report' })
    await reported({ message: 'Hi <!channel> & <http://x|y> @everyone `code`' })
    await run(new Date())
    const sent = await sunk()
    expect(sent).toHaveLength(2)
    const bodies = sent.map((r) => JSON.parse(r.body))
    const slackText = bodies.find((b) => b.text)?.text as string
    // A zero-width space after the `:` of `://` keeps the typed address from making a link (#244).
    expect(slackText).toContain('Hi &lt;!channel&gt; &amp; &lt;http:\u200b//x|y&gt; @everyone `code`')
    expect(slackText).not.toContain('<!channel>')
    const discord = bodies.find((b) => b.content)
    expect(discord.allowed_mentions).toEqual({ parse: [] })
    expect(discord.content).toContain('\\`code\\`')
    expect(discord.content).not.toContain('<!channel>')
  })

  it('sends nothing for a report taken while no target takes reports, and a target added later gets only new ones', async () => {
    await reported()
    const now = new Date()
    await run(now)
    const late = await target({ kind: 'slack', severities: 'report' })
    await run(new Date(now.getTime() + 15 * 60_000))
    expect(await sunk()).toEqual([])
    await reported()
    await run(new Date(now.getTime() + 30 * 60_000))
    expect(await sunk()).toHaveLength(1)
    expect(await outbox(late)).toHaveLength(1)
  })
})

describe('the inbox keeps reports apart from checks', () => {
  it('a run neither resolves nor touches a report', async () => {
    const { appId, number } = await reported()
    for (let i = 0; i < 3; i += 1) await run(new Date(Date.now() + i * 900_000))
    const row = await env.DB.prepare('SELECT state, clean_runs FROM items WHERE app_id = ? AND number = ?')
      .bind(appId, number)
      .first()
    expect(row).toEqual({ state: 'open', clean_runs: 0 })
  })
})
