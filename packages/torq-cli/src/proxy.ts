/**
 * Has every request to 127.0.0.1 go there itself, also with `http_proxy` set. A proxy would read the token of a sim
 * host that the tunnel's request carries, and one on another machine can not reach this one. Bun looks at the
 * variables at each request and takes `no_proxy` over `NO_PROXY`, so both get what the other holds. Processes that Torq
 * starts inherit them, the one that keeps a tunnel too.
 */
export function loopbackPastProxy(env: Record<string, string | undefined>): void {
  const { no_proxy: lower, NO_PROXY: upper } = env
  const add = (list = ''): string =>
    list.split(',').some((entry) => ['*', '127.0.0.1'].includes(entry.trim()))
      ? list
      : [list, '127.0.0.1'].filter(Boolean).join(',')
  env.no_proxy = add(lower || upper)
  env.NO_PROXY = add(upper || lower)
}
