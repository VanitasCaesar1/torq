import { useSyncExternalStore } from 'react'

export type ThemePref = 'light' | 'dark' | 'system'
export type Theme = 'light' | 'dark'

/** The key theme-init.js reads before first paint. */
export const THEME_KEY = 'torq-theme'

const listeners = new Set<() => void>()
const query = () => window.matchMedia('(prefers-color-scheme: dark)')

export function readPref(): ThemePref {
  try {
    const saved = localStorage.getItem(THEME_KEY)
    if (saved === 'light' || saved === 'dark') return saved
  } catch {}
  return 'system'
}

export function resolve(pref: ThemePref): Theme {
  return pref === 'system' ? (query().matches ? 'dark' : 'light') : pref
}

/**
 * Sets the theme on <html> and in the browser's theme-color. Nothing animates: transitions and animations are
 * switched off for one frame while the attribute flips.
 */
export function applyTheme(pref: ThemePref): void {
  const root = document.documentElement
  root.classList.add('theme-switching')
  root.setAttribute('data-theme', resolve(pref))
  const colour = getComputedStyle(root).getPropertyValue('--background').trim()
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', colour)
  requestAnimationFrame(() => root.classList.remove('theme-switching'))
}

export function setPref(pref: ThemePref): void {
  try {
    if (pref === 'system') localStorage.removeItem(THEME_KEY)
    else localStorage.setItem(THEME_KEY, pref)
  } catch {}
  applyTheme(pref)
  listeners.forEach((listener) => listener())
}

/** The saved preference, kept in step with the system when it is "system". */
export function useThemePref(): [ThemePref, (pref: ThemePref) => void] {
  const pref = useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      const media = query()
      const onSystem = () => {
        if (readPref() === 'system') applyTheme('system')
      }
      media.addEventListener('change', onSystem)
      return () => {
        listeners.delete(listener)
        media.removeEventListener('change', onSystem)
      }
    },
    readPref,
    () => 'system' as const,
  )
  return [pref, setPref]
}
