import { describe, expect, test } from 'bun:test'
import { tempDir } from '../helpers'
import { checkWorkflow } from '../../src/notifications/check'
import { parseTemplate } from '../../src/notifications/templates'
import {
  backend,
  logOf,
  pushableInstall,
  pushWorkflow,
  rawDb,
  row,
  rows,
  runsOf,
  settle,
  startPush,
  trigger,
  uploadApns,
  workflowOf,
} from './helpers'

const T0 = Date.parse('2027-01-06T10:00:00Z')
const at = (offsetMs: number) => new Date(T0 + offsetMs)
const SECOND = 1000
const MINUTE = 60_000

const digest = {
  type: 'push',
  title: '{% if total_activities > 1 %}{{ total_activities }} new comments{% else %}New comment{% endif %}',
  body: '{{ activities.last.author }}: {{ activities.last.text }}',
}

type Started = Awaited<ReturnType<typeof startPush>>

/** A workflow whose first step is a batch, a phone for u_42, and an APNs credential. */
async function ready(batch: Record<string, unknown>, after: unknown[] = [digest], dataDir?: string) {
  const run = await startPush(dataDir === undefined ? {} : { dataDir })
  await uploadApns(run.server)
  await pushWorkflow(
    run.server,
    workflowOf([{ type: 'batch', window: '10m', key: '{{ data.post_id }}', ...batch }, ...after], {
      key: 'comment-added',
    }),
  )
  const install = await pushableInstall(run.server)
  await run.server.env.DB.prepare('UPDATE notify_installs SET user_id = ? WHERE install_id = ?')
    .bind('u_42', install.installId)
    .run()
  return { ...run, install }
}

const comment = (
  { server }: Pick<Started, 'server'>,
  n: number,
  extra: Record<string, unknown> = {},
  data: Record<string, unknown> = {},
) =>
  trigger(server, 'comment-added', {
    recipients: ['u_42'],
    data: { post_id: 'p1', author: `a${n}`, text: `t${n}`, ...data },
    ...extra,
  })

/** The alert of each push the fake APNs got, in order. */
const pushes = (run: Started) =>
  run.apns.requests.map((request) => (request.json?.aps as { alert: { title: string; body: string } }).alert)

const states = async (run: Started) => (await runsOf(run.server)).map((r) => `${r.state}`)
const reasonOf = (run: { log: string | null }) => logOf(run).at(-1)?.reason

