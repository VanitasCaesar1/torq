// Masks store secrets in everything Torq prints. Adapted from ShipDeck's `redact` (src/core/credentials/jwt.ts). Every
// secret value a run reads is added here, and every line a command prints passes through `mask`.

/** Values shorter than this are not masked: they would hit ordinary words. */
const MIN_LENGTH = 6
const MASK = '***'
const PEM_BLOCK = /-----BEGIN [^-\n]+-----[\s\S]*?-----END [^-\n]+-----/g
const PEM_MARKER = /-----(?:BEGIN|END) [^-\n]*PRIVATE KEY-----/g

export interface Masker {
  /** Remembers a secret value. A multi-line value is remembered line by line too, and so is its JSON-escaped form. */
  add(value: string): void
  /** The text with every remembered value and every PEM block replaced by `***`. */
  mask(text: string): string
}

/**
 * `env` decides whether this is GitHub Actions; `announce` prints a line that must reach the runner as it is (standard
 * error, which the runner also reads), so it does not pass through `mask`. In GitHub Actions each value is announced once with `::add-mask::`, one
 * line each, because the runner masks line by line.
 */
export function createMasker(env: Record<string, string | undefined>, announce: (line: string) => void): Masker {
  const actions = env.GITHUB_ACTIONS === 'true'
  const values = new Set<string>()
  let ordered: string[] = []

  function remember(value: string): void {
    if (value.length < MIN_LENGTH || values.has(value)) return
    values.add(value)
    ordered = [...values].sort((a, b) => b.length - a.length)
    if (actions) announce(`::add-mask::${value}`)
  }

  return {
    add(value) {
      if (value.length < MIN_LENGTH) return
      const lines = value.split(/\r?\n/).map((line) => line.trim())
      const forms = [value, JSON.stringify(value).slice(1, -1)]
      // The runner masks per line, so a multi-line value is announced per line, never as one multi-line command.
      for (const form of forms) {
        if (form.includes('\n')) continue
        remember(form)
      }
      if (lines.length > 1) for (const line of lines) if (!line.startsWith('-----')) remember(line)
    },
    mask(text) {
      let result = text
      for (const value of ordered) result = result.replaceAll(value, MASK)
      return result.replace(PEM_BLOCK, MASK).replace(PEM_MARKER, MASK)
    },
  }
}
