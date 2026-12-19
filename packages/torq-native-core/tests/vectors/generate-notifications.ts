// Generates notifications.json for the Swift, Kotlin and JavaScript tests: pushes to parse and the cases of the
// recent-message ring. Run: bun packages/torq-native-core/tests/vectors/generate-notifications.ts
//
// iOS cases give the whole `userInfo` the system hands the app. Android cases give an FCM message's `data` map, its
// `notification` part when the app received it in the foreground, and `opened` for a tap's intent extras (which carry
// the data and never the title or body). `expected` is the `PushMessage` JSON, or null for a push Torq did not send.

type Json = Record<string, any>

const ID = '01HZZZZZZZZZZZZZZZZZZZZZZZ'
const message = (o: Json = {}): Json => ({
  messageId: ID,
  title: null,
  body: null,
  url: null,
  data: {},
  silent: false,
  ...o,
})

const ios = [
  {
    name: 'a visible push has its title, body and link',
    userInfo: { aps: { alert: { title: 'Shipped', body: 'On its way' }, sound: 'default' }, torq: { m: ID, u: 'shop://orders/9' } },
    expected: message({ title: 'Shipped', body: 'On its way', url: 'shop://orders/9' }),
  },
  {
    name: 'a push with a body only has no title',
    userInfo: { aps: { alert: { body: 'Hello' } }, torq: { m: ID } },
    expected: message({ body: 'Hello' }),
  },
  {
    name: 'a plain string alert is the body',
    userInfo: { aps: { alert: 'Hello' }, torq: { m: ID } },
    expected: message({ body: 'Hello' }),
  },
  {
    name: 'a push with content-available and no alert is silent',
    userInfo: { aps: { 'content-available': 1 }, torq: { m: ID } },
    expected: message({ silent: true }),
  },
  {
    name: 'a push with an alert and content-available is visible',
    userInfo: { aps: { alert: { title: 'Hi' }, 'content-available': 1 }, torq: { m: ID } },
    expected: message({ title: 'Hi' }),
  },
  {
    name: 'an empty link is no link',
    userInfo: { aps: { alert: { title: 'Hi' } }, torq: { m: ID, u: '' } },
    expected: message({ title: 'Hi' }),
  },
  {
    name: 'a push without torq.m is not Torq’s',
    userInfo: { aps: { alert: { title: 'Hi' } }, torq: { u: 'shop://x' } },
    expected: null,
  },
  { name: 'a push without a torq dictionary is not Torq’s', userInfo: { aps: { alert: { title: 'Hi' } } }, expected: null },
  {
    name: 'an empty message id is not Torq’s',
    userInfo: { aps: { alert: { title: 'Hi' } }, torq: { m: '' } },
    expected: null,
  },
  {
    name: 'a message id over 64 characters is not Torq’s',
    userInfo: { aps: { alert: { title: 'Hi' } }, torq: { m: 'x'.repeat(65) } },
    expected: null,
  },
  {
    name: 'a message id that is not text is not Torq’s',
    userInfo: { aps: { alert: { title: 'Hi' } }, torq: { m: 7 } },
    expected: null,
  },
  {
    name: 'a push with no aps and a torq.m is neither silent nor visible text',
    userInfo: { torq: { m: ID } },
    expected: message(),
  },
]

const android = [
  {
    name: 'a foreground visible push has its title, body, link and data',
    data: { torq_m: ID, torq_u: 'shop://orders/9', order: '9' },
    notification: { title: 'Shipped', body: 'On its way' },
    opened: false,
    expected: message({ title: 'Shipped', body: 'On its way', url: 'shop://orders/9', data: { order: '9' } }),
  },
  {
    name: 'a push with no notification part is silent',
    data: { torq_m: ID, order: '9' },
    notification: null,
    opened: false,
    expected: message({ data: { order: '9' }, silent: true }),
  },
  {
    name: 'a tap has no title or body and is not silent',
    data: { torq_m: ID, torq_u: 'shop://orders/9', order: '9' },
    notification: null,
    opened: true,
    expected: message({ url: 'shop://orders/9', data: { order: '9' } }),
  },
  {
    name: 'a notification part with a body only has no title',
    data: { torq_m: ID },
    notification: { title: null, body: 'Hello' },
    opened: false,
    expected: message({ body: 'Hello' }),
  },
  {
    name: 'an empty link is no link',
    data: { torq_m: ID, torq_u: '' },
    notification: { title: 'Hi', body: null },
    opened: false,
    expected: message({ title: 'Hi' }),
  },
  { name: 'data without torq_m is not Torq’s', data: { torq_u: 'shop://x', a: 'b' }, notification: null, opened: false, expected: null },
  { name: 'an empty message id is not Torq’s', data: { torq_m: '' }, notification: null, opened: false, expected: null },
  {
    name: 'a message id over 64 characters is not Torq’s',
    data: { torq_m: 'x'.repeat(65) },
    notification: null,
    opened: false,
    expected: null,
  },
]

// The ring holds the last 200 ids. `adds` is each id added in turn; `expected` says whether the ring took it as new.
const ids = (n: number) => Array.from({ length: n }, (_, i) => `m${i}`)
const ring = [
  { name: 'a new id is new', adds: ['a'], expected: [true] },
  { name: 'a repeated id is dropped', adds: ['a', 'b', 'a', 'b', 'a'], expected: [true, true, false, false, false] },
  {
    name: 'the 201st oldest id is forgotten',
    adds: [...ids(201), 'm0', 'm200'],
    expected: [...Array(201).fill(true), true, false],
  },
  {
    name: '200 ids are all remembered',
    adds: [...ids(200), 'm0', 'm199'],
    expected: [...Array(200).fill(true), false, false],
  },
  {
    name: 'a repeat does not refresh an id',
    adds: ['x', ...ids(199), 'x', 'y', 'x'],
    expected: [true, ...Array(199).fill(true), false, true, true],
  },
]

await Bun.write(new URL('./notifications.json', import.meta.url), JSON.stringify({ ios, android, ring }, null, 2) + '\n')
console.log(`wrote notifications.json: ${ios.length} iOS, ${android.length} Android, ${ring.length} ring cases`)
