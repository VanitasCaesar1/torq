import { describe, expect, test } from 'bun:test'
import { checkWorkflow } from '../../src/notifications/check'
import {
  MAX_LOOP_ITEMS,
  parseTemplate,
  renderTemplate,
  TemplateError,
  templateStats,
} from '../../src/notifications/templates'
import {
  addUserKey,
  backend,
  pushableInstall,
  pushWorkflow,
  putWorkflow,
  row,
  settle,
  signIn,
  startPush,
  trigger,
  uploadApns,
  workflowOf,
} from './helpers'

const render = (source: string, scope: Record<string, unknown> = {}) => renderTemplate(parseTemplate(source), scope)

describe('templates', () => {
  test('{% include %}, {% render %} and {% layout %} fail, and a file is never read', () => {
    for (const source of ['{% include "x" %}', '{% render "x" %}', '{% layout "x" %}', '{% include "/etc/passwd" %}']) {
      expect(() => parseTemplate(source)).toThrow(TemplateError)
    }
    expect(() => parseTemplate('{% include "x" %}')).toThrow('not available')
  })

  test('the server refuses a push of a workflow that includes a file', async () => {
    const { server } = await startPush()
    const answer = await putWorkflow(server, workflowOf([{ type: 'push', body: '{% include "/etc/passwd" %}' }]))
    expect(answer.status).toBe(400)
    expect(((await answer.json()) as { errors: { path: string }[] }).errors[0]?.path).toBe('steps[0].body')
  })

  test('check refuses an unknown variable, an unknown filter and a missing sample value', () => {
    const base = { key: 'a', app: 'shop' }
    const refused = (body: string, sample: Record<string, unknown> = { data: { name: 'Ana' } }) =>
      checkWorkflow({ ...base, sample, steps: [{ type: 'push', body }] }).errors.map((error) => error.path)
    expect(refused('Hi {{ user.name }}')).toEqual(['steps[0].body'])
    expect(refused('Hi {{ data.nope }}')).toEqual(['steps[0].body'])
    expect(refused('Hi {{ data.name | nosuchfilter }}')).toEqual(['steps[0].body'])
    expect(refused('Hi {{ data.name }}')).toEqual([])
    expect(refused('{% if %}')).toEqual(['steps[0].body'])
    expect(refused('{{ data.name', {})).toEqual(['steps[0].body'])
    // A loop's collection is checked like any other variable.
    expect(refused('{% for x in data.items %}{{ x }}{% endfor %}', { data: { items: ['a'] } })).toEqual([])
    expect(refused('{% for x in data.nope %}{{ x }}{% endfor %}')).toEqual(['steps[0].body'])
    expect([...parseTemplate('{% for x in data.items %}{{ x }}{% endfor %}').roots]).toEqual(['data'])
  })

  test('check reports payload sizes, and an invalid file is reported with the schema errors first', () => {
    const report = checkWorkflow({
      key: 'a',
      app: 'shop',
      sample: { data: { name: 'Ana' } },
      steps: [
        {
          type: 'push',
          title: 'Hi {{ data.name }}',
          body: 'Welcome',
          url: 'shop://home',
          data: { who: '{{ data.name }}' },
        },
        { type: 'push', silent: true },
        { type: 'push', body: 'x'.repeat(4000) },
      ],
    })
    expect(report.errors).toEqual([])
    expect(report.payloads).toHaveLength(3)
    expect(report.payloads[0]?.apnsBytes).toBeGreaterThan(50)
    expect(report.payloads[0]?.fcmBytes).toBeGreaterThan(50)
    expect(report.payloads[1]?.apnsBytes).toBeLessThan(report.payloads[0]?.apnsBytes ?? 0)
    expect(report.payloads[2]?.truncated).toBe(true)
    expect(checkWorkflow({ key: 'a', app: 'shop', steps: [{ type: 'push', badge: 'x' }] }).errors[0]?.path).toBe(
      'steps[0].badge',
    )
  })

  test('a second trigger reuses the parsed template, and a field that reads no recipient renders once per trigger', async () => {
    const { server, engine } = await startPush()
    await uploadApns(server)
    const userKey = await addUserKey(server)
    await pushWorkflow(
      server,
      workflowOf([{ type: 'push', title: 'Order {{ data.id }}', body: 'For {{ recipient.id }}' }]),
    )
    const installs = []
    for (const user of ['u1', 'u2', 'u3']) {
      const install = await pushableInstall(server)
      await signIn(server, install, user, userKey)
      installs.push(install)
    }
    const parsesBefore = templateStats.parses
    const rendersBefore = templateStats.renders
    await trigger(server, 'order-shipped', { recipients: ['u1', 'u2', 'u3'], data: { id: 7 } })
    await settle(engine)
    // The title reads only data: once for the trigger. The body reads the recipient: once for each of the three.
    expect(templateStats.renders - rendersBefore).toBe(1 + 3)
    expect(templateStats.parses).toBe(parsesBefore)
    const titles = await server.env.DB.prepare(
      'SELECT DISTINCT title, COUNT(*) AS n FROM notify_messages GROUP BY title',
    ).all()
    expect(titles.results).toEqual([{ title: 'Order 7', n: 3 }])
    const bodies = await server.env.DB.prepare('SELECT body FROM notify_messages ORDER BY body').all<{ body: string }>()
    expect(bodies.results.map((r) => r.body)).toEqual(['For u1', 'For u2', 'For u3'])

    await trigger(server, 'order-shipped', { recipients: ['u1'], data: { id: 8 } })
    await settle(engine)
    expect(templateStats.parses).toBe(parsesBefore)
    expect((await row(server, "SELECT COUNT(*) AS n FROM notify_messages WHERE title = 'Order 8'"))?.n).toBe(1)
  })

  test('a render that fails ends the run failed with a short reason, never the data', async () => {
    const { server, engine } = await startPush()
    await uploadApns(server)
    // The server refuses a template whose variable it can not know, so the failing one reads a data field that is absent.
    await pushWorkflow(server, workflowOf([{ type: 'push', body: 'Hi {{ data.name }}' }]))
    const install = await pushableInstall(server)
    await trigger(server, 'order-shipped', {
      recipients: [{ install: install.installId }],
      data: { other: 'secret-value' },
    })
    await settle(engine)
    const run = await row<{ state: string; log: string }>(server, 'SELECT state, log FROM notify_runs')
    expect(run?.state).toBe('failed')
    expect(run?.log).toContain('render_error')
    expect(run?.log).not.toContain('secret-value')
    expect(await row(server, 'SELECT COUNT(*) AS n FROM notify_messages')).toEqual({ n: 0 })
    await backend(server, '/workflows/order-shipped')
  })
})

