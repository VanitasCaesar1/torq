import { describe, expect, test } from 'bun:test'
import { adaptWebSocket, type GlobalWebSocket } from '../src/socket'

function fake() {
  const socket: GlobalWebSocket & { closed: number } = {
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    closed: 0,
    close() {
      this.closed++
    },
  }
  return socket
}

describe('adaptWebSocket', () => {
  test('opens the address, delivers text frames and drops binary ones', () => {
    const native = fake()
    let url = ''
    const socket = adaptWebSocket((address) => {
      url = address
      return native
    }, 'wss://torq.example/v1/notify/inbox/socket?ticket=t')
    expect(url).toBe('wss://torq.example/v1/notify/inbox/socket?ticket=t')
    const events: string[] = []
    socket.onopen = () => events.push('open')
    socket.onmessage = (data) => events.push(`message:${data}`)
    native.onopen?.({})
    native.onmessage?.({ data: '{"type":"ping"}' })
    native.onmessage?.({ data: new ArrayBuffer(1) })
    expect(events).toEqual(['open', 'message:{"type":"ping"}'])
  })

  test('an error then a close ends it once, and clears the native handlers', () => {
    const native = fake()
    const socket = adaptWebSocket(() => native, 'wss://x/')
    let closes = 0
    socket.onclose = () => closes++
    native.onerror?.({})
    expect(closes).toBe(1)
    expect(native.onclose).toBeNull()
    expect(native.onmessage).toBeNull()
  })

  test('close() closes the native socket once and says nothing more', () => {
    const native = fake()
    const socket = adaptWebSocket(() => native, 'wss://x/')
    let closes = 0
    socket.onclose = () => closes++
    socket.close()
    socket.close()
    expect(native.closed).toBe(1)
    expect(closes).toBe(0)
  })
})
