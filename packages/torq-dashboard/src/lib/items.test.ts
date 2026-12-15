import { describe, expect, test } from 'bun:test'
import { QueryClient } from '@tanstack/react-query'
import type { Item, ItemResponse, ItemsResponse } from 'torq-protocol'
import { keys } from '@/lib/api'
import {
  eventItemHref,
  itemHref,
  matches,
  newest,
  parseFilter,
  parseShow,
  patch,
  reportHref,
  sameItem,
  showSearch,
  validateFeedbackSearch,
  validateInboxSearch,
  viewSearch,
  withTags,
} from '@/lib/items'

const item = (over: Partial<Item> = {}): Item => ({
  appId: 'my-app',
  number: 12,
  kind: 'failure_rate',
  severity: 'alert',
  platform: 'ios',
  channel: 'production',
  releaseId: '01JG8Q2M3K5N7P9R2T4V6X8Z0B',
  state: 'open',
  title: 'Failure rate is above 5%',
  detail: null,
  firstAt: '2026-12-05T11:46:00.000Z',
  lastAt: '2026-12-05T11:46:00.000Z',
  quietUntil: null,
  autoPausedAt: null,
  assignee: null,
  assigneeName: null,
  tags: [],
  actedBy: null,
  actedAt: null,
  ...over,
})

describe('filters', () => {
  test('an unknown filter is Open', () => {
    expect(parseFilter('mine')).toBe('mine')
    expect(parseFilter('resolved')).toBe('open')
    expect(parseFilter(undefined)).toBe('open')
  })

  test('Open and the severity filters hold unresolved items only', () => {
    expect(matches(item(), 'open', null)).toBe(true)
    expect(matches(item({ state: 'acknowledged' }), 'open', null)).toBe(true)
    expect(matches(item({ state: 'resolved' }), 'open', null)).toBe(false)
    expect(matches(item({ state: 'resolved' }), 'alerts', null)).toBe(false)
    expect(matches(item(), 'alerts', null)).toBe(true)
    expect(matches(item(), 'reports', null)).toBe(false)
    expect(matches(item({ severity: 'report' }), 'reports', null)).toBe(true)
    expect(matches(item({ severity: 'reminder' }), 'reminders', null)).toBe(true)
  })

  test('Mine is the items assigned to the member, and nobody’s with no member', () => {
    expect(matches(item({ assignee: 'u-sam' }), 'mine', 'u-sam')).toBe(true)
    expect(matches(item({ assignee: 'u-priya' }), 'mine', 'u-sam')).toBe(false)
    expect(matches(item(), 'mine', 'u-sam')).toBe(false)
    expect(matches(item({ assignee: 'u-sam' }), 'mine', null)).toBe(false)
  })
})

describe('order and addresses', () => {
  test('newest first by when it opened, then by project, then by the higher number', () => {
    const a = item({ number: 1, firstAt: '2026-12-05T08:00:00.000Z' })
    const b = item({ number: 2, firstAt: '2026-12-05T11:00:00.000Z' })
    const c = item({ appId: 'other-app', number: 1, firstAt: '2026-12-05T11:00:00.000Z' })
    const d = item({ number: 3, firstAt: '2026-12-05T11:00:00.000Z' })
    expect([a, b, c, d].sort(newest).map((i) => `${i.appId}/${i.number}`)).toEqual([
      'my-app/3',
      'my-app/2',
      'other-app/1',
      'my-app/1',
    ])
  })

  test('numbers are unique only within an app', () => {
    expect(sameItem(item(), item())).toBe(true)
    expect(sameItem(item(), item({ appId: 'other-app' }))).toBe(false)
  })

  test('an item’s address, including the deployment’s own', () => {
    expect(itemHref(item())).toBe('/inbox/my-app/12')
    expect(itemHref(item({ appId: '*', number: 1 }))).toBe('/inbox/*/1')
    expect(itemHref({ appId: 'my app', number: 3 })).toBe('/inbox/my%20app/3')
  })

  test('a chart event goes to the item whose number it holds', () => {
    const href = eventItemHref('my-app')
    expect(href({ detail: { number: 12 } })).toBe('/inbox/my-app/12')
    expect(href({ detail: { number: 'x' } })).toBeNull()
    expect(href({ detail: null })).toBeNull()
  })
})