describe('the limits of N15', () => {
  test('a for loop stops at 100 items, whatever the collection', () => {
    expect(MAX_LOOP_ITEMS).toBe(100)
    expect(render('{% for i in (1..500) %}x{% endfor %}')).toBe('x'.repeat(100))
    expect(
      render('{% for i in data.items %}{{ i }},{% endfor %}', {
        data: { items: Array.from({ length: 300 }, (_, n) => n) },
      }).split(',').length,
    ).toBe(101)
    expect(render('{% for i in (1..5) %}{% if i == 3 %}{% break %}{% endif %}{{ forloop.index }}{% endfor %}')).toBe(
      '12',
    )
    expect(render('{% for i in data.none %}x{% else %}empty{% endfor %}', { data: { none: [] } })).toBe('empty')
    expect(render('{% for i in (1..9) limit: 3 offset: 2 %}{{ i }}{% endfor %}')).toBe('345')
    expect(render('{% for i in (1..9) reversed limit: 2 %}{{ i }}{% endfor %}')).toBe('21')
    expect(
      render('{% for pair in data.obj %}{{ pair[0] }}={{ pair[1] }};{% endfor %}', { data: { obj: { a: 1, b: 2 } } }),
    ).toBe('a=1;b=2;')
  })

  test('the parse limit, the render limit and the output check', () => {
    expect(() => parseTemplate('x'.repeat(16_385))).toThrow(TemplateError)
    expect(() => parseTemplate('x'.repeat(16_384))).not.toThrow()
    const slow =
      '{% for a in (1..100) %}{% for b in (1..100) %}{% for c in (1..100) %}{{ c }}{% endfor %}{% endfor %}{% endfor %}'
    expect(() => render(slow)).toThrow(TemplateError)
    expect(() => render('x'.repeat(4097))).toThrow('longer than 4096')
    expect(render('x'.repeat(4096))).toHaveLength(4096)
  })

  test('strict variables, strict filters and own properties only', () => {
    expect(() => render('{{ data.missing }}', { data: {} })).toThrow(TemplateError)
    expect(() => render('{{ data.name | nosuchfilter }}', { data: { name: 'a' } })).toThrow(TemplateError)
    expect(() => render('{{ data.constructor }}', { data: {} })).toThrow(TemplateError)
    expect(() => render('{{ data.__proto__ }}', { data: {} })).toThrow(TemplateError)
    expect(() => render('{{ data.name | size }}', { data: {} })).toThrow(TemplateError)
    expect(render('{{ data.name | upcase | truncate: 4 }}', { data: { name: 'abcdefgh' } })).toBe('A...')
  })
})
