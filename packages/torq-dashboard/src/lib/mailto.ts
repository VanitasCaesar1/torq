const MAIL_PART = /^[A-Za-z0-9.!#$%'*+/=^_`{|}~-]+$/
const MAIL_DOMAIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/

/**
 * A `mailto:` link for an address a device sent, or null when it isn't a plain address. The address is unchecked
 * input, so a `?` or `&` in it must not add header fields (`bcc`, `body`) to a member's reply: anything but one `@`
 * with plain characters either side gets no link, and the local part is encoded.
 */
export function mailtoHref(email: string): string | null {
  const at = email.indexOf('@')
  if (at < 1 || email.indexOf('@', at + 1) !== -1) return null
  const local = email.slice(0, at)
  const domain = email.slice(at + 1)
  if (!MAIL_PART.test(local) || !MAIL_DOMAIN.test(domain)) return null
  return `mailto:${encodeURIComponent(local)}@${domain}`
}