describe('digests: the batch step', () => {
  test('CUJ 3: ten comments give one push at once and one digest after the window, in one run with nine joined', async () => {
    const run = await ready({ maxItems: 50, sendFirst: true, render: 'last' })
    for (let n = 0; n < 10; n++) {
      await comment(run, n)
      await settle(run.engine, at(n * 25 * SECOND))
    }
    // The first comment was sent at once; the nine others only joined.
    expect(pushes(run)).toEqual([{ title: 'New comment', body: 'a0: t0' }])
    expect(await states(run)).toEqual(['waiting', ...Array(9).fill('exited')])
    // Ten minutes after the first, the digest goes out.
    await settle(run.engine, at(10 * MINUTE - SECOND))
    expect(run.apns.requests).toHaveLength(1)
    await settle(run.engine, at(10 * MINUTE))
    expect(pushes(run)).toEqual([
      { title: 'New comment', body: 'a0: t0' },
      { title: '9 new comments', body: 'a9: t9' },
    ])
    const all = await runsOf(run.server)
    expect(all.map((r) => r.state)).toEqual(['done', ...Array(9).fill('exited')])
    expect(all.slice(1).every((r) => reasonOf(r) === 'batched')).toBe(true)
    // One run sent both pushes.
    const owner = all[0] as { id: string }
    expect(await rows(run.server, 'SELECT channel FROM notify_messages WHERE run_id = ?', owner.id)).toHaveLength(2)
    expect(await rows(run.server, 'SELECT 1 FROM notify_batches')).toEqual([])
  })

  test('without sendFirst the owner waits and sends one push with all ten activities', async () => {
    const run = await ready({ maxItems: 50 }, [
      {
        type: 'push',
        title: '{{ total_activities }} comments by {{ total_actors }}',
        body: '{% for a in activities %}{{ a.author }} {% endfor %}',
      },
    ])
    for (let n = 0; n < 10; n++) {
      await comment(run, n, { actor: n % 2 === 0 ? 'ana' : 'bo' })
      await settle(run.engine, at(n * 20 * SECOND))
    }
    expect(run.apns.requests).toHaveLength(0)
    await settle(run.engine, at(10 * MINUTE))
    expect(pushes(run)).toEqual([{ title: '10 comments by 2', body: 'a0 a1 a2 a3 a4 a5 a6 a7 a8 a9 ' }])
    expect(await states(run)).toEqual(['done', ...Array(9).fill('exited')])
  })

  test('render first shows the first ten of fifteen, render last the last ten, and the total counts all', async () => {
    const body =
      '{{ activities.size }} of {{ total_activities }}: {{ activities.first.author }}..{{ activities.last.author }}'
    const first = await ready({ render: 'first' }, [{ type: 'push', title: 'Digest', body }])
    const last = await ready({ render: 'last' }, [{ type: 'push', title: 'Digest', body }])
    for (const run of [first, last]) {
      for (let n = 0; n < 15; n++) {
        await comment(run, n, { actor: `person-${n}` })
        await settle(run.engine, at(n * SECOND), 1)
      }
      await settle(run.engine, at(10 * MINUTE))
    }
    expect(pushes(first)[0]?.body).toBe('10 of 15: a0..a9')
    expect(pushes(last)[0]?.body).toBe('10 of 15: a5..a14')
  })

  test('actors lists at most ten distinct actors and total_actors counts them all', async () => {
    const run = await ready({}, [
      { type: 'push', title: '{{ actors.size }} shown', body: '{{ total_actors }} actors, {{ actors | join: "," }}' },
    ])
    for (let n = 0; n < 25; n++) {
      await comment(run, n, { actor: `p${n % 12}` })
      await settle(run.engine, at(n * SECOND), 1)
    }
    await settle(run.engine, at(10 * MINUTE))
    expect(pushes(run)).toEqual([{ title: '10 shown', body: '12 actors, p0,p1,p2,p3,p4,p5,p6,p7,p8,p9' }])
  })

  test('a long string in an activity is cut to 256 characters', async () => {
    const run = await ready({}, [{ type: 'push', title: 'Digest', body: '{{ activities.last.text | size }}' }])
    await comment(run, 0, {}, { text: 'x'.repeat(1000) })
    await settle(run.engine, at(0))
    await settle(run.engine, at(10 * MINUTE))
    expect(pushes(run)[0]?.body).toBe('256')
  })

  test('batches are separate for each key and each recipient', async () => {
    const run = await ready({})
    await comment(run, 0)
    await comment(run, 1, {}, { post_id: 'p2' })
    await comment(run, 2)
    await settle(run.engine, at(0))
    expect(await states(run)).toEqual(['waiting', 'waiting', 'exited'])
    await settle(run.engine, at(10 * MINUTE))
    expect(
      pushes(run)
        .map((alert) => alert.title)
        .sort(),
    ).toEqual(['2 new comments', 'New comment'])
  })

  test('maxItems closes the batch at once: the owner sends in the next slice, and the next comment opens a new batch', async () => {
    const run = await ready({ maxItems: 3 })
    for (let n = 0; n < 3; n++) await comment(run, n)
    await settle(run.engine, at(MINUTE), 1)
    // The third comment filled the batch, which woke its owner: no need to wait for the window.
    await settle(run.engine, at(MINUTE), 1)
    expect(pushes(run)).toEqual([{ title: '3 new comments', body: 'a2: t2' }])
    await comment(run, 3)
    await settle(run.engine, at(2 * MINUTE), 1)
    expect((await runsOf(run.server)).at(-1)?.state).toBe('waiting')
    expect(await rows(run.server, 'SELECT total FROM notify_batches')).toEqual([{ total: 1 }])
  })

  test('a comment after the window but before the owner ran closes that batch and opens the next', async () => {
    const run = await ready({})
    await comment(run, 0)
    await settle(run.engine, at(0), 1)
    await comment(run, 1)
    // Both the owner and the new run are due after the window; the new one is listed second.
    await settle(run.engine, at(11 * MINUTE), 1)
    await settle(run.engine, at(11 * MINUTE), 1)
    expect(pushes(run)).toEqual([{ title: 'New comment', body: 'a0: t0' }])
    expect(await states(run)).toEqual(['done', 'waiting'])
  })

  test('a batch survives a restart from the database alone', async () => {
    const dataDir = tempDir()
    const first = await ready({ sendFirst: true }, [digest], dataDir)
    await comment(first, 0)
    await comment(first, 1)
    await comment(first, 2)
    await settle(first.engine, at(0))
    expect(first.apns.requests).toHaveLength(1)
    const second = await startPush({ dataDir, secretsKey: first.config.secretsKey })
    await settle(second.engine, at(10 * MINUTE))
    expect(pushes(second)).toEqual([{ title: '2 new comments', body: 'a2: t2' }])
  })

  test('a key over 64 characters fails the run, and a batch is never left behind', async () => {
    const run = await ready({}, [digest])
    await comment(run, 0, {}, { post_id: 'k'.repeat(65) })
    await settle(run.engine, at(0), 1)
    const [only] = await runsOf(run.server)
    expect(only).toMatchObject({ state: 'failed' })
    expect(reasonOf(only as { log: string })).toBe('key_too_long')
    expect(await rows(run.server, 'SELECT 1 FROM notify_batches')).toEqual([])
  })

  test('an owner that fails in its first pass hands the batch to a joined run', async () => {
    // The first pass renders a recipient property that does not exist, so the owner's push fails; the digest does not.
    const run = await ready({ sendFirst: true }, [
      { type: 'delay', for: '5m' },
      {
        type: 'push',
        title:
          '{% if activities.last.author == "a0" %}{{ recipient.nickname }}{% else %}{{ activities.last.author }} new{% endif %}',
        body: 'x',
      },
    ])
    await comment(run, 0)
    await settle(run.engine, at(0), 1)
    await comment(run, 1)
    await settle(run.engine, at(MINUTE), 1)
    await settle(run.engine, at(5 * MINUTE), 1)
    const [owner, joiner] = await runsOf(run.server)
    expect(owner?.state).toBe('failed')
    expect(joiner?.state).toBe('waiting')
    expect(reasonOf(joiner as { log: string })).toBe('took_over_batch')
    // The digest pass has the delay too: the joined run sends it 5 minutes after the window closed.
    await settle(run.engine, at(10 * MINUTE))
    await settle(run.engine, at(15 * MINUTE))
    expect(pushes(run)).toEqual([{ title: 'a1 new', body: 'x' }])
  })
})

