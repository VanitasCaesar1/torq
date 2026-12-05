import type { BannerScheme } from './banner-style'
import { nitroProxy } from './proxy'

// What the banner and the feedback sheet share: the system's colour scheme and tap recognizers, both reached through
// NitroUI's class registry so Torq adds no NitroUI import.

let appearance: any

export function systemScheme(): BannerScheme {
  try {
    appearance ??= new (nitroProxy().getHybridClass('renderer.Appearance'))()
    return appearance.getColorScheme() === 'dark' ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

export function subscribeToScheme(onChange: () => void): () => void {
  try {
    systemScheme()
    const subscription = appearance.addOnColorSchemeChangedListener(onChange)
    return () => subscription.remove()
  } catch {
    return () => {}
  }
}

/** A tap recognizer, or undefined when this NitroUI has none. `dispose()` it when it is no longer used. */
export function tapRecognizer(onTap: () => void): any {
  try {
    const recognizer = new (nitroProxy().getHybridClass('renderer.TapGestureRecognizer'))()
    recognizer.onTap = onTap
    return recognizer
  } catch {
    return undefined
  }
}
