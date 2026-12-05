import { useEffect, useSyncExternalStore } from 'react'
import { motion } from '@/motion.generated'

/**
 * The console's keyboard shortcuts (docs/designs/dashboard.md, Shell and navigation → Keyboard). `ShortcutAction` is
 * everything a key can do: go somewhere, open the list of shortcuts, move through the inbox list, or acknowledge or
 * resolve the item in view. A key never changes a release: the unit test over `SHORTCUTS` holds that.
 */
export type ShortcutAction =
  'help' | 'go-inbox' | 'go-projects' | 'next' | 'previous' | 'open' | 'acknowledge' | 'resolve'

export interface Shortcut {
  action: ShortcutAction
  /** `global` works anywhere. `list` works only while the inbox list has focus. */
  scope: 'global' | 'list'
  /** One key, or two pressed one after the other (`g` then `i`). */
  keys: [string] | [string, string]
}

export const SHORTCUTS: readonly Shortcut[] = [
  { action: 'help', scope: 'global', keys: ['?'] },
  { action: 'go-inbox', scope: 'global', keys: ['g', 'i'] },
  { action: 'go-projects', scope: 'global', keys: ['g', 'p'] },
  { action: 'next', scope: 'list', keys: ['j'] },
  { action: 'previous', scope: 'list', keys: ['k'] },
  { action: 'open', scope: 'list', keys: ['Enter'] },
  { action: 'acknowledge', scope: 'list', keys: ['a'] },
  { action: 'resolve', scope: 'list', keys: ['r'] },
]

/** Where `g` then a letter goes. */
export const GO: Record<string, string> = { i: '/inbox', p: '/' }

/** A text field keeps its keys. */
export function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)
}

/** A key with a modifier belongs to the browser or the system. `?` already needs Shift, so Shift alone is allowed. */
const plain = (event: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey'>) =>
  !(event.ctrlKey || event.metaKey || event.altKey)

export interface Chord {
  key: string
  at: number
}

/**
 * One key press against the global map. `pending` is the first key of a sequence that is waiting for its second,
 * and `at` is when it was pressed; the second must come within `window` ms. Returns what the key does (or null) and the
 * pending first key to keep.
 */
export function readGlobal(
  pending: Chord | null,
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey'>,
  now: number,
  window: number = motion.chordWindow,
): { action: ShortcutAction | null; pending: Chord | null } {
  if (!plain(event) || event.key.length !== 1) return { action: null, pending }
  if (event.key === '?') return { action: 'help', pending: null }
  const key = event.key.toLowerCase()
  if (pending && now - pending.at <= window) {
    const second = SHORTCUTS.find(
      (s) => s.scope === 'global' && s.keys.length === 2 && s.keys[0] === pending.key && s.keys[1] === key,
    )
    if (second) return { action: second.action, pending: null }
  }
  const first = SHORTCUTS.some((s) => s.scope === 'global' && s.keys.length === 2 && s.keys[0] === key)
  return { action: null, pending: first ? { key, at: now } : null }
}

/** A key pressed while the inbox list has focus. `Enter` is not here: a row is a link, and a link already opens. */
export function readList(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey'>,
): Extract<ShortcutAction, 'next' | 'previous' | 'acknowledge' | 'resolve'> | null {
  if (!plain(event)) return null
  const hit = SHORTCUTS.find((s) => s.scope === 'list' && s.keys[0] === event.key && s.keys[0] !== 'Enter')
  return (hit?.action as ReturnType<typeof readList>) ?? null
}

// ---- The off switch ------------------------------------------------------------------------------------------------

const STORE = 'torq.shortcuts'
const listeners = new Set<() => void>()
/** The choice, when this browser won't store it. */
let memory: boolean | null = null

const read = (): boolean => {
  try {
    return window.localStorage.getItem(STORE) !== 'off'
  } catch {
    return true
  }
}

/** Single-key shortcuts are on unless the member turned them off (WCAG 2.1.4). The choice is kept in this browser. */
export function setShortcutsOn(on: boolean): void {
  try {
    if (on) window.localStorage.removeItem(STORE)
    else window.localStorage.setItem(STORE, 'off')
  } catch {
    // Storage can be blocked: the choice then holds until the page is reloaded.
    memory = on
  }
  for (const listener of listeners) listener()
}

export function useShortcutsOn(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      window.addEventListener('storage', listener)
      return () => {
        listeners.delete(listener)
        window.removeEventListener('storage', listener)
      }
    },
    () => memory ?? read(),
    () => true,
  )
}

/** A dialog, an alert dialog or a menu is open: the page behind it doesn't take keys. */
const layerOpen = () => document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]') !== null

/**
 * `?`, `g i` and `g p`, while shortcuts are on, no text field has focus, and nothing is open over the page. The
 * shortcuts overlay is itself a dialog, so `?` there does nothing more.
 */
export function useGlobalShortcuts(on: (action: ShortcutAction) => void): void {
  const enabled = useShortcutsOn()
  useEffect(() => {
    if (!enabled) return
    let pending: Chord | null = null
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || isTyping(event.target) || layerOpen()) return
      const result = readGlobal(pending, event, event.timeStamp)
      pending = result.pending
      if (result.action) {
        event.preventDefault()
        on(result.action)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [enabled, on])
}
