// The gate's connection to a slot that hangs: its kernel keeps the connection, and nobody answers on it.
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { createServer, type AddressInfo, type Socket } from 'node:net'
import { openSlot } from '../src/sim/host/gate/slots'
import { encodePicture, PROTOCOL } from '../src/sim/host/protocol'
import { settle, until } from './host-gate-fake'

function hello(): Buffer {
  const state = { t: 'hello', protocol: PROTOCOL, version: '0', boot: 'boot-0123456789abcdef', android: '15' }
  return Buffer.from(JSON.stringify({ ...state, state: 'ready', lines: [] }))
}

/** A WebSocket server that says `hello` and reads, but never answers a ping. */
function silent(): { server: ReturnType<typeof createServer>; sockets: Socket[] } {
  const sockets: Socket[] = []
  const server = createServer((socket) => {
    sockets.push(socket)
    socket.on('error', () => undefined)
    socket.once('data', (request) => {
      const key = /sec-websocket-key: (.+)\r\n/i.exec(String(request))?.[1] as string
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
      socket.write(frame(1, hello()))
      socket.resume()
    })
  })
  return { server, sockets }
}

/** A server frame without a mask. */
function frame(kind: 1 | 2, data: Buffer): Buffer {
  const head = data.length < 126 ? [0x80 | kind, data.length] : [0x80 | kind, 126, data.length >> 8, data.length & 255]
  return Buffer.concat([Buffer.from(head), data])
}

describe('a slot that wants to stop the gate with many messages', () => {
  const flood = async (message: Buffer) => {
    const { server, sockets } = silent()
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    let closed = 0
    let heard = 0
    const logs: string[] = []
    const slot = openSlot(
      { name: 'sim-1', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, secret: 'secret' },
      {
        now: () => 0,
        reconnectMs: 60_000,
        log: (line) => void logs.push(line),
        used: () => true,
        events: {
          ...{ message: () => undefined, shot: () => undefined, settings: () => undefined },
          hello: () => void heard++,
          picture: () => void heard++,
          closed: () => void closed++,
        },
      },
    )
    try {
      await until(() => slot.boot())
      ;(sockets[0] as Socket).write(Buffer.concat(Array.from({ length: 20_000 }, () => message)))
      await until(() => closed === 1)
      return { heard, logs }
    } finally {
      slot.stop()
      for (const socket of sockets) socket.destroy()
      server.close()
    }
  }

  test('is let go', async () => {
    const tiny = Buffer.from(encodePicture({ key: false, ptsUs: 1, data: new Uint8Array(1) }))
    const { heard, logs } = await flood(frame(2, tiny))
    expect(heard).toBeLessThanOrEqual(5000)
    expect(logs).toEqual(['Slot sim-1: dropped a message: there are too many'])
  })

  test('also when each says hello, which is written to the disk', async () => {
    const { heard, logs } = await flood(frame(1, hello()))
    expect(heard).toBe(100)
    expect(logs).toEqual(['Slot sim-1: dropped a message: it says hello too often'])
  })
})

test('a slot that answers no ping is let go after three', async () => {
  const { server, sockets } = silent()
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  let now = 0
  let closed = 0
  const logs: string[] = []
  const ignore = (): void => undefined
  const slot = openSlot(
    { name: 'sim-1', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, secret: 'secret' },
    {
      now: () => now,
      reconnectMs: 60_000,
      log: (line) => void logs.push(line),
      used: () => true,
      events: {
        ...{ hello: ignore, message: ignore, shot: ignore, settings: ignore, picture: ignore },
        closed: () => void closed++,
      },
    },
  )
  try {
    await until(() => slot.boot())
    for (const at of [20_000, 40_000, 60_000]) {
      now = at
      slot.tick(true)
      await settle()
    }
    expect(closed).toBe(0)
    now = 80_000
    slot.tick(true)
    await until(() => closed === 1)
    expect(slot.boot()).toBeNull()
    expect(logs).toEqual(['Slot sim-1: it does not answer any more'])
  } finally {
    slot.stop()
    for (const socket of sockets) socket.destroy()
    server.close()
  }
})