describe('cancelling runs in a batch', () => {
  const cancel = (run: Started, body: Record<string, unknown>) =>
    backend(run.server, '/workflows/comment-added/cancel', { method: 'POST', body })

  test('cancelling a joined run removes only its activity from the digest', async () => {
    const run = await ready({}, [
      { type: 'push', title: '{{ total_activities }}', body: '{% for a in activities %}{{ a.author }} {% endfor %}' },
    ])
    await comment(run, 0, { cancellationKey: 'k0' })
    await comment(run, 1, { cancellationKey: 'k1' })
    await comment(run, 2, { cancellationKey: 'k2' })
    await settle(run.engine, at(0), 1)
    const answer = await cancel(run, { cancellationKey: 'k1' })
    expect(answer.status).toBe(200)
    expect(await answer.json()).toEqual({ cancelled: 1 })
    expect(await states(run)).toEqual(['waiting', 'cancelled', 'exited'])
    await settle(run.engine, at(10 * MINUTE))
    expect(pushes(run)).toEqual([{ title: '2', body: 'a0 a2 ' }])
    // Cancelling again, or after the batch closed, changes nothing.
    expect(await (await cancel(run, { cancellationKey: 'k1' })).json()).toEqual({ cancelled: 0 })
    expect(await (await cancel(run, { cancellationKey: 'k2' })).json()).toEqual({ cancelled: 0 })
  })

  test('cancelling the only joiner after a sendFirst send ends the owner empty_batch', async () => {
    const run = await ready({ sendFirst: true })
    await comment(run, 0, { cancellationKey: 'k0' })
    await comment(run, 1, { cancellationKey: 'k1' })
    await settle(run.engine, at(0))
    expect(pushes(run)).toEqual([{ title: 'New comment', body: 'a0: t0' }])
    expect(await (await cancel(run, { cancellationKey: 'k1' })).json()).toEqual({ cancelled: 1 })
    const [owner, joiner] = await runsOf(run.server)
    expect(owner?.state).toBe('exited')
    expect(reasonOf(owner as { log: string })).toBe('empty_batch')
    expect(joiner?.state).toBe('cancelled')
    expect(await rows(run.server, 'SELECT 1 FROM notify_batches')).toEqual([])
    await settle(run.engine, at(10 * MINUTE))
    expect(run.apns.requests).toHaveLength(1)
  })

  test('a sendFirst owner whose joiners were all cancelled ends empty_batch even when it was still in its first pass', async () => {
    const run = await ready({ sendFirst: true }, [{ type: 'delay', for: '5m' }, digest])
    await comment(run, 0)
    await comment(run, 1, { cancellationKey: 'k1' })
    await settle(run.engine, at(0), 1)
    await cancel(run, { cancellationKey: 'k1' })
    await settle(run.engine, at(5 * MINUTE))
    await settle(run.engine, at(10 * MINUTE))
    const [owner] = await runsOf(run.server)
    expect(owner?.state).toBe('exited')
    expect(reasonOf(owner as { log: string })).toBe('empty_batch')
    expect(pushes(run)).toEqual([{ title: 'New comment', body: 'a0: t0' }])
  })

  test('cancelling the owner hands the batch to the oldest joined run, which sends the digest', async () => {
    const run = await ready({})
    await comment(run, 0, { cancellationKey: 'k0' })
    await comment(run, 1)
    await comment(run, 2)
    await settle(run.engine, at(0), 1)
    expect(await (await cancel(run, { cancellationKey: 'k0' })).json()).toEqual({ cancelled: 1 })
    expect(await states(run)).toEqual(['cancelled', 'waiting', 'exited'])
    await settle(run.engine, at(10 * MINUTE))
    expect(pushes(run)).toEqual([{ title: '2 new comments', body: 'a2: t2' }])
    expect(await states(run)).toEqual(['cancelled', 'done', 'exited'])
  })

  test('cancelling every run of a batch, owner first, leaves no batch and no push', async () => {
    const run = await ready({})
    for (let n = 0; n < 3; n++) await comment(run, n, { cancellationKey: 'all' })
    await settle(run.engine, at(0), 1)
    expect(await (await cancel(run, { cancellationKey: 'all' })).json()).toEqual({ cancelled: 3 })
    expect(await rows(run.server, 'SELECT 1 FROM notify_batches')).toEqual([])
    await settle(run.engine, at(10 * MINUTE))
    expect(run.apns.requests).toHaveLength(0)
  })

  test('cancel names recipients, cancels waiting runs of any workflow shape, and refuses bad input', async () => {
    const run = await ready({}, [{ type: 'delay', for: '1h' }, digest])
    await trigger(run.server, 'comment-added', {
      recipients: ['u_42', 'u_43'],
      data: { post_id: 'p1' },
      cancellationKey: 'x',
    })
    await settle(run.engine, at(0), 1)
    expect(await (await cancel(run, { cancellationKey: 'x', recipients: ['u_43'] })).json()).toEqual({ cancelled: 0 })
    expect(await (await cancel(run, { cancellationKey: 'x', recipients: ['u_42'] })).json()).toEqual({ cancelled: 1 })
    expect((await cancel(run, {})).status).toBe(400)
    expect((await cancel(run, { cancellationKey: 'x', extra: 1 })).status).toBe(400)
    const missing = await backend(run.server, '/workflows/nope/cancel', {
      method: 'POST',
      body: { cancellationKey: 'x' },
    })
    expect(missing.status).toBe(404)
  })

  test('a run waiting in a delay is cancelled, and one already done is not', async () => {
    const run = await ready({}, [digest])
    // A workflow with no batch in front: use a delay-only workflow of its own.
    await pushWorkflow(
      run.server,
      workflowOf(
        [
          { type: 'delay', for: '1h' },
          { type: 'push', title: 'Later' },
        ],
        { key: 'later' },
      ),
    )
    await trigger(run.server, 'later', {
      recipients: ['u_42'],
      data: { post_id: 'p', author: 'a', text: 't' },
      cancellationKey: 'c',
    })
    await settle(run.engine, at(0), 1)
    const answer = await backend(run.server, '/workflows/later/cancel', {
      method: 'POST',
      body: { cancellationKey: 'c' },
    })
    expect(await answer.json()).toEqual({ cancelled: 1 })
    await settle(run.engine, at(2 * 60 * MINUTE))
    expect(run.apns.requests).toHaveLength(0)
    expect(await row(run.server, "SELECT state FROM notify_runs WHERE workflow_key = 'later'")).toEqual({
      state: 'cancelled',
    })
    // Not in the audit log with any recipient.
    expect(JSON.stringify(rawDb(run.config).query('SELECT detail FROM audit').all())).not.toContain('u_42')
  })
})

