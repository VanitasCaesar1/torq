import { describe, expect, test } from 'bun:test'
import {
  MAX_RECIPIENTS,
  audienceOf,
  definitionText,
  emptyAudience,
  looksLikePublicKey,
  notifyHref,
  parseData,
  parseRecipients,
  previewOf,
  renderField,
  stepCount,
  statusTone,
  validBinaryRange,
  validRecipientFilter,
  validWebhookUrl,
  validateNotifySearch,
} from './notify'

/**
 * The renderings below were made by the server's own engine (`renderTemplate` in
 * packages/torq-server/src/notifications/templates.ts, liquidjs with strict variables) against this sample, so the
 * console's preview is held to what a device would be sent. To change a case, render it there and paste the answer.
 */
const SAMPLE = {
  data: { orderId: '1042', item: 'Blue shirt', count: 3, gift: true, note: null, city: 'Zürich' },
  recipient: { name: 'Sam' },
}

const definition = {
  key: 'order-shipped',
  app: 'my-app',
  sample: SAMPLE,
  steps: [
    { type: 'push', title: 'Order {{ data.orderId }} shipped', body: '{{data.item}} x{{ data.count }}' },
    { type: 'inbox', title: 'Hi {{ recipient.name }} in {{ data.city }}', body: 'Gift: {{ data.gift }}' },
    {
      type: 'branch',
      branches: [
        {
          steps: [
            { type: 'push', title: '{{ install.platform }}/{{ install.channel }}', body: 'Note [{{ data.note }}]' },
          ],
        },
      ],
      default: { steps: [{ type: 'push', title: 'No variables here' }] },
    },
    { type: 'push', title: '{{ data.item | upcase }}', body: '{{ data.missing }}' },
  ],
}

describe('the payload preview for the sample data', () => {
  test('matches what the server renders', () => {
    const { steps, more } = previewOf(definition, {})
    expect(more).toBe(2)
    expect(steps.map((s) => [s.kind, s.path, s.title, s.body])).toEqual([
      ['push', 'steps[0]', { text: 'Order 1042 shipped' }, { text: 'Blue shirt x3' }],
      ['inbox', 'steps[1]', { text: 'Hi Sam in Zürich' }, { text: 'Gift: true' }],
      ['push', 'steps[2].branches[0].steps[0]', { text: 'ios/production' }, { text: 'Note []' }],
    ])
  })

  test('shows the data the member typed over the sample', () => {
    const { steps } = previewOf(definition, { orderId: '2001', count: 9 })
    expect(steps[0]?.title).toEqual({ text: 'Order 2001 shipped' })
    expect(steps[0]?.body).toEqual({ text: 'Blue shirt x9' })
  })

  test('says so for what the console does not render, and for an unknown value, as the server refuses them', () => {
    expect(renderField('{{ data.item | upcase }}', { data: SAMPLE.data })).toEqual({ unsupported: true })
    expect(renderField('{% if data.gift %}x{% endif %}', { data: SAMPLE.data })).toEqual({ unsupported: true })
    // The server answers `undefined variable: data.missing`: nothing would be sent.
    expect(renderField('{{ data.missing }}', { data: SAMPLE.data })).toEqual({ unknown: 'data.missing' })
    // An object or a list prints differently on the server: the console doesn't guess.
    expect(renderField('{{ data }}', { data: SAMPLE.data })).toEqual({ unsupported: true })
  })

  test('leaves a field the step does not have as null, and a definition with no steps as nothing', () => {
    expect(previewOf(definition, {}).steps[2]?.body).not.toBeNull()
    expect(previewOf({ steps: [{ type: 'push' }] }, {}).steps[0]).toMatchObject({ title: null, body: null })
    expect(previewOf('not a workflow', {})).toEqual({ steps: [], more: 0 })
  })

  test('counts every step, branches included', () => {
    expect(stepCount(definition)).toBe(6)
    expect(stepCount(null)).toBe(0)
  })

  test('shows a definition as two-space JSON', () => {
    expect(definitionText({ a: [1] })).toBe('{\n  "a": [\n    1\n  ]\n}')
  })
})

describe('the recipients box', () => {
  test('reads users, installs and repeats', () => {
    expect(parseRecipients('alice\nu:bob, i:abc123  alice')).toEqual({
      ok: true,
      list: ['alice', 'bob', { install: 'abc123' }],
    })
  })

  test('refuses nothing, too many, and an id that is too long', () => {
    expect(parseRecipients('  \n ')).toEqual({ ok: false, problem: 'none' })
    const many = Array.from({ length: MAX_RECIPIENTS + 1 }, (_, i) => `user-${i}`).join('\n')
    expect(parseRecipients(many)).toEqual({ ok: false, problem: 'many' })
    expect(parseRecipients(Array.from({ length: MAX_RECIPIENTS }, (_, i) => `u${i}`).join(' ')).ok).toBe(true)
    expect(parseRecipients(`i:${'x'.repeat(65)}`)).toEqual({ ok: false, problem: 'bad', entry: `i:${'x'.repeat(65)}` })
    expect(parseRecipients('u:')).toEqual({ ok: false, problem: 'bad', entry: 'u:' })
  })
})

