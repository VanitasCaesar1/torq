import { describe, expect, test } from 'bun:test'
import {
  APP,
  backend,
  pushableInstall,
  pushWorkflow,
  runsOf,
  seedPersonalToken,
  seedServiceToken,
  send,
  settle,
  startPush,
  trigger,
  uploadApns,
  workflowOf,
} from './helpers'

interface Page {
  items: {
    id: string
    runId: string
    workflow: string | null
    channel: string
    recipient: string
    status: string
    reason: string | null
    title: string | null
  }[]
  next: string | null
}

async function ready() {
  const run = await startPush()
  await uploadApns(run.server)
  await pushWorkflow(
    run.server,
    workflowOf([
      { type: 'push', title: 'Hi {{ data.n }}' },
      { type: 'inbox', title: 'In' },
    ]),
  )
  await pushWorkflow(run.server, workflowOf([{ type: 'push', title: 'Other' }], { key: 'other' }))
  return run
}

const log = async (server: Parameters<typeof backend>[0], query = '') => {
  const answer = await backend(server, `/messages${query}`)
  return { status: answer.status, page: (await answer.json()) as Page }
}

describe('the message log', () => {
  test('lists messages newest first, filters them and pages with a cursor', async () => {
    const { server, engine } = await ready()
    const ana = await pushableInstall(server)
    const quiet = await pushableInstall(server, { deviceToken: null })
    for (let n = 0; n < 30; n++) {
      await trigger(server, 'order-shipped', { recipients: [{ install: ana.installId }], data: { n } })
    }
    await trigger(server, 'other', { recipients: [{ install: quiet.installId }] })
    await settle(engine, new Date(Date.now() + 1000), 3)

    const first = await log(server)
    expect(first.status).toBe(200)
    expect(first.page.items).toHaveLength(50)
    expect(first.page.next).not.toBeNull()
    const second = await log(server, `?cursor=${encodeURIComponent(first.page.next as string)}`)
    const ids = [...first.page.items, ...second.page.items].map((item) => item.id)
    // 30 push and 30 inbox messages and 1 skipped one; no id twice; newest first.
    expect(ids).toHaveLength(61)
    expect(new Set(ids).size).toBe(61)
    expect(second.page.next).toBeNull()
    expect(ids).toEqual([...ids].sort().reverse())

    const skipped = await log(server, '?status=skipped')
    expect(skipped.page.items).toEqual([
      expect.objectContaining({
        workflow: 'other',
        status: 'skipped',
        reason: 'no_token',
        recipient: `i:${quiet.installId}`,
      }),
    ])
    const mine = await log(
      server,
      `?recipient=${encodeURIComponent(`i:${ana.installId}`)}&workflow=order-shipped&status=sent`,
    )
    expect(mine.page.items).toHaveLength(50)
    expect(mine.page.next).not.toBeNull()
    expect(mine.page.items.every((item) => item.status === 'sent')).toBe(true)
    expect(new Set(mine.page.items.map((item) => item.channel))).toEqual(new Set(['push', 'inbox']))
    expect((await log(server, '?workflow=nothing')).page.items).toEqual([])
    // The log is the app's own.
    expect(
      await (
        await send(server, '/v1/notify/apps/other/messages', {
          headers: { authorization: 'Bearer admin-token-for-tests' },
        })
      ).json(),
    ).toMatchObject({ error: 'app' })
  })

  test('refuses a filter that makes no sense', async () => {
    const { server } = await ready()
    for (const query of [
      '?status=lost',
      '?recipient=ana',
      '?recipient=x:ana',
      '?cursor=abc',
      '?workflow=',
      `?workflow=${'x'.repeat(65)}`,
    ]) {
      expect([query, (await log(server, query)).status]).toEqual([query, 400])
    }
  })

  test('a run shows its steps and the messages it wrote, and nothing it holds for a digest', async () => {
    const { server, engine } = await ready()
    const phone = await pushableInstall(server)
    await trigger(server, 'order-shipped', { recipients: [{ install: phone.installId }], data: { n: 1 } })
    await settle(engine, new Date(Date.now() + 1000), 3)
    const [run] = await runsOf(server)
    const answer = await backend(server, `/runs/${run?.id}`)
    expect(answer.status).toBe(200)
    const body = (await answer.json()) as { run: Record<string, unknown>; messages: Page['items'] }
    expect(body.run).toMatchObject({
      id: run?.id,
      workflow: 'order-shipped',
      recipient: `i:${phone.installId}`,
      state: 'done',
      installs: [phone.installId],
      attempts: 0,
    })
    expect(body.run.log).toEqual([
      expect.objectContaining({ step: 0, outcome: 'queued' }),
      expect.objectContaining({ step: 1, outcome: 'sent' }),
      expect.objectContaining({ outcome: 'done' }),
    ])
    expect('extra' in body.run).toBe(false)
    expect(body.messages.map((message) => message.channel).sort()).toEqual(['inbox', 'push'])
    expect((await backend(server, '/runs/nope')).status).toBe(404)
    expect(((await (await backend(server, '/runs/nope')).json()) as { error: string }).error).toBe('run')
  })

  test('a viewer, a releaser and a notifier may read the log', async () => {
    const { server } = await ready()
    for (const headers of [
      await seedPersonalToken(server, 'viewer'),
      await seedServiceToken(server, 'releaser'),
      await seedServiceToken(server, 'notifier'),
    ]) {
      expect((await send(server, `/v1/notify/apps/${APP}/messages`, { headers })).status).toBe(200)
      expect((await send(server, `/v1/notify/apps/${APP}/runs/x`, { headers })).status).toBe(404)
    }
  })
})