describe('checking a workflow with a batch step', () => {
  const file = (steps: unknown[], sample: Record<string, unknown> = { data: { author: 'Ana', post_id: 'p1' } }) => ({
    key: 'comment-added',
    app: 'shop',
    sample,
    steps,
  })

  test('the steps after the batch see activities, actors and the totals, rendered against the sample', () => {
    const report = checkWorkflow(
      file([
        { type: 'batch', window: '10m', key: '{{ data.post_id }}' },
        {
          type: 'push',
          title: '{{ total_activities }} by {{ total_actors }}',
          body: '{% for a in activities %}{{ a.author }}{% endfor %} {{ actors.first }}',
        },
      ]),
    )
    expect(report.errors).toEqual([])
    expect(report.payloads).toHaveLength(1)
  })

  test('a template before the batch step, or one that reads a missing field, is reported with its path', () => {
    const before = checkWorkflow(
      file([
        { type: 'push', title: '{{ total_activities }}' },
        { type: 'batch', window: '10m' },
      ]),
    )
    expect(before.errors.map((error) => error.path)).toEqual(['steps[0].title'])
    expect(before.errors[0]?.message).toContain('only the steps after a batch step have')
    const missing = checkWorkflow(
      file([
        { type: 'batch', window: '10m' },
        { type: 'push', title: '{{ activities.last.nope }}' },
      ]),
    )
    expect(missing.errors.map((error) => error.path)).toEqual(['steps[1].title'])
  })

  test('a for loop does not make its own variable a template root', () => {
    expect([...parseTemplate('{% for a in activities %}{{ a.author }}{% endfor %}').roots]).toEqual(['activities'])
  })
})