describe('the audience', () => {
  test('leaves blanks out, and an empty one is not an audience', () => {
    expect(audienceOf(emptyAudience())).toBeNull()
    expect(
      audienceOf({
        ...emptyAudience(),
        platform: 'ios',
        channel: ' production ',
        binary: '>=1.4.0',
        users: 'identified',
      }),
    ).toEqual({
      platform: 'ios',
      channel: 'production',
      binary: '>=1.4.0',
      users: 'identified',
    })
  })

  test('takes the version ranges the server takes', () => {
    for (const ok of ['>=1.4.0', '<2.0.0', '1.4', '= 1.4.0/41', '10']) expect(validBinaryRange(ok)).toBe(true)
    for (const bad of ['', 'latest', '>=', '1.4.0.0.0', '^1.4.0']) expect(validBinaryRange(bad)).toBe(false)
  })
})

describe('the data box', () => {
  test('is a JSON object, empty for none', () => {
    expect(parseData('')).toEqual({ ok: true, data: {} })
    expect(parseData('{"orderId": "1042"}')).toEqual({ ok: true, data: { orderId: '1042' } })
    expect(parseData('[1]')).toEqual({ ok: false, problem: 'invalid' })
    expect(parseData('{"a":')).toEqual({ ok: false, problem: 'invalid' })
    expect(parseData('null')).toEqual({ ok: false, problem: 'invalid' })
  })

  test('holds at most 32 KB', () => {
    expect(parseData(JSON.stringify({ a: 'x'.repeat(32 * 1024) }))).toEqual({ ok: false, problem: 'big' })
    expect(parseData(JSON.stringify({ a: 'x'.repeat(1000) })).ok).toBe(true)
  })
})

describe('the address', () => {
  test('keeps text values, and only a status the server knows', () => {
    expect(
      validateNotifySearch({
        appId: 'my-app',
        workflow: 'w',
        status: 'sent',
        recipient: 'u:a',
        user: 'a',
        install: 'i',
        version: 3,
      }),
    ).toEqual({
      appId: 'my-app',
      workflow: 'w',
      status: 'sent',
      recipient: 'u:a',
      user: 'a',
      install: 'i',
      version: '3',
    })
    expect(validateNotifySearch({ status: 'seen', workflow: '', version: 'x' })).toEqual({})
    // The router parses `?appId=2048` as a number and `?workflow=true` as a boolean; both stay ids.
    expect(validateNotifySearch({ appId: 2048, workflow: true })).toEqual({ appId: '2048', workflow: 'true' })
  })

  test('builds a link that keeps what is set', () => {
    expect(notifyHref('/notifications/messages', { appId: 'my-app', recipient: 'u:a b' })).toBe(
      '/notifications/messages?appId=my-app&recipient=u%3Aa%20b',
    )
    expect(notifyHref('/notifications', {})).toBe('/notifications')
  })

  test('the recipient filter is u: or i: and an id', () => {
    expect(validRecipientFilter('u:alice')).toBe(true)
    expect(validRecipientFilter('i:abc')).toBe(true)
    expect(validRecipientFilter('alice')).toBe(false)
    expect(validRecipientFilter('u:')).toBe(false)
  })
})

describe('settings', () => {
  test('a webhook is an https address', () => {
    expect(validWebhookUrl('https://hooks.example.com/torq')).toBe(true)
    expect(validWebhookUrl('http://hooks.example.com')).toBe(false)
    expect(validWebhookUrl('hooks.example.com')).toBe(false)
  })

  test('a user key is a public key, never a private one', () => {
    const pem = '-----BEGIN PUBLIC KEY-----\nMFkwEwYH\n-----END PUBLIC KEY-----'
    expect(looksLikePublicKey(pem)).toBe(true)
    expect(looksLikePublicKey('-----BEGIN PRIVATE KEY-----\nMIGH\n-----END PRIVATE KEY-----')).toBe(false)
    expect(looksLikePublicKey('')).toBe(false)
  })

  test('a status badge is good only when sent, and critical when Torq gave up', () => {
    expect(statusTone('sent')).toBe('good')
    expect(statusTone('undelivered')).toBe('crit')
    expect(statusTone('bounced')).toBe('crit')
    expect(statusTone('queued')).toBe('info')
    expect(statusTone('skipped')).toBe('neutral')
    expect(statusTone('something-new')).toBe('neutral')
  })
})
