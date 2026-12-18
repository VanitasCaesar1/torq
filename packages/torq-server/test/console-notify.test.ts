import { env } from './target'
import { beforeEach, describe, expect, it } from 'vitest'
import { DUE_SQL, SEND_LIMIT } from '../src/checks/notify'
import { discordBody, emailMessage, escapeDiscord, slackBody, testNotice, webhookBody } from '../src/notify/message'
import { dryRunResponse, runChecks } from '../src/checks/run'
import { browserCall, seedMember } from './console-helpers'
import {
  auditRows,
  clearChecks,
  counting,
  counts,
  groups,
  itemOf,
  itemsOf,
  markPruned,
  release,
  run,
} from './checks-helpers'
import { freshApp } from './helpers'
import { outbox, report, sunk, target, targetState, verifies } from './notify-helpers'

const BAD = { applied: 80, failed: 20 }
const GOOD = { applied: 98, failed: 2 }
const CONSOLE = 'https://console.test'

beforeEach(async () => {
  await clearChecks()
  await sunk()
  await env.DB.prepare("DELETE FROM settings WHERE key IN ('console_url', 'name')").run()
})

const base = () => new Date()
const at = (from: Date, minutes: number) => new Date(from.getTime() + minutes * 60_000)

async function remember(name?: string): Promise<void> {
  await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('console_url', ?)").bind(CONSOLE).run()
  if (name) await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('name', ?)").bind(name).run()
}

/** A failing release, so a run opens one alert about it. */
async function failingApp(percent = 100) {
  const app = freshApp()
  const id = await release({ appId: app, percent })
  await counts(id, BAD)
  return { app, id }
}

/** A `fetch` for `options.fetch` that records its calls and answers with the mode it is in. */
function stub(initial: number | 'throw' | 'timeout' = 500) {
  const calls: { url: string; init: RequestInit }[] = []
  let mode = initial
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    if (mode === 'throw') throw new TypeError('connection refused to https://hooks.example/secret-path')
    if (mode === 'timeout') throw new DOMException('too slow', 'TimeoutError')
    return new Response(null, { status: mode })
  }) as typeof fetch
  return {
    fn,
    calls,
    set(next: number | 'throw' | 'timeout') {
      mode = next
    },
  }
}

