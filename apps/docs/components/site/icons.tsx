// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
// The micro icons and the GitHub mark are copied from there (Nucleo Micro Bold, drawn by hand for the GitHub mark).
// The three Why icons are drawn here in the same two-tone 18px fill style. No icon package is installed.
import type { ReactNode } from 'react'

/** A Nucleo Micro Bold icon on its 20px grid, in its outline style. CSS sets the size. */
function MicroIcon({ children }: { children: ReactNode }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="20px" height="20px" viewBox="0 0 20 20" aria-hidden>
      <g fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2">
        {children}
      </g>
    </svg>
  )
}

export function CopyIcon() {
  return (
    <MicroIcon>
      <path d="m13,7h2c1.105,0,2,.895,2,2v6c0,1.105-.895,2-2,2h-6c-1.105,0-2-.895-2-2v-2" />
      <rect x="3" y="3" width="10" height="10" rx="2" ry="2" />
    </MicroIcon>
  )
}

export function CheckIcon() {
  return (
    <MicroIcon>
      <polyline points="4 11 8 15 16 5" />
    </MicroIcon>
  )
}

export function ArrowIcon() {
  return (
    <MicroIcon>
      <line x1="3" y1="10" x2="17" y2="10" />
      <polyline points="12 15 17 10 12 5" />
    </MicroIcon>
  )
}

// Three lines with a bullet each, for the docs sidebar's Changelog link.
export function ChangelogIcon() {
  return (
    <MicroIcon>
      <line x1="8" y1="5" x2="17" y2="5" />
      <line x1="8" y1="10" x2="17" y2="10" />
      <line x1="8" y1="15" x2="17" y2="15" />
      <line x1="3" y1="5" x2="3.01" y2="5" />
      <line x1="3" y1="10" x2="3.01" y2="10" />
      <line x1="3" y1="15" x2="3.01" y2="15" />
    </MicroIcon>
  )
}

// A five-point star in the same outline style, for the header's Star button. CSS can fill it.
export function StarIcon() {
  return (
    <MicroIcon>
      <polygon points="10 3 12.06 7.77 17.23 8.25 13.33 11.68 14.47 16.75 10 14.1 5.53 16.75 6.67 11.68 2.77 8.25 7.94 7.77" />
    </MicroIcon>
  )
}

// Nucleo has no brand logos, so this one is drawn here.
export function GitHubIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden>
      <path
        fill="currentColor"
        d="M12 2a10 10 0 0 0-3.2 19.5c.5.1.7-.2.7-.5v-1.7c-2.8.6-3.4-1.3-3.4-1.3-.4-1.2-1.1-1.5-1.1-1.5-.9-.6.1-.6.1-.6 1 .1 1.5 1 1.5 1 .9 1.5 2.3 1.1 2.9.8.1-.6.3-1.1.6-1.3-2.2-.3-4.6-1.1-4.6-5 0-1.1.4-2 1-2.7-.1-.3-.4-1.3.1-2.7 0 0 .8-.3 2.8 1a9.6 9.6 0 0 1 5 0c1.9-1.3 2.8-1 2.8-1 .5 1.4.2 2.4.1 2.7.6.7 1 1.6 1 2.7 0 3.9-2.4 4.7-4.6 5 .4.3.7.9.7 1.9V21c0 .3.2.6.7.5A10 10 0 0 0 12 2Z"
      />
    </svg>
  )
}

// Two-tone fill paths on an 18px grid: the first is solid, the second is drawn at 40% opacity.
const reasonPaths = {
  // An arrow leaving a tray, for updates without a store release.
  update: [
    'M8.47 1.72a.75.75 0 0 1 1.06 0l3.5 3.5a.75.75 0 0 1-1.06 1.06L9.75 4.06V11a.75.75 0 0 1-1.5 0V4.06L6.03 6.28a.75.75 0 0 1-1.06-1.06l3.5-3.5Z',
    'M2.5 10.75a.75.75 0 0 1 1.5 0v2.5c0 .41.34.75.75.75h8.5c.41 0 .75-.34.75-.75v-2.5a.75.75 0 0 1 1.5 0v2.5a2.25 2.25 0 0 1-2.25 2.25h-8.5A2.25 2.25 0 0 1 2.5 13.25v-2.5Z',
  ],
  // Three bars of different heights, for the console's release health.
  health: [
    'M7.5 3a1.5 1.5 0 0 1 3 0v11.5a1.5 1.5 0 0 1-3 0V3Z',
    'M2 9.5a1.5 1.5 0 0 1 3 0v5a1.5 1.5 0 0 1-3 0v-5ZM13 6.5a1.5 1.5 0 0 1 3 0v8a1.5 1.5 0 0 1-3 0v-8Z',
  ],
  // A quarter of a circle filled in, for staged rollouts.
  rollout: ['M9 1.5A7.5 7.5 0 0 1 16.5 9H9V1.5Z', 'M9 1.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15Z'],
  // A check on a shield, for signed updates.
  signed: [
    'M12.03 6.97a.75.75 0 0 1 0 1.06l-3.5 3.5a.75.75 0 0 1-1.06 0l-1.5-1.5a.75.75 0 1 1 1.06-1.06l.97.97 2.97-2.97a.75.75 0 0 1 1.06 0Z',
    'M9 1.25 14.75 3.4v4.85c0 3.7-2.4 6.8-5.75 8.1-3.35-1.3-5.75-4.4-5.75-8.1V3.4L9 1.25Z',
  ],
  // Two arrowheads pointing back, for the automatic rollback.
  rollback: [
    'M8.5 4.3v9.4a.6.6 0 0 1-.97.47L1.95 9.47a.6.6 0 0 1 0-.94l5.58-4.7a.6.6 0 0 1 .97.47Z',
    'M16 4.3v9.4a.6.6 0 0 1-.97.47L9.45 9.47a.6.6 0 0 1 0-.94l5.58-4.7a.6.6 0 0 1 .97.47Z',
  ],
  // A cloud over a ledge, for your own Cloudflare account.
  cloud: [
    'M9 2.5a4.25 4.25 0 0 0-4.07 3.04A3.5 3.5 0 0 0 5.5 12.5h7a3.75 3.75 0 0 0 .56-7.46A4.25 4.25 0 0 0 9 2.5Z',
    'M5.5 14.25h7a.75.75 0 0 1 0 1.5h-7a.75.75 0 0 1 0-1.5Z',
  ],
} as const

/** The Why cells' icons, shown at 16px. */
export function ReasonIcon({ name }: { name: keyof typeof reasonPaths }) {
  const [solid, faded] = reasonPaths[name]
  return (
    // Inline size, so it wins over the cell's 24px icon rule.
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18" aria-hidden style={{ width: 16, height: 16 }}>
      <path fillRule="evenodd" clipRule="evenodd" d={solid} fill="currentColor" />
      <path fillRule="evenodd" clipRule="evenodd" d={faded} fill="currentColor" fillOpacity="0.4" />
    </svg>
  )
}
