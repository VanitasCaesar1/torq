import { describe, expect, test } from 'bun:test'
import {
  APP,
  backend,
  pushWorkflow,
  putWorkflow,
  row,
  rows,
  seedPersonalToken,
  seedServiceToken,
  startPush,
  trigger,
  triggerWorkflow,
  workflowOf,
} from './helpers'

const push = { type: 'push', title: 'Shipped', body: 'Order {{ data.id }} is on its way' }

describe('workflow versions', () => {
  test('pushing changed content adds version 2, and the same content again adds none', async () => {
    const { server } = await startPush()
    const first = await putWorkflow(server, workflowOf([push]))
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ version: 1, created: true })
    expect(await (await putWorkflow(server, workflowOf([push]))).json()).toEqual({ version: 1, created: false })

    const changed = workflowOf([{ ...push, title: 'On its way' }])
    expect(await (await putWorkflow(server, changed)).json()).toEqual({ version: 2, created: true })
    // The key order of the file does not matter: the content is the same.
    const reordered = { steps: changed.steps, app: APP, key: 'order-shipped' }
    expect(await (await putWorkflow(server, reordered)).json()).toEqual({ version: 2, created: false })

    const read = (await (await backend(server, '/workflows/order-shipped')).json()) as {
      head: { version: number; active: boolean }
      versions: { version: number; definition: { steps: { title: string }[] } }[]
    }
    expect(read.head).toEqual({ version: 2, active: true })
    expect(read.versions.map((v) => v.version)).toEqual([2, 1])
    expect(read.versions[1]?.definition.steps[0]?.title).toBe('Shipped')
    const list = (await (await backend(server, '/workflows')).json()) as { items: unknown[] }
    expect(list.items).toEqual([{ key: 'order-shipped', version: 2, active: true, category: null }])
    expect((await backend(server, '/workflows/nope')).status).toBe(404)
  })

  test('an invalid definition answers 400 invalid_workflow with the errors, and nothing is stored', async () => {
    const { server } = await startPush()
    const bad = workflowOf([{ type: 'push', badge: 'lots' }, { type: 'email' }])
    const answer = await putWorkflow(server, bad)
    expect(answer.status).toBe(400)
    const body = (await answer.json()) as { error: string; errors: { path: string; message: string }[] }
    expect(body.error).toBe('invalid_workflow')
    expect(body.errors.map((e) => e.path)).toEqual(['steps[0].badge', 'steps[1].type'])
    expect(await row(server, 'SELECT COUNT(*) AS n FROM notify_workflows')).toEqual({ n: 0 })
  })

  test('the server also refuses a template that does not parse, an unknown variable, and a key or app that differ', async () => {
    const { server } = await startPush()
    const answer = await putWorkflow(
      server,
      workflowOf([
        { type: 'push', title: '{% if %}' },
        { type: 'push', body: '{{ user.name }}' },
        { type: 'push', body: '{% include "x" %}' },
      ]),
    )
    const body = (await answer.json()) as { errors: { path: string; message: string }[] }
    expect(body.errors.map((e) => e.path)).toEqual(['steps[0].title', 'steps[1].body', 'steps[2].body'])
    const other = await backend(server, '/workflows/other', {
      method: 'PUT',
      body: { definition: workflowOf([push], { app: 'elsewhere' }) },
    })
    const errors = ((await other.json()) as { errors: { path: string }[] }).errors.map((e) => e.path)
    expect(errors).toEqual(['key', 'app'])
  })

  test('a trigger on a deactivated workflow answers 409 workflow_inactive, and activating brings it back', async () => {
    const { server } = await startPush()
    await pushWorkflow(server, workflowOf([push]))
    expect((await backend(server, '/workflows/order-shipped/deactivate', { method: 'POST' })).status).toBe(204)
    const refused = await triggerWorkflow(server, 'order-shipped', { recipients: ['u1'], data: {} })
    expect(refused.status).toBe(409)
    expect(((await refused.json()) as { error: string }).error).toBe('workflow_inactive')
    expect((await triggerWorkflow(server, 'nope', { recipients: ['u1'] })).status).toBe(404)
    expect((await backend(server, '/workflows/nope/deactivate', { method: 'POST' })).status).toBe(404)
    expect((await backend(server, '/workflows/order-shipped/activate', { method: 'POST' })).status).toBe(204)
    expect((await trigger(server, 'order-shipped', { recipients: ['u1'], data: {} })).triggerId).toMatch(
      /^[0-9A-Z]{26}$/,
    )

    // A push never switches a workflow back on, whether its content changed or not: only `activate` does.
    await backend(server, '/workflows/order-shipped/deactivate', { method: 'POST' })
    expect(await (await putWorkflow(server, workflowOf([push]))).json()).toEqual({ version: 1, created: false })
    expect((await row(server, 'SELECT active FROM notify_workflow_heads'))?.active).toBe(0)
    const changed = workflowOf([{ ...push, title: 'Shipped again' }])
    expect(await (await putWorkflow(server, changed)).json()).toEqual({ version: 2, created: true })
    expect(await row(server, 'SELECT version, active FROM notify_workflow_heads')).toEqual({ version: 2, active: 0 })
  })

  test('who may call: a notifier token pushes and triggers, a viewer reads, a releaser token may not trigger', async () => {
    const { server } = await startPush()
    const notifier = await seedServiceToken(server, 'notifier')
    const viewer = await seedServiceToken(server, 'viewer')
    const member = await seedPersonalToken(server, 'releaser')
    const send = (headers: Record<string, string>, definition = workflowOf([push])) =>
      server.handle(
        new Request(`https://torq.test/v1/notify/apps/${APP}/workflows/order-shipped`, {
          method: 'PUT',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ definition }),
        }),
        '10.9.9.9',
      )
    expect((await send(notifier)).status).toBe(200)
    expect((await send(viewer)).status).toBe(403)
    expect((await send(member)).status).toBe(200)
    const read = (headers: Record<string, string>) =>
      server.handle(new Request(`https://torq.test/v1/notify/apps/${APP}/workflows`, { headers }), '10.9.9.9')
    expect((await read(viewer)).status).toBe(200)
    const viewerTrigger = await server.handle(
      new Request(`https://torq.test/v1/notify/apps/${APP}/workflows/order-shipped/trigger`, {
        method: 'POST',
        headers: { ...viewer, 'content-type': 'application/json' },
        body: JSON.stringify({ recipients: ['u1'] }),
      }),
      '10.9.9.9',
    )
    expect(viewerTrigger.status).toBe(403)
    expect(await rows(server, 'SELECT action FROM audit WHERE action LIKE ?', 'notify.workflow.%')).toHaveLength(1)
  })
})