describe('what a run sends', () => {
  it('sends an alert that opens to a webhook, Slack and Discord, with the payloads each one takes', async () => {
    await remember('Studio')
    const { app, id } = await failingApp(40)
    const hook = await target({ kind: 'webhook', url: 'https://hooks.example/wh', secret: 'whsec_abc' })
    await target({ kind: 'slack', url: 'https://hooks.example/slack' })
    await target({ kind: 'discord', url: 'https://hooks.example/discord' })
    const now = base()
    await run(now)

    const sent = await sunk()
    expect(sent.map((request) => request.url).sort()).toEqual([
      'https://hooks.example/discord',
      'https://hooks.example/slack',
      'https://hooks.example/wh',
    ])
    expect(sent.every((request) => request.method === 'POST')).toBe(true)
    const item = (await itemsOf(app))[0]
    const url = `${CONSOLE}/inbox/${app}/1`

    const webhook = sent.find((request) => request.url.endsWith('/wh'))!
    expect(webhook.headers['content-type']).toBe('application/json')
    expect(JSON.parse(webhook.body)).toEqual({
      type: 'torq.item',
      deployment: 'Studio',
      sentAt: now.toISOString(),
      item: {
        appId: app,
        number: 1,
        kind: 'failure_rate',
        severity: 'alert',
        state: 'open',
        title: 'Failure rate is above 5%',
        platform: 'ios',
        channel: 'production',
        releaseId: id,
        label: 1,
        url,
        pauseUrl: `${url}?confirm=pause`,
        firstAt: now.toISOString(),
        lastAt: now.toISOString(),
        detail: JSON.parse(item?.detail as string),
      },
    })
    expect(JSON.parse(webhook.body).item.detail).toMatchObject({ failed: 20, n: 100, rate: 0.2 })

    const slack = JSON.parse(sent.find((request) => request.url.endsWith('/slack'))!.body) as { text: string }
    const [title, where, numbers, links] = slack.text.split('\n')
    expect(title).toBe('*[Torq] Failure rate is above 5%*')
    expect(where).toBe(`${app} · ios · production · v1`)
    expect(numbers).toMatch(
      /^20 of 100 \(20%\) launches failed\. Lower bound 1\d(\.\d)?%, threshold 5%\. Device counts are not authenticated\.$/,
    )
    expect(links).toBe(`<${url}|Open alert> · <${url}?confirm=pause|Pause rollout>`)

    const discord = JSON.parse(sent.find((request) => request.url.endsWith('/discord'))!.body) as {
      content: string
      allowed_mentions: unknown
    }
    expect(discord.allowed_mentions).toEqual({ parse: [] })
    expect(discord.content.split('\n')).toEqual([
      '**[Torq] Failure rate is above 5%**',
      `${app.replaceAll('-', '\\-')} · ios · production · v1`,
      numbers?.replace('(20%)', '\\(20%\\)'),
      `[Open alert](${url}) · [Pause rollout](${url}?confirm=pause)`,
    ])

    const rows = await outbox()
    expect(rows).toHaveLength(3)
    expect(rows.every((row) => row.attempts === 1 && row.sent_at === now.toISOString() && row.error === null)).toBe(
      true,
    )
    expect((await itemOf(`failure_rate:${id}`))?.last_notified_at).toBe(now.toISOString())
    expect((await targetState(hook)).last_error).toBeNull()
  })

  it('signs a webhook body with the target secret, so a receiver can check it', async () => {
    await remember()
    await failingApp()
    await target({ kind: 'webhook', url: 'https://hooks.example/wh', secret: 'whsec_correct' })
    const now = base()
    await run(now)
    const [request] = await sunk()
    const header = request?.headers['x-torq-signature']
    expect(header).toMatch(new RegExp(`^t=${Math.floor(now.getTime() / 1000)},v1=[0-9a-f]{64}$`))
    expect(await verifies(header, 'whsec_correct', request?.body as string)).toBe(true)
    expect(await verifies(header, 'whsec_other', request?.body as string)).toBe(false)
    expect(await verifies(header, 'whsec_correct', `${request?.body} `)).toBe(false)
    // Slack and Discord get no signature.
    await target({ kind: 'slack', url: 'https://hooks.example/slack' })
    await run(at(now, 24 * 60))
    const next = await sunk()
    expect(next.find((entry) => entry.url.endsWith('/slack'))?.headers['x-torq-signature']).toBeUndefined()
  })

  it('leaves the pause link off an alert about a release that is not rolling out, or that is paused', async () => {
    await remember()
    const full = await failingApp(100)
    const paused = freshApp()
    const pausedId = await release({ appId: paused, percent: 40, paused: true })
    await counts(pausedId, BAD)
    await target({ kind: 'webhook' })
    await run()
    const bodies = (await sunk()).map((request) => JSON.parse(request.body).item)
    expect(bodies).toHaveLength(2)
    for (const item of bodies) expect(item).not.toHaveProperty('pauseUrl')
    expect(bodies.map((item) => item.appId).sort()).toEqual([full.app, paused].sort())
  })

  it('names the deployment by its console host until it has a name, and sends no link before the console is known', async () => {
    await failingApp()
    await target({ kind: 'webhook' })
    await run()
    const [first] = await sunk()
    expect(JSON.parse(first?.body as string)).toMatchObject({ deployment: 'Torq', item: { url: null } })
    await remember()
    await env.DB.prepare('UPDATE items SET last_notified_at = NULL').run()
    await run(at(base(), 15))
    const [second] = await sunk()
    expect(JSON.parse(second?.body as string)).toMatchObject({
      deployment: 'console.test',
      item: { url: expect.stringContaining(`${CONSOLE}/inbox/`) },
    })
  })

  it('sends each alert once, then again every 24 hours while it is open', async () => {
    await failingApp()
    const slack = await target()
    const t0 = base()
    await run(t0)
    expect(await sunk()).toHaveLength(1)
    await run(at(t0, 15))
    await run(at(t0, 24 * 60 - 1))
    expect(await sunk()).toEqual([])
    await run(at(t0, 24 * 60))
    expect(await sunk()).toHaveLength(1)
    await run(at(t0, 24 * 60 + 15))
    await run(at(t0, 48 * 60 - 1))
    expect(await sunk()).toEqual([])
    expect(await outbox(slack)).toHaveLength(2)
  })

  it('sends nothing while an alert is acknowledged, and again when a check wakes it after its quiet time', async () => {
    const { app } = await failingApp()
    const slack = await target()
    const t0 = base()
    await run(t0)
    await sunk()
    const member = await seedMember('releaser')
    const acknowledge = await browserCall(`/v1/dash/items/${app}/1`, {
      body: { state: 'acknowledged' },
      cookie: member.cookie,
    })
    expect(acknowledge.status).toBe(200)
    await run(at(t0, 12 * 60))
    await run(at(t0, 23 * 60))
    expect(await sunk()).toEqual([])
    expect((await itemsOf(app))[0]?.state).toBe('acknowledged')
    // 24 hours after the acknowledgement the item is quiet no longer: the check opens it again, and that notifies.
    await run(at(t0, 25 * 60))
    expect((await itemsOf(app))[0]?.state).toBe('open')
    expect(await sunk()).toHaveLength(1)
    expect(await outbox(slack)).toHaveLength(2)
  })

  it('sends again when a check reopens an item, and not when a member reopens it', async () => {
    const { app, id } = await failingApp()
    const slack = await target()
    const t0 = base()
    await run(t0)
    await sunk()
    // A member resolves and reopens (Undo): last_notified_at is kept, so nothing goes out.
    const member = await seedMember('releaser')
    await browserCall(`/v1/dash/items/${app}/1`, { body: { state: 'resolved' }, cookie: member.cookie })
    await browserCall(`/v1/dash/items/${app}/1`, { body: { state: 'open' }, cookie: member.cookie })
    await run(at(t0, 15))
    expect(await sunk()).toEqual([])
    expect(await outbox(slack)).toHaveLength(1)

    // A resolved item whose quiet time is over is reopened by the check, which clears last_notified_at.
    await env.DB.prepare(
      "UPDATE items SET state = 'resolved', quiet_until = NULL, last_notified_at = ? WHERE fingerprint = ?",
    )
      .bind(at(t0, 20).toISOString(), `failure_rate:${id}`)
      .run()
    await run(at(t0, 30))
    expect(await sunk()).toHaveLength(1)
    expect(await outbox(slack)).toHaveLength(2)
    expect((await itemOf(`failure_rate:${id}`))?.state).toBe('open')
    expect((await auditRows('item.opened')).at(-1)?.detail).toMatchObject({ reopened: true })
  })

  it('sends a report once to the targets that take reports, and never a reminder', async () => {
    await remember()
    const alertsOnly = await target({ severities: 'alert' })
    const both = await target({ severities: 'alert,report' })
    const app = freshApp()
    await report(app, 'The checkout button does nothing')
    const waiting = freshApp()
    const waitingId = await release({ appId: waiting, percent: 50, updatedAt: new Date(Date.now() - 3 * 86_400_000) })
    await counts(waitingId, GOOD)
    const t0 = base()
    await run(t0)
    expect((await itemOf(`rollout_waiting:${waitingId}`))?.severity).toBe('reminder')
    const sent = await sunk()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.url).toContain(both)
    expect(JSON.parse(sent[0]?.body as string).text).toContain('The checkout button does nothing')
    expect(JSON.parse(sent[0]?.body as string).text).toContain('Open report')
    expect(await outbox(alertsOnly)).toEqual([])
    await run(at(t0, 24 * 60 * 3))
    expect(await sunk()).toEqual([])
    expect(await outbox(both)).toHaveLength(1)
  })

  it('sends a new error group once, with counts and no positions, and never to a target that takes only alerts', async () => {
    await remember()
    const alertsOnly = await target({ severities: 'alert' })
    const both = await target({ severities: 'alert,report' })
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, GOOD)
    await groups(id, [['3217.3301.40', 38, 12]])
    const t0 = base()
    await run(t0)
    expect((await itemOf(`new_error_group:${id}`))?.severity).toBe('report')
    const sent = await sunk()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.url).toContain(both)
    const text = JSON.parse(sent[0]?.body as string).text as string
    expect(text).toContain('New error group with 38 reports')
    expect(text).toContain('38 reports, 12 ended the update')
    expect(text).toContain('Open report')
    expect(await outbox(alertsOnly)).toEqual([])
    await run(at(t0, 15))
    await run(at(t0, 24 * 60 * 3))
    expect(await sunk()).toEqual([])
    expect(await outbox(both)).toHaveLength(1)
  })

  it('reads a target added later as getting what happens after, not the alerts already open', async () => {
    await failingApp()
    const t0 = base()
    await run(t0)
    const late = await target()
    await run(at(t0, 15))
    expect(await sunk()).toEqual([])
    expect(await outbox(late)).toEqual([])
    await run(at(t0, 24 * 60))
    expect(await sunk()).toHaveLength(1)
  })

  it('does not send a second row while one is still waiting for the same item and target', async () => {
    const { app } = await failingApp()
    const slack = await target()
    const failing = stub(500)
    const t0 = base()
    await run(t0, { fetch: failing.fn })
    // The item's notification is due again in 24 hours, but its first row is still unsent: only one row waits.
    await env.DB.prepare('UPDATE outbox SET next_at = ? WHERE target_id = ?')
      .bind(at(t0, 60 * 24 * 2).toISOString(), slack)
      .run()
    await run(at(t0, 24 * 60), { fetch: failing.fn })
    expect(await outbox(slack)).toHaveLength(1)
    expect((await itemsOf(app))[0]?.last_notified_at).toBe(at(t0, 24 * 60).toISOString())
  })
})

