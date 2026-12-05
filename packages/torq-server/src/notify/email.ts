// The email target's checks (dashboard.md, "Notifications"): the addresses on a target, and the sender address in the
// settings. Both go into a request to Resend as they are, so each is checked for the one shape it may have.

/** How many addresses a target may have. */
export const MAX_ADDRESSES = 5

const MAX_ADDRESS_LENGTH = 254
const MAX_LOCAL_LENGTH = 64
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?'
/** `local@host.tld`, in plain ASCII: no quotes, comments, spaces, commas or angle brackets. */
const ADDRESS = new RegExp(`^([A-Za-z0-9.!#$%&'*+/=?^_\`{|}~-]+)@(${LABEL}(?:\\.${LABEL})+)$`)
/** `Name <address>`; the name is one line without angle brackets. */
const SENDER = /^([^<>\r\n\x00-\x1f\x7f]+?) *<([^<>\s]+)>$/

export function isAddress(text: string): boolean {
  const match = ADDRESS.exec(text)
  return match !== null && text.length <= MAX_ADDRESS_LENGTH && (match[1] as string).length <= MAX_LOCAL_LENGTH
}

/** An address, or `Name <address>`. */
export function isSender(text: string): boolean {
  if (isAddress(text)) return true
  const match = SENDER.exec(text)
  return match !== null && isAddress(match[2] as string) && (match[1] as string).trim() !== ''
}

/**
 * The addresses of a new email target: a list of 1 to 5 addresses, each trimmed and checked. The same address twice
 * (in any letter case) counts once. Returns null for anything else, so the caller says one thing for every mistake.
 */
export function parseAddresses(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const seen = new Set<string>()
  const addresses: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') return null
    const address = entry.trim()
    if (!isAddress(address)) return null
    if (seen.has(address.toLowerCase())) continue
    seen.add(address.toLowerCase())
    addresses.push(address)
  }
  return addresses.length >= 1 && addresses.length <= MAX_ADDRESSES ? addresses : null
}
