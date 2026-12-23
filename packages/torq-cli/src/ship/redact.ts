// Masks store secrets in everything Torq prints. Adapted from ShipDeck's `redact` (src/core/credentials/jwt.ts). Every
// secret value a run reads is added here, and every line a command prints passes through `mask`.

/** Values shorter than this are not masked: they would hit ordinary words. */
const MIN_LENGTH = 6
const MASK = '***'
const PEM_BEGIN = /-----BEGIN [^-\n]+-----/g
const PEM_END = /-----END [^-\n]+-----/g
const PEM_MARKER = /-----(?:BEGIN|END) [^-\n]*PRIVATE KEY-----/g
/** Torq's own tokens, and any bearer token: an app's log can hold one that nobody told Torq about. */
const TORQ_TOKEN = /\btorq_(?:pat|svc)_[A-Za-z0-9_-]{6,}/g
/** A sim host's token. Its whole length, so `torq_sim_network`, a file of the sim build, stays readable. */
const SIM_TOKEN = /\btorq_sim_[A-Za-z0-9_-]{43,}/g
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi
/** One that looks like a token: with a digit in it, or 20 characters long. "The standard bearer illustration" has none. */
const LIKELY_BEARER = /\b(Bearer\s+)(?=[A-Za-z._~+/-]*[0-9]|[A-Za-z._~+/-]{20})[A-Za-z0-9._~+/-]{8,}=*/gi

/**
 * Each PEM block as `***`, in one pass. One expression for a whole block takes time with the square of the number of
 * BEGIN lines that have no END, and an app's log or a slot's crash record may hold a great many.
 */
function maskBlocks(text: string): string {
  let result = ''
  let from = 0
  for (;;) {
    PEM_BEGIN.lastIndex = from
    const begin = PEM_BEGIN.exec(text)
    if (begin === null) break
    PEM_END.lastIndex = PEM_BEGIN.lastIndex
    // With no END after this BEGIN there is none after a later one either.
    if (PEM_END.exec(text) === null) break
    result += text.slice(from, begin.index) + MASK
    from = PEM_END.lastIndex
  }
  return result + text.slice(from)
}

export interface Masker {
  /** Remembers a secret value. A multi-line value is remembered line by line too, and so is its JSON-escaped form. */
  add(value: string): void
  /** The text with every remembered value, PEM block, bearer token and Torq token replaced by `***`. */
  mask(text: string): string
}

/**
 * `env` decides whether this is GitHub Actions; `announce` prints a line that must reach the runner as it is (standard
 * error, which the runner also reads), so it does not pass through `mask`. In GitHub Actions each value is announced once with `::add-mask::`, one
 * line each, because the runner masks line by line. With `strict`, for an app's log, any word after "bearer" is masked.
 */
export function createMasker(
  env: Record<string, string | undefined>,
  announce: (line: string) => void,
  { strict = false }: { strict?: boolean } = {},
): Masker {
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
      return maskBlocks(result)
        .replace(PEM_MARKER, MASK)
        .replace(TORQ_TOKEN, MASK)
        .replace(SIM_TOKEN, MASK)
        .replace(strict ? BEARER : LIKELY_BEARER, `$1${MASK}`)
    },
  }
}

/** The value with secrets masked in every text of it. It is for what an app or a sim printed, so it is strict. */
export function maskAll<T>(value: T, secrets: string[]): T {
  const masker = createMasker({}, () => undefined, { strict: true })
  for (const secret of secrets) masker.add(secret)
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') return masker.mask(item)
    if (Array.isArray(item)) return item.map(walk)
    if (typeof item !== 'object' || item === null) return item
    return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, walk(inner)]))
  }
  return walk(value) as T
}