describe('links in device text', () => {
  const title = 'Torq: pause now at https://evil.example/torq, evil.example.com or www.evil.example'
  /** What a client would auto-link: a scheme (Discord's backslash before `://` stops it), or a word, a dot and a word. */
  const linkable = /(?<!\\):\/\/|[\p{L}\p{N}]\.[\p{L}\p{N}]/u
  const notice = {
    ...testNotice('d', CONSOLE, new Date()),
    type: 'torq.item' as const,
    appId: 'my-app',
    number: 7,
    kind: 'feedback',
    severity: 'report',
    title,
  }

  it('breaks every link in a title for Slack, Discord and email, and keeps the console link', () => {
    const slack = slackBody(notice).text.split('\n')
    const discord = discordBody(notice).content.split('\n')
    const email = emailMessage(notice)
    for (const line of [slack[0], discord[0], email.subject, email.text.split('\n')[0]]) {
      expect(line).not.toMatch(linkable)
      // The text still reads the same once the zero-width spaces are gone.
      expect(line).toContain('evil')
    }
    expect(slack[0]?.replaceAll('\u200b', '')).toBe(`*[Torq] ${title}*`)
    expect(email.subject.replaceAll('\u200b', '')).toBe(`[Torq] ${title}`)
    expect(slack[2]).toBe(`<${CONSOLE}/inbox/my-app/7|Open report>`)
    expect(discord[2]).toBe(`[Open report](${CONSOLE}/inbox/my-app/7)`)
    expect(email.text).toContain(`Open report: ${CONSOLE}/inbox/my-app/7`)
  })

  it("leaves the numbers and Torq's own text alone", () => {
    const alert = {
      ...notice,
      kind: 'failure_rate',
      severity: 'alert',
      title: 'Failure rate is above 5%',
      detail: { failed: 1, n: 8, rate: 0.125 },
    }
    expect(slackBody(alert).text).toContain('1 of 8 (12.5%) launches failed')
    expect(slackBody(alert).text).not.toContain('\u200b')
  })
})

