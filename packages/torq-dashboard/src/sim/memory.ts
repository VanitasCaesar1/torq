// The small pictures of the tape (docs/designs/sim-host.md, "The tape"): the page's own screen, every 10 seconds and at
// each mark, and the check's screenshots for the time before it connected. The gate decodes no video.

export const EVERY_MS = 10_000
const WIDTH = 48
const MOST = 900

export interface Small {
  /** Milliseconds since the session got its slot. */
  at: number
  image: CanvasImageSource
  width: number
  height: number
}

/** The newest picture at or before each moment. */
export function picked<T extends { at: number }>(pictures: T[], moments: number[]): (T | null)[] {
  const sorted = [...pictures].sort((a, b) => a.at - b.at)
  let next = 0
  let last: T | null = null
  return moments.map((moment) => {
    while (next < sorted.length && (sorted[next] as T).at <= moment) last = sorted[next++] as T
    return last
  })
}

/**
 * Keeps them in the order of time. When full, the one that is missed least goes: its two neighbours are the closest
 * together. So what stays spans the whole session evenly, however long it gets.
 */
export function addPicture<T extends { at: number }>(all: T[], picture: T, most = MOST): void {
  let index = all.length
  while (index > 0 && (all[index - 1] as T).at > picture.at) index--
  all.splice(index, 0, picture)
  if (all.length <= most) return
  const around = (at: number): number => (all[at + 1] as T).at - (all[at - 1] as T).at
  let least = 1
  for (let at = 2; at < all.length - 1; at++) if (around(at) < around(least)) least = at
  all.splice(least, 1)
}

export interface Memory {
  all: Small[]
  /** Keeps a small copy of what the screen shows. */
  keep: (at: number, screen: HTMLCanvasElement) => void
  /** A screenshot of the check, loaded from the gate. */
  load: (at: number, url: string, done: () => void) => void
  subscribe: (listener: () => void) => () => void
}

export function openMemory(): Memory {
  const all: Small[] = []
  const loaded = new Set<string>()
  const listeners = new Set<() => void>()

  function add(picture: Small): void {
    addPicture(all, picture)
    for (const listener of listeners) listener()
  }

  return {
    all,
    keep(at, screen) {
      if (screen.width === 0 || screen.dataset.drawn === undefined) return
      const copy = document.createElement('canvas')
      copy.width = WIDTH * 2
      copy.height = Math.round((WIDTH * 2 * screen.height) / screen.width)
      copy.getContext('2d')?.drawImage(screen, 0, 0, copy.width, copy.height)
      add({ at, image: copy, width: copy.width, height: copy.height })
    },
    load(at, url, done) {
      if (loaded.has(url)) return
      loaded.add(url)
      const image = new Image()
      image.onload = () => {
        add({ at, image, width: image.naturalWidth, height: image.naturalHeight })
        done()
      }
      image.src = url
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
