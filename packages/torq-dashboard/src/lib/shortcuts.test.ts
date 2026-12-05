import { describe, expect, test } from 'bun:test'
import { GO, SHORTCUTS, readGlobal, readList } from '@/lib/shortcuts'
import type { ActionId } from '@/lib/actions'

const key = (k: string, extra: Partial<KeyboardEvent> = {}) => ({
  key: k,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  ...extra,
})

describe('the shortcut map', () => {
  test('no shortcut changes a release', () => {
    // Every release action the console has. A shortcut that did one would reach devices.
    const release: ActionId[] = ['stop', 'pause', 'raise', 'unpause', 'enable', 'rollback']
    for (const shortcut of SHORTCUTS) expect(release as string[]).not.toContain(shortcut.action)
    const allowed: string[] = ['help', 'go-inbox', 'go-projects', 'next', 'previous', 'open', 'acknowledge', 'resolve']
    const actions: string[] = SHORTCUTS.map((s) => s.action)
    expect(actions.sort()).toEqual([...allowed].sort())
  })

  test('no two shortcuts in a scope share keys, and a sequence key is not also a single key', () => {
    for (const scope of ['global', 'list'] as const) {
      const keys = SHORTCUTS.filter((s) => s.scope === scope).map((s) => s.keys.join(' '))
      expect(new Set(keys).size).toBe(keys.length)
      const singles = SHORTCUTS.filter((s) => s.scope === scope && s.keys.length === 1).map((s) => s.keys[0])
      for (const s of SHORTCUTS.filter((x) => x.scope === scope && x.keys.length === 2)) {
        expect(singles).not.toContain(s.keys[0])
      }
    }
  })

  test('every `g` destination is a console path', () => {
    for (const path of Object.values(GO)) expect(path.startsWith('/')).toBe(true)
  })
})

describe('global keys', () => {
  test('? opens the list, even with Shift held', () => {
    expect(readGlobal(null, key('?', { shiftKey: true } as never), 0).action).toBe('help')
  })

  test('g then i goes to the inbox, and g then p to projects', () => {
    const first = readGlobal(null, key('g'), 100)
    expect(first.action).toBeNull()
    expect(first.pending).toEqual({ key: 'g', at: 100 })
    expect(readGlobal(first.pending, key('i'), 600).action).toBe('go-inbox')
    expect(readGlobal(first.pending, key('p'), 600).action).toBe('go-projects')
  })

  test('the second key must come within the window', () => {
    const first = readGlobal(null, key('g'), 0, 1000)
    expect(readGlobal(first.pending, key('i'), 1000, 1000).action).toBe('go-inbox')
    expect(readGlobal(first.pending, key('i'), 1001, 1000).action).toBeNull()
  })

  test('a key that is not the second ends the sequence', () => {
    const first = readGlobal(null, key('g'), 0)
    const other = readGlobal(first.pending, key('x'), 10)
    expect(other.pending).toBeNull()
    expect(readGlobal(other.pending, key('i'), 20).action).toBeNull()
  })

  test('a modifier leaves the key to the browser', () => {
    expect(readGlobal(null, key('g', { metaKey: true }), 0).pending).toBeNull()
    expect(readGlobal(null, key('?', { ctrlKey: true }), 0).action).toBeNull()
    expect(readGlobal(null, key('Enter'), 0).action).toBeNull()
  })

  test('list keys are not global', () => {
    for (const k of ['j', 'k', 'a', 'r']) expect(readGlobal(null, key(k), 0).action).toBeNull()
  })
})

describe('list keys', () => {
  test('j, k, a and r', () => {
    expect(readList(key('j'))).toBe('next')
    expect(readList(key('k'))).toBe('previous')
    expect(readList(key('a'))).toBe('acknowledge')
    expect(readList(key('r'))).toBe('resolve')
  })

  test('Enter is left to the row, which is a link', () => {
    expect(readList(key('Enter'))).toBeNull()
  })

  test('a modifier or another key does nothing', () => {
    expect(readList(key('r', { metaKey: true }))).toBeNull()
    expect(readList(key('R', {}))).toBeNull()
    expect(readList(key('x'))).toBeNull()
  })
})