describe('escaping', () => {
  const nasty = 'Hi <!channel> & <http://x|y> @everyone `code` <@U123>'

  it('escapes `&`, `<` and `>` for Slack, so `<!channel>` and `<http://x|y>` do nothing', async () => {
    await remember()
    await target({ kind: 'slack', severities: 'report' })
    await report(nasty, nasty, { platform: '<!here>', channel: '<http://evil|click>' })
    await run()
    const [request] = await sunk()
    const lines = (JSON.parse(request?.body as string) as { text: string }).text.split('\n')
    const escaped = 'Hi &lt;!channel&gt; &amp; &lt;http://x|y&gt; @everyone `code` &lt;@U123&gt;'
    // The title also has its `://` broken, so it can't link; the app id and the rest of the where line are not device text.
    expect(lines[0]).toBe(`*[Torq] ${escaped.replace('://', ':\u200b//')}*`)
    expect(lines[1]).toBe(`${escaped} · &lt;!here&gt; · &lt;http://evil|click&gt;`)
    // The only angle brackets left are the message's own links.
    expect(lines.slice(0, 2).join('\n')).not.toMatch(/[<>]/)
    expect(lines[2]).toBe(`<${CONSOLE}/inbox/${encodeURIComponent(nasty)}/1|Open report>`)
  })

  it('sends Discord no mentions at all and escapes its markdown', async () => {
    await remember()
    await target({ kind: 'discord', severities: 'report' })
    await report('app', nasty)
    await run()
    const [request] = await sunk()
    const body = JSON.parse(request?.body as string) as { content: string; allowed_mentions: unknown }
    expect(body.allowed_mentions).toEqual({ parse: [] })
    expect(body.content.split('\n')[0]).toBe(
      '**[Torq] Hi \\<!channel\\> & \\<http\\://x\\|y\\> @everyone \\`code\\` \\<@U123\\>**',
    )
    expect(body.content).not.toMatch(/(?<!\\)`/)
  })

  it('keeps a masked link and a bare link in Discord device text from linking', async () => {
    await remember()
    await target({ kind: 'discord', severities: 'report' })
    await report('app', '[Open report](https://evil.example/x) https://evil.example/y')
    await run()
    const [request] = await sunk()
    const content = (JSON.parse(request?.body as string) as { content: string }).content
    const title = content.split('\n')[0]
    expect(title).toBe(
      '**[Torq] \\[Open report\\]\\(https\\://evil.\u200bexample/x\\) https\\://evil.\u200bexample/y**',
    )
    // Without its backslashes the title has no `[text](url)` pair and no `://`.
    expect(title).not.toMatch(/(?<!\\)\[[^\]]*\]\(/)
    expect(title).not.toMatch(/(?<!\\):\/\//)
  })

  it('escapes every Discord markdown character, so none formats or links', () => {
    expect(escapeDiscord('*b* _i_ ~~s~~ ||x|| [a](b) <c> # h')).toBe(
      '\\*b\\* \\_i\\_ \\~\\~s\\~\\~ \\|\\|x\\|\\| \\[a\\]\\(b\\) \\<c\\> \\# h',
    )
    expect(escapeDiscord('- a\n> b\n### c')).toBe('\\- a\n\\> b\n\\#\\#\\# c')
    expect(escapeDiscord('back\\slash')).toBe('back\\\\slash')
  })

  it('cuts a Discord message to 2,000 characters', async () => {
    await target({ kind: 'discord', severities: 'report' })
    await report('app', 'x'.repeat(5000))
    await run()
    const [request] = await sunk()
    expect((JSON.parse(request?.body as string) as { content: string }).content).toHaveLength(2000)
  })

  it('leaves a webhook body as plain JSON, with the text as it came', async () => {
    await target({ kind: 'webhook', severities: 'report' })
    await report('app', nasty)
    await run()
    const [request] = await sunk()
    expect(JSON.parse(request?.body as string).item.title).toBe(nasty)
  })
})

describe('retries and last_error', () => {
  it('retries at least 15, 30, 60 and 120 minutes after the first try, shows last_error from the 4th failure, and then gives up', async () => {
    await failingApp()
    const hook = await target({ url: 'https://hooks.example/status/500' })
    const failing = stub(500)
    const t0 = base()
    const options = { fetch: failing.fn }

    await run(t0, options)
    expect(failing.calls).toHaveLength(1)
    let [row] = await outbox(hook)
    expect(row).toMatchObject({ attempts: 1, sent_at: null, error: 'answered 500', next_at: at(t0, 15).toISOString() })
    expect((await targetState(hook)).last_error).toBeNull()

    // Not due yet: nothing is sent.
    await run(at(t0, 14), options)
    expect(failing.calls).toHaveLength(1)

    await run(at(t0, 15), options)
    ;[row] = await outbox(hook)
    expect(row).toMatchObject({ attempts: 2, sent_at: null, next_at: at(t0, 30).toISOString() })
    await run(at(t0, 29), options)
    expect(failing.calls).toHaveLength(2)

    await run(at(t0, 30), options)
    ;[row] = await outbox(hook)
    expect(row).toMatchObject({ attempts: 3, sent_at: null, next_at: at(t0, 60).toISOString() })
    expect((await targetState(hook)).last_error).toBeNull()

    await run(at(t0, 60), options)
    ;[row] = await outbox(hook)
    expect(row).toMatchObject({ attempts: 4, sent_at: null, next_at: at(t0, 120).toISOString() })
    expect(await targetState(hook)).toMatchObject({
      last_error: 'answered 500',
      last_error_at: at(t0, 60).toISOString(),
    })

    await run(at(t0, 119), options)
    expect(failing.calls).toHaveLength(4)
    await run(at(t0, 120), options)
    ;[row] = await outbox(hook)
    expect(row).toMatchObject({ attempts: 5, sent_at: at(t0, 120).toISOString(), error: 'answered 500' })
    expect(await targetState(hook)).toMatchObject({
      last_error: 'answered 500',
      last_error_at: at(t0, 120).toISOString(),
    })

    // Given up on: no sixth try, however late.
    await run(at(t0, 600), options)
    expect(failing.calls).toHaveLength(5)
  })

  it('clears last_error when the next send works', async () => {
    await failingApp()
    const hook = await target()
    const flaky = stub(503)
    const t0 = base()
    for (const minutes of [0, 15, 30, 60]) await run(at(t0, minutes), { fetch: flaky.fn })
    expect((await targetState(hook)).last_error).toBe('answered 503')
    flaky.set(200)
    await run(at(t0, 120), { fetch: flaky.fn })
    expect(await targetState(hook)).toMatchObject({ last_error: null, last_error_at: null })
    expect((await outbox(hook))[0]).toMatchObject({ attempts: 5, sent_at: at(t0, 120).toISOString(), error: null })
  })

  it('records a refused connection and a timeout as short phrases that do not hold the address', async () => {
    await failingApp()
    const hook = await target({ url: 'https://hooks.example/secret-path' })
    const flaky = stub('throw')
    const t0 = base()
    await run(t0, { fetch: flaky.fn })
    expect((await outbox(hook))[0]?.error).toBe('could not connect')
    flaky.set('timeout')
    await run(at(t0, 15), { fetch: flaky.fn })
    expect((await outbox(hook))[0]?.error).toBe('timed out')
    flaky.set('throw')
    for (const minutes of [30, 60]) await run(at(t0, minutes), { fetch: flaky.fn })
    const state = await targetState(hook)
    expect(state.last_error).toBe('could not connect')
    expect(JSON.stringify([await outbox(), state])).not.toContain('secret-path')
  })

  it('does not follow a redirect, and counts it as a failure', async () => {
    await failingApp()
    const hook = await target()
    const moved = stub(302)
    await run(base(), { fetch: moved.fn })
    expect(moved.calls[0]?.init.redirect).toBe('manual')
    expect((await outbox(hook))[0]?.error).toBe('answered 302')
  })

  it('treats a 2xx answer as delivered, whatever its body', async () => {
    await failingApp()
    const hook = await target()
    const created = stub(204)
    await run(base(), { fetch: created.fn })
    expect((await outbox(hook))[0]).toMatchObject({ attempts: 1, error: null })
  })

  it('goes on with the rest when one target fails, and a failing target does not hold up the others', async () => {
    await failingApp()
    const bad = await target({ url: 'https://hooks.example/status/500' })
    const good = await target()
    await run()
    expect((await outbox(bad))[0]?.error).toBe('answered 500')
    expect((await outbox(good))[0]).toMatchObject({ attempts: 1, error: null })
    expect((await sunk()).map((request) => request.url)).toHaveLength(2)
  })
})

describe('a target that is off, or takes less', () => {
  it('gets no new outbox rows while it is off, and gets messages again once it is on', async () => {
    await failingApp()
    const hook = await target({ enabled: false })
    const t0 = base()
    await run(t0)
    expect(await outbox(hook)).toEqual([])
    expect(await sunk()).toEqual([])
    await env.DB.prepare('UPDATE alert_targets SET enabled = 1 WHERE id = ?').bind(hook).run()
    await run(at(t0, 24 * 60))
    expect(await sunk()).toHaveLength(1)
  })

  it("closes a switched-off target's unsent rows with `target_off` at the next run, and sends nothing to it", async () => {
    await failingApp()
    const hook = await target()
    const failing = stub(500)
    const t0 = base()
    await run(t0, { fetch: failing.fn })
    expect((await outbox(hook))[0]).toMatchObject({ attempts: 1, sent_at: null })
    await env.DB.prepare('UPDATE alert_targets SET enabled = 0 WHERE id = ?').bind(hook).run()
    await run(at(t0, 15), { fetch: failing.fn })
    expect(failing.calls).toHaveLength(1)
    expect((await outbox(hook))[0]).toMatchObject({
      attempts: 1,
      sent_at: at(t0, 15).toISOString(),
      error: 'target_off',
    })
  })

  it('closes unsent rows of a severity the target no longer takes, and keeps the ones it still takes', async () => {
    await failingApp()
    await report(freshApp(), 'It crashed')
    const hook = await target({ severities: 'alert,report' })
    const failing = stub(500)
    const t0 = base()
    await run(t0, { fetch: failing.fn })
    expect(await outbox(hook)).toHaveLength(2)
    await env.DB.prepare("UPDATE alert_targets SET severities = 'alert' WHERE id = ?").bind(hook).run()
    await run(at(t0, 15), { fetch: failing.fn })
    const rows = await outbox(hook)
    const closed = rows.filter((row) => row.error === 'target_off')
    expect(closed).toHaveLength(1)
    expect(closed[0]?.sent_at).toBe(at(t0, 15).toISOString())
    // The alert's row went on: one more try at 15 minutes.
    expect(rows.filter((row) => row.error === 'answered 500')).toHaveLength(1)
    expect(failing.calls).toHaveLength(3)
  })

  it('closes the rows of a deleted target, and of an item that is gone', async () => {
    await failingApp()
    const failing = stub(500)
    const hook = await target()
    const t0 = base()
    await run(t0, { fetch: failing.fn })
    await env.DB.prepare('DELETE FROM alert_targets WHERE id = ?').bind(hook).run()
    await env.DB.prepare('INSERT INTO outbox (item_id, target_id, next_at) VALUES (999999, ?, ?)')
      .bind(await target(), t0.toISOString())
      .run()
    await run(at(t0, 15), { fetch: failing.fn })
    const rows = await outbox()
    expect(rows.map((row) => row.error).sort()).toEqual(['item_gone', 'target_off'])
    expect(rows.every((row) => row.sent_at !== null)).toBe(true)
  })
})

describe('the dry run', () => {
  it('lists the alerts it would send, only when a target that is on takes alerts', async () => {
    const { id } = await failingApp()
    const env2 = { DB: env.DB, BUNDLES: env.BUNDLES, DEVICE: env.DEVICE }
    const listed = async () => {
      const result = await runChecks(env2, new Date(), { dryRun: true })
      if (!result.ran || !result.dryRun) throw new Error('a dry run answers with its plan')
      return dryRunResponse(result.plan).send
    }
    expect(await listed()).toEqual([])
    const reports = await target({ severities: 'report' })
    expect(await listed()).toEqual([])
    await target({ enabled: false })
    expect(await listed()).toEqual([])
    await env.DB.prepare("UPDATE alert_targets SET severities = 'alert' WHERE id = ?").bind(reports).run()
    expect(await listed()).toEqual([expect.objectContaining({ kind: 'failure_rate', releaseId: id, number: null })])
    // A dry run sends nothing and writes nothing.
    expect(await sunk()).toEqual([])
    expect(await outbox()).toEqual([])
  })
})

describe('what a run costs with notifications', () => {
  it('stays within 15 queries and 22 subrequests, sending 20 messages at most and the rest next run', async () => {
    for (let i = 0; i < 4; i += 1) await failingApp()
    for (let i = 0; i < 7; i += 1) await target()
    const metered = counting(env.DB)
    let services = 0
    const device = {
      fetch: (...args: Parameters<Fetcher['fetch']>) => {
        services += 1
        return (env.DEVICE as Fetcher).fetch(...args)
      },
    } as unknown as Fetcher
    let fetches = 0
    const counted = ((input: RequestInfo | URL, init?: RequestInit) => {
      fetches += 1
      return fetch(input, init)
    }) as typeof fetch

    const t0 = base()
    await markPruned(t0)
    const first = await run(t0, { fetch: counted }, { DB: metered.db, DEVICE: device })
    expect(first.opened).toBe(4)
    expect(SEND_LIMIT).toBe(20)
    expect(fetches).toBe(20)
    expect(metered.queries()).toBeLessThanOrEqual(15)
    expect(services + fetches).toBeLessThanOrEqual(22)
    expect((await outbox()).filter((row) => row.sent_at === null)).toHaveLength(8)

    const again = counting(env.DB)
    fetches = 0
    services = 0
    await markPruned(at(t0, 15))
    await run(at(t0, 15), { fetch: counted }, { DB: again.db, DEVICE: device })
    expect(fetches).toBe(8)
    expect(again.queries()).toBeLessThanOrEqual(15)
    expect(services + fetches).toBeLessThanOrEqual(22)
    expect((await outbox()).every((row) => row.sent_at !== null)).toBe(true)
  })

  it('sends an alert before a queue of reports, so reports cannot hold it back', async () => {
    await remember()
    const id = await target({ severities: 'alert,report' })
    const app = freshApp()
    // More reports than one run sends, all queued before the alert is: a flood of feedback must not delay a page.
    const queued = SEND_LIMIT + 5
    for (let n = 1; n <= queued; n += 1) {
      const itemId = await report(app, `Report ${n}`, { number: n })
      await env.DB.prepare('INSERT INTO outbox (item_id, target_id, next_at) VALUES (?, ?, ?)')
        .bind(itemId, id, new Date(0).toISOString())
        .run()
    }
    await failingApp()
    const t0 = base()
    await run(t0)
    const sent = (await sunk()).map((request) => (JSON.parse(request.body) as { text: string }).text)
    expect(sent).toHaveLength(SEND_LIMIT)
    expect(sent.filter((text) => !text.includes('Open report'))).toHaveLength(1)
    // The reports left over go out on the next run, oldest first.
    await run(at(t0, 15))
    const rest = (await sunk()).map((request) => (JSON.parse(request.body) as { text: string }).text)
    expect(rest).toHaveLength(6)
    expect(rest.some((text) => text.includes(`Report ${SEND_LIMIT}`))).toBe(true)
  })

  it('makes 13 queries or fewer when nothing is notified, and reads no item for the targets when none is on', async () => {
    for (let i = 0; i < 3; i += 1) await failingApp()
    await target({ enabled: false })
    const t0 = base()
    await run(t0)
    const metered = counting(env.DB)
    await markPruned(at(t0, 15))
    await run(at(t0, 15), {}, { DB: metered.db })
    expect(metered.queries()).toBeLessThanOrEqual(13)
  })

  it('reads the due rows through outbox_due', async () => {
    const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${DUE_SQL}`).bind('x', 20).all<{ detail: string }>()).results
      .map((row) => row.detail)
      .join(' | ')
    expect(plan).toMatch(/SEARCH o USING (COVERING )?INDEX outbox_due/)
  })
})

describe('the server_keys message', () => {
  const notice = (detail: Record<string, unknown>) => ({
    ...testNotice('Studio', CONSOLE, new Date()),
    type: 'torq.item' as const,
    kind: 'server_keys',
    appId: 'my-app',
    number: 3,
    title: 'The server cannot sign launch answers for this app',
    detail,
  })

  it('names the cause and the fix for each of the two reasons, and says nothing for an unknown one', () => {
    const line = (detail: Record<string, unknown>) => slackBody(notice(detail)).text.split('\n')[2]
    expect(line({ reason: 'no_statement' })).toBe('The app has no statement on the server. Run torq keys certify.')
    expect(line({ reason: 'key_missing' })).toBe(
      "The app's statement names a server key this server does not hold. Run torq keys certify.",
    )
    expect(slackBody(notice({ reason: '<@everyone>' })).text).not.toContain('everyone')
  })
})

describe('the release label in a message', () => {
  it('names the failing release by its label on the where line and in the webhook item', async () => {
    await remember('Studio')
    const app = freshApp()
    // The first release is healthy; the second, the one that fails, is v2.
    await counts(await release({ appId: app }), GOOD)
    const failing = await release({ appId: app })
    await counts(failing, BAD)
    await release({ appId: app, platform: 'android' })
    await target({ kind: 'webhook', url: 'https://hooks.example/wh' })
    await target({ kind: 'slack', url: 'https://hooks.example/slack' })
    await run(base())

    const sent = await sunk()
    const webhook = JSON.parse(sent.find((request) => request.url.endsWith('/wh'))!.body)
    expect(webhook.item).toMatchObject({ releaseId: failing, label: 2 })
    const slack = JSON.parse(sent.find((request) => request.url.endsWith('/slack'))!.body) as { text: string }
    expect(slack.text.split('\n')[1]).toBe(`${app} · ios · production · v2`)
  })

  it('sends label null in the webhook item of a report that names no release', async () => {
    await remember('Studio')
    const app = freshApp()
    await report(app, 'The checkout button does nothing')
    await target({ kind: 'webhook', url: 'https://hooks.example/wh', severities: 'alert,report' })
    await run(base())

    const sent = await sunk()
    const item = JSON.parse(sent.find((request) => request.url.endsWith('/wh'))!.body).item
    expect(item).toMatchObject({ appId: app, kind: 'feedback', releaseId: null, label: null })
    expect(Object.hasOwn(item, 'label')).toBe(true)
  })

  it('leaves the label off an item that names no release', () => {
    const notice = {
      ...testNotice('Studio', CONSOLE, new Date()),
      type: 'torq.item' as const,
      appId: '*',
      number: 1,
      kind: 'server_outdated',
      title: 'The device Worker is out of date',
      detail: { deviceSchema: 10, consoleSchema: 11 },
    }
    expect(slackBody(notice).text.split('\n')[1]).toBe('Whole deployment')
    // The webhook item always has the field: null when no release is named.
    expect(webhookBody(notice).item).toMatchObject({ releaseId: null, label: null })
    // A label is a number, so it needs no escaping and shows only when the item names a release.
    expect(slackBody({ ...notice, appId: 'my-app', platform: 'ios', channel: 'beta', label: 13 }).text).toContain(
      '\nmy-app · ios · beta · v13\n',
    )
  })
})
