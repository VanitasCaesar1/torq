import { describe, expect, test } from 'bun:test'
import type { ReactElement } from 'react'
import { DEFAULT_INBOX_LABELS, INBOX_STYLE, inboxView, type InboxHandlers, type InboxModel } from '../src/inboxView'
import type { InboxItem } from '../src/notifications'
import { createNitroSocket, hasNitroSocket, WEB_SOCKET_CLASS } from '../src/socket'

const item = (id: string, over: Partial<InboxItem> = {}): InboxItem => ({
  id,
  workflow: null,
  title: `Title ${id}`,
  body: `Body ${id}`,
  url: null,
  data: null,
  seenAt: null,
  readAt: null,
  archivedAt: null,
  interactedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  ...over,
})
const model = (o: Partial<InboxModel> = {}): InboxModel => ({
  items: [],
  unread: 0,
  loading: false,
  labels: DEFAULT_INBOX_LABELS,
  scheme: 'light',
  ...o,
})
const handlers: InboxHandlers = {
  markAll: [{ name: 'markAll' }],
  row: (row) => ({ open: [{ name: `open:${row.id}` }], archive: [{ name: `archive:${row.id}` }] }),
}

function walk(node: unknown, into: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) node.forEach((child) => walk(child, into))
  else if (node && typeof node === 'object' && 'props' in node) {
    into.push(node as ReactElement)
    walk((node as ReactElement<any>).props.children, into)
  }
  return into
}
const texts = (root: ReactElement) =>
  walk(root)
    .filter((el) => el.type === 'Text')
    .map((el) => (el.props as any).children as string)
const gestures = (root: ReactElement) =>
  walk(root).flatMap((el) => ((el.props as any).gestureRecognizers ?? []) as Array<{ name: string }>)

describe('inboxView', () => {
  test('the header stays in every state', () => {
    for (const m of [model(), model({ loading: true }), model({ items: [item('a')], unread: 1 })]) {
      expect(texts(inboxView(m, handlers))).toContain('Notifications')
    }
  })

  test('an empty inbox shows a picture of rows, a short headline and one sentence, and no action', () => {
    const root = inboxView(model(), handlers)
    expect(texts(root)).toEqual(['Notifications', 'All caught up', 'New messages will show up here.'])
    expect(gestures(root)).toEqual([])
    // The picture is built from the rows' own bars.
    expect(walk(root).filter((el) => (el.props as any).layout?.height === INBOX_STYLE.barHeight).length).toBe(4)
  })

  test('a read that failed says so instead of showing the empty state, and a signed-out inbox says to sign in', () => {
    const failed = texts(inboxView(model({ error: 'network' }), handlers))
    expect(failed).toEqual(['Notifications', DEFAULT_INBOX_LABELS.errorTitle, DEFAULT_INBOX_LABELS.errorBody])
    expect(failed).not.toContain(DEFAULT_INBOX_LABELS.emptyTitle)
    expect(texts(inboxView(model({ error: 'user_token_invalid' }), handlers))).toEqual([
      'Notifications',
      DEFAULT_INBOX_LABELS.signedOutTitle,
      DEFAULT_INBOX_LABELS.signedOutBody,
    ])
    // Messages already on screen stay when a later read fails.
    expect(texts(inboxView(model({ error: 'network', items: [item('a')], unread: 1 }), handlers))).toContain('Title a')
    // Loading wins over an earlier error: the placeholders show while it reads again.
    expect(texts(inboxView(model({ error: 'network', loading: true }), handlers))).toEqual(['Notifications'])
  })

  test('loading shows placeholder rows, not the empty state', () => {
    const root = inboxView(model({ loading: true }), handlers)
    expect(texts(root)).toEqual(['Notifications'])
    expect(walk(root).filter((el) => (el.props as any).layout?.height === INBOX_STYLE.barHeight).length).toBe(6)
  })

  test('rows show title and body, open on a tap and archive on the ×', () => {
    const root = inboxView(model({ items: [item('a'), item('b', { readAt: 'x' })], unread: 1 }), handlers)
    expect(texts(root)).toEqual(['Notifications', 'Mark all read', 'Title a', 'Body a', '×', 'Title b', 'Body b', '×'])
    expect(gestures(root).map((g) => g.name)).toEqual(['markAll', 'open:a', 'archive:a', 'open:b', 'archive:b'])
  })

  test('only an unread row has a coloured dot, and "Mark all read" appears only with unread messages', () => {
    const dots = (root: ReactElement) => walk(root).filter((el) => (el.props as any).layout?.width === INBOX_STYLE.dot)
    const root = inboxView(model({ items: [item('a'), item('b', { readAt: 'x' })], unread: 1 }), handlers)
    expect(dots(root).map((el) => (el.props as any).style.background)).toEqual([
      INBOX_STYLE.colors.light.unread,
      'transparent',
    ])
    expect(texts(inboxView(model({ items: [item('a', { readAt: 'x' })] }), handlers))).not.toContain('Mark all read')
  })

  test('a message with no title shows its body as the title', () => {
    const root = inboxView(model({ items: [item('a', { title: null })], unread: 1 }), handlers)
    expect(texts(root)).toContain('Body a')
    expect(texts(root).filter((t) => t === 'Body a').length).toBe(1)
  })
})

