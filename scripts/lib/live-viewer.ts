/** A sim's live page without a browser, for `scripts/sim-host-proof.ts`: it goes through a link and takes what comes. */
import {
  BINARY,
  decodePicture,
  decodeSettings,
  PROTOCOL,
  type LiveMessage,
  type PageMessage,
} from '../../packages/torq-cli/src/sim/host/protocol'

export interface Viewer {
  messages: LiveMessage[]
  /** The size of the pictures, as it was told each time. */
  sizes: { width: number; height: number }[]
  /** How many pictures came, and how long after the start the first one did. */
  pictures: number
  firstPictureMs: number | null
  send: (message: PageMessage) => void
  /** Waits for what `find` returns. */
  sees: <T>(what: string, find: () => T | null | undefined | false) => Promise<T>
  close: () => void
}

async function sees<T>(what: string, find: () => T | null | undefined | false): Promise<T> {
  const end = Date.now() + 20_000
  for (;;) {
    const found = find()
    if (found !== null && found !== undefined && found !== false) return found
    if (Date.now() > end) throw new Error(`the page did not see ${what} in 20 s`)
    await Bun.sleep(10)
  }
}

const open = new Set<WebSocket>()

/** Ends what a case left open when it stopped early: a person who still drives would keep the next cases from the sim. */
export function closeViewers(): void {
  for (const socket of open) socket.close()
}

/** `kind` is the link's: `p` for a person who may drive, `w` for one who only watches. */
export async function openViewer(gate: string, token: string, session: string, kind: 'p' | 'w'): Promise<Viewer> {
  const post = (path: string, body: unknown, headers: Record<string, string>) =>
    fetch(`${gate}${path}`, { method: 'POST', body: JSON.stringify(body), headers })
  const made = await post(`/v1/sessions/${session}/links`, { kind, for: null }, { authorization: `Bearer ${token}` })
  if (!made.ok) throw new Error(`no link: ${made.status} ${await made.text()}`)
  const secret = new URL(((await made.json()) as { url: string }).url).hash.slice(1)
  const entered = await post('/v1/enter', { session, secret }, { origin: gate })
  const cookie = entered.headers.get('set-cookie')?.split(';')[0]
  if (!entered.ok || cookie === undefined) throw new Error(`the link was refused: ${entered.status}`)

  const started = performance.now()
  // Bun takes headers here; the standard type does not know them.
  const socket = new WebSocket(`${gate.replace(/^http/, 'ws')}/v1/sessions/${session}/live?v=${PROTOCOL}`, {
    headers: { cookie, origin: gate },
  } as never)
  open.add(socket)
  socket.addEventListener('close', () => open.delete(socket))
  socket.binaryType = 'arraybuffer'
  const viewer: Viewer = {
    messages: [],
    sizes: [],
    pictures: 0,
    firstPictureMs: null,
    send: (message) => socket.send(JSON.stringify(message)),
    sees,
    close: () => socket.close(),
  }
  socket.addEventListener('message', ({ data }) => {
    if (typeof data === 'string') return void viewer.messages.push(JSON.parse(data) as LiveMessage)
    const bytes = new Uint8Array(data as ArrayBuffer)
    if (bytes[0] === BINARY.settings) {
      const { width, height } = decodeSettings(bytes)
      viewer.sizes.push({ width, height })
    } else {
      // The first one has to be whole, or a decoder shows nothing.
      if (viewer.pictures === 0 && !decodePicture(bytes).key) throw new Error('the first picture is not a key picture')
      viewer.firstPictureMs ??= Math.round(performance.now() - started)
      viewer.pictures++
    }
  })
  await sees('hello', () => viewer.messages[0]?.t === 'hello')
  return viewer
}