describe('the query string', () => {
  test('only what differs from the default is kept', () => {
    expect(validateInboxSearch({})).toEqual({})
    expect(validateInboxSearch({ filter: 'open' })).toEqual({})
    expect(validateInboxSearch({ filter: 'mine', appId: 'my-app' })).toEqual({ filter: 'mine', appId: 'my-app' })
    expect(validateInboxSearch({ filter: 'nonsense', appId: '' })).toEqual({})
    expect(validateInboxSearch({ confirm: 'pause' })).toEqual({ confirm: 'pause' })
    expect(validateInboxSearch({ confirm: 'stop' })).toEqual({})
  })

  test('a link between items keeps the view and drops confirm', () => {
    expect(viewSearch({})).toBe('')
    expect(viewSearch({ filter: 'alerts', appId: 'my-app', confirm: 'pause' })).toBe('?filter=alerts&appId=my-app')
    expect(viewSearch({ filter: 'open' })).toBe('')
  })
})

describe('the Feedback page', () => {
  test('an unknown view is Open, and Resolved is a view here', () => {
    expect(parseShow('resolved')).toBe('resolved')
    expect(parseShow('mine')).toBe('mine')
    expect(parseShow('alerts')).toBe('open')
    expect(parseShow(undefined)).toBe('open')
  })

  test('only what differs from the default is kept in its query string', () => {
    expect(validateFeedbackSearch({ show: 'open' })).toEqual({})
    expect(validateFeedbackSearch({ show: 'resolved', appId: 'my-app', confirm: 'pause' })).toEqual({
      show: 'resolved',
      appId: 'my-app',
    })
    expect(showSearch({})).toBe('')
    expect(showSearch({ show: 'mine', appId: 'my-app' })).toBe('?show=mine&appId=my-app')
  })

  test('a report has its own address on the page', () => {
    expect(reportHref({ appId: 'my-app', number: 9 })).toBe('/feedback/my-app/9')
  })
})

describe('tags on a list row', () => {
  const key = { appId: 'my-app', number: 12 }
  const seed = (client: QueryClient, tags: string[]) => {
    client.setQueryData<ItemsResponse>([...keys.items, 'open-alert'], { items: [item({ tags }), item({ number: 13 })] })
    client.setQueryData<ItemResponse>(keys.item(key.appId, key.number), { item: item({ tags }), tags })
  }
  const row = (client: QueryClient, number = 12) =>
    client.getQueryData<ItemsResponse>([...keys.items, 'open-alert'])?.items.find((i) => i.number === number)

  test('a tag change edits the row’s own tags, the item’s answer and only that item', () => {
    const client = new QueryClient()
    seed(client, ['billing'])
    patch(
      client,
      key,
      (i) => i,
      (t) => withTags(t, ['urgent'], ['billing']),
    )
    expect(row(client)?.tags).toEqual(['urgent'])
    expect(row(client, 13)?.tags).toEqual([])
    const own = client.getQueryData<ItemResponse>(keys.item(key.appId, key.number))
    expect(own?.tags).toEqual(['urgent'])
    expect(own?.item.tags).toEqual(['urgent'])
  })

  test('a change that is not about tags leaves them', () => {
    const client = new QueryClient()
    seed(client, ['billing', 'ios'])
    patch(client, key, (i) => ({ ...i, assignee: 'u-sam', assigneeName: 'Sam' }))
    expect(row(client)).toMatchObject({ assigneeName: 'Sam', tags: ['billing', 'ios'] })
  })

  test('a state change moves the item between the lists of its own severity only', () => {
    const client = new QueryClient()
    const list = (scope: string) => client.getQueryData<ItemsResponse>([...keys.items, scope])?.items.length
    client.setQueryData<ItemsResponse>([...keys.items, 'open-alert'], { items: [item()] })
    client.setQueryData<ItemsResponse>([...keys.items, 'acknowledged-alert'], { items: [] })
    client.setQueryData<ItemsResponse>([...keys.items, 'acknowledged-report'], { items: [] })
    patch(client, key, (i) => ({ ...i, state: 'acknowledged' }))
    expect(list('open-alert')).toBe(0)
    expect(list('acknowledged-alert')).toBe(1)
    expect(list('acknowledged-report')).toBe(0)
  })

  test('the tags come out sorted, without repeats', () => {
    expect(withTags(['b', 'a'], ['c', 'a'], ['b'])).toEqual(['a', 'c'])
  })
})