describe('the NitroUI WebSocket adapter', () => {
  function fakeRegistry() {
    const sockets: FakeSocket[] = []
    class FakeSocket {
      listeners: Record<string, Array<(arg?: any) => void>> = { opened: [], message: [], closed: [], error: [] }
      closed = 0
      constructor(readonly url: string) {
        sockets.push(this)
      }
      private add(kind: string, listener: (arg?: any) => void) {
        this.listeners[kind]!.push(listener)
        return { remove: () => void (this.listeners[kind] = this.listeners[kind]!.filter((l) => l !== listener)) }
      }
      addOnOpenedListener(l: () => void) {
        return this.add('opened', l)
      }
      addOnMessageReceivedListener(l: (d: string | ArrayBuffer) => void) {
        return this.add('message', l)
      }
      addOnClosedListener(l: () => void) {
        return this.add('closed', l)
      }
      addOnErrorListener(l: (e: Error) => void) {
        return this.add('error', l)
      }
      close() {
        this.closed++
      }
      fire(kind: string, arg?: any) {
        for (const l of [...this.listeners[kind]!]) l(arg)
      }
    }
    const registry = {
      hasHybridClass: (key: string) => key === WEB_SOCKET_CLASS,
      getHybridClass: (key: string) => {
        expect(key).toBe(WEB_SOCKET_CLASS)
        return FakeSocket
      },
    }
    return { registry, sockets }
  }

  test('knows whether this NitroUI has a WebSocket', () => {
    expect(hasNitroSocket(fakeRegistry().registry)).toBe(true)
    expect(hasNitroSocket({ hasHybridClass: () => false, getHybridClass: () => undefined })).toBe(false)
  })

  test('opens, delivers text frames, drops binary ones and ends once on an error then a close', () => {
    const { registry, sockets } = fakeRegistry()
    const socket = createNitroSocket('wss://torq.example/v1/notify/inbox/socket?ticket=t', registry)
    expect(sockets[0]!.url).toBe('wss://torq.example/v1/notify/inbox/socket?ticket=t')
    const events: string[] = []
    socket.onopen = () => events.push('open')
    socket.onmessage = (data) => events.push(`message:${data}`)
    socket.onclose = () => events.push('close')
    sockets[0]!.fire('opened')
    sockets[0]!.fire('message', '{"type":"ping"}')
    sockets[0]!.fire('message', new ArrayBuffer(2))
    sockets[0]!.fire('error', new Error('reset'))
    sockets[0]!.fire('closed')
    expect(events).toEqual(['open', 'message:{"type":"ping"}', 'close'])
    // Its listeners are removed once it ended.
    expect(Object.values(sockets[0]!.listeners).flat()).toEqual([])
  })

  test('close() closes the native socket once and silences it', () => {
    const { registry, sockets } = fakeRegistry()
    const socket = createNitroSocket('wss://x/', registry)
    const events: string[] = []
    socket.onclose = () => events.push('close')
    socket.close()
    socket.close()
    sockets[0]!.fire('closed')
    expect(sockets[0]!.closed).toBe(1)
    expect(events).toEqual([])
  })
})
