// The local end of an SSH tunnel (docs/designs/sim-host.md, "Commands"). A process of Torq's holds the port on
// 127.0.0.1 for as long as the tunnel lives, and `ssh` forwards a unix socket in a folder that only this account can
// open. So another account on the machine can neither take the port nor answer in the gate's place, also while `ssh`
// signs in, ends or starts again.
import type { EventEmitter } from 'node:events'
import { mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { connect, createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

/** The most bytes of a unix socket's path: `sun_path` holds 104 on macOS and 108 on Linux, with the closing zero. */
const PATH_BYTES = process.platform === 'linux' ? 107 : 103

const FOLDER = /^torq-[A-Za-z0-9]{6}$/
/** The file in a socket's folder that says whose it is. */
const OWNER = 'owner'

/** Where the folders are. */
const folderBase = (base: string = tmpdir()): string =>
  // `mkdtemp` adds six characters.
  /^[\w/.+-]+$/.test(base) && Buffer.byteLength(join(base, 'torq-XXXXXX', 's')) <= PATH_BYTES ? base : '/tmp'

/**
 * A new folder of mode 0700 and the path of the socket `ssh` is to make in it. `ssh` reads `:` in `-L` as a separator
 * and expands `%` and `${…}`, so a temporary folder with such a name, or one too long for a socket, gives way to
 * `/tmp`. What others can write there does not matter: the new folder is this account's alone.
 */
export function socketFolder(base?: string): { folder: string; socket: string; remove(): void } {
  const folder = mkdtempSync(join(folderBase(base), 'torq-'))
  return { folder, socket: join(folder, 's'), remove: () => rmSync(folder, { recursive: true, force: true }) }
}

/** Removes a folder that `socketFolder` made for a process that was killed. Its name comes from a file. */
export function removeSocketFolder(folder: string): void {
  if (!FOLDER.test(basename(folder))) return
  try {
    for (const name of ['s', OWNER]) rmSync(join(folder, name), { force: true })
    rmdirSync(folder)
  } catch {
    // It is gone, or holds something that is not Torq's.
  }
}

export interface Owner {
  /** The process that started `ssh`. */
  torq: { pid: number; start: string }
  ssh: { pid: number; start: string }
  /** Where these pids are (pid-space.ts). */
  space: string
}

/** Says in the folder whose it is. In one step, so the folder is not removed in the midst of it. */
export const writeOwner = (folder: string, owner: Owner): void =>
  writeFileSync(join(folder, OWNER), JSON.stringify(owner), { mode: 0o600 })

/** The folders of this account that say whose they are. In `/tmp` others can make one, and name any process in it. */
export async function ownedFolders(base?: string) {
  const at = folderBase(base)
  const found: { folder: string; owner: Owner; touched: number }[] = []
  for (const name of (await readdir(at).catch(() => [] as string[])).filter((one) => FOLDER.test(one))) {
    const folder = join(at, name)
    try {
      const made = await lstat(folder)
      if (!made.isDirectory() || made.uid !== process.getuid?.()) continue
      const owner = JSON.parse(await readFile(join(folder, OWNER), 'utf8')) as Owner
      found.push({ folder, owner, touched: made.mtimeMs })
    } catch {
      // It went meanwhile, or does not say.
    }
  }
  return found
}

/** True when something accepts connections on the socket: for `ssh`'s, once it has signed in. */
export const accepts = (path: string): Promise<boolean> =>
  new Promise((done) => {
    const socket = connect({ path })
    socket.once('connect', () => {
      socket.destroy()
      done(true)
    })
    socket.once('error', () => done(false))
  })

/** Sends what each end says to the other, no faster than it is taken. An error of either ends both. */
function pipeBoth(one: Socket, other: Socket): void {
  for (const [from, to] of [
    [one, other],
    [other, one],
  ] as const) {
    from.on('error', () => {
      from.destroy()
      to.destroy()
    })
    // It is gone in both directions, so the other has nothing left to wait for once it has sent what it holds.
    from.once('close', () => (to.writableFinished ? to.destroy() : to.end(() => to.destroy())))
    from.pipe(to)
  }
}

export interface Front {
  port: number
  /** Something has been answered through the port. */
  answered: boolean
  /** Closes the connections that are open: what an `ssh` that ended carried. A kept one would never be answered. */
  drop(): void
  close(): void
}

/**
 * Listens on a free port of 127.0.0.1. Each connection goes to the socket `to` names now; with none, or one that does
 * not accept, it is closed at once and nothing of it is read.
 */
export function holdPort(to: () => string | null): Promise<Front> {
  const open = new Set<Socket>()
  const front: Front = { port: 0, answered: false, drop: () => {}, close: () => {} }
  const track = (socket: Socket) => {
    open.add(socket)
    socket.once('close', () => open.delete(socket))
  }
  const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (near) => {
    track(near)
    const path = to()
    if (path === null) return void near.destroy()
    const far = connect({ path, allowHalfOpen: true })
    track(far)
    const refused = () => near.destroy()
    far.once('error', refused)
    near.on('error', () => far.destroy())
    far.once('connect', () => {
      far.off('error', refused)
      // It may have hung up meanwhile, and says so only once.
      if (near.destroyed) return void far.destroy()
      pipeBoth(near, far)
      far.once('data', () => (front.answered = true))
    })
  })
  return new Promise((done, fail) => {
    // The types give a server no events.
    ;(server as unknown as EventEmitter).on('error', fail)
    server.listen(0, '127.0.0.1', () => {
      const drop = () => {
        for (const socket of open) socket.destroy()
      }
      const close = () => {
        server.close()
        drop()
      }
      done(Object.assign(front, { port: (server.address() as { port: number }).port, drop, close }))
    })
  })
}
