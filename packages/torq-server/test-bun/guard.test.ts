import { describe, expect, test } from 'bun:test'
import { BlockedAddressError, createGuardedFetch, isPublicAddress } from '../src/adapters/guard'

describe('isPublicAddress', () => {
  test('lets public IPv4 and IPv6 addresses through', () => {
    for (const address of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860::8888']) {
      expect(isPublicAddress(address)).toBe(true)
    }
  })

  test('refuses private, loopback, link-local, shared and reserved IPv4', () => {
    for (const address of [
      '0.0.0.0',
      '10.1.2.3',
      '100.100.100.100',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '198.18.0.1',
      '203.0.113.5',
      '224.0.0.1',
      '255.255.255.255',
    ]) {
      expect(isPublicAddress(address)).toBe(false)
    }
  })

  test('refuses private IPv6, including an IPv4 address written inside one', () => {
    for (const address of [
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '::ffff:a9fe:a9fe',
    ]) {
      expect(isPublicAddress(address)).toBe(false)
    }
  })

  test('refuses what is not an address', () => {
    for (const address of ['', 'example.com', '1.2.3', '256.1.1.1', 'fe80::1%eth0', '8.8.8.8 ']) {
      expect(isPublicAddress(address)).toBe(false)
    }
  })
})

/** A guard over a fake `fetch` that records what it was asked to connect to. */
function guard(addresses: Record<string, string[]>, options: { failFirst?: boolean } = {}) {
  const calls: { url: string; init: RequestInit & { tls?: { serverName?: string } } }[] = []
  const logs: string[] = []
  let failed = false
  const fetcher = createGuardedFetch({
    lookup: async (host) =>
      (addresses[host] ?? []).map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
    fetch: (async (url: URL, init: RequestInit) => {
      calls.push({ url: String(url), init })
      if (options.failFirst && !failed) {
        failed = true
        throw new Error('connection refused')
      }
      return new Response('ok')
    }) as unknown as typeof fetch,
    log: (line) => logs.push(line),
  })
  return { fetcher, calls, logs }
}

describe('createGuardedFetch', () => {
  test('connects to the address it checked, with the original Host and TLS name', async () => {
    const { fetcher, calls } = guard({ 'hooks.example.com': ['93.184.216.34'] })
    const response = await fetcher('https://hooks.example.com/path?token=secret', { method: 'POST', body: '{}' })
    expect(await response.text()).toBe('ok')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('https://93.184.216.34/path?token=secret')
    expect(new Headers(calls[0]?.init.headers as Headers).get('host')).toBe('hooks.example.com')
    expect(calls[0]?.init.tls?.serverName).toBe('hooks.example.com')
    expect(calls[0]?.init.redirect).toBe('manual')
  })

  test('refuses http:, and says only the host in the log', async () => {
    const { fetcher, calls, logs } = guard({})
    await expect(fetcher('http://hooks.example.com/secret-path')).rejects.toThrow(BlockedAddressError)
    expect(calls).toHaveLength(0)
    expect(logs).toEqual(['notification not sent to hooks.example.com: only https: links are allowed'])
  })

  test('refuses a name that resolves to a private address, even when another address is public', async () => {
    const { fetcher, calls } = guard({
      'mixed.example.com': ['93.184.216.34', '10.0.0.5'],
      'meta.example.com': ['169.254.169.254'],
    })
    await expect(fetcher('https://mixed.example.com/')).rejects.toThrow(BlockedAddressError)
    await expect(fetcher('https://meta.example.com/')).rejects.toThrow(BlockedAddressError)
    expect(calls).toHaveLength(0)
  })

  test('refuses private address literals and a name with no address', async () => {
    const { fetcher, calls } = guard({})
    for (const url of [
      'https://127.0.0.1/',
      'https://[::1]/',
      'https://[::ffff:10.0.0.1]/',
      'https://nowhere.example.com/',
    ]) {
      await expect(fetcher(url)).rejects.toThrow(BlockedAddressError)
    }
    expect(calls).toHaveLength(0)
  })

  test('tries the next address when a connection fails, IPv4 first', async () => {
    const { fetcher, calls } = guard(
      { 'dual.example.com': ['2606:4700:4700::1111', '93.184.216.34'] },
      { failFirst: true },
    )
    expect(await (await fetcher('https://dual.example.com/')).text()).toBe('ok')
    expect(calls.map((call) => call.url)).toEqual(['https://93.184.216.34/', 'https://[2606:4700:4700::1111]/'])
  })
})
