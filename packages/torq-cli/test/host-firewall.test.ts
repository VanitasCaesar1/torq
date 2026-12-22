import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { V4_REFUSED } from '../../torq-server/src/adapters/guard'

const folder = join(import.meta.dir, '../docker/sim')
const rules = readFileSync(join(folder, 'firewall.nft'), 'utf8')
const startScript = join(folder, 'start.sh')

/** The rules of one chain, one a line. */
const chain = (name: string): string[] =>
  (new RegExp(`chain ${name} \\{\\n([\\s\\S]*?)\\n  \\}`).exec(rules)?.[1] ?? '').split('\n').map((line) => line.trim())

describe('firewall.nft', () => {
  test("refuses the IPv4 ranges of the server's webhook guard, and no others", () => {
    const set = /set private4 \{[\s\S]*?elements = \{([\s\S]*?)\}/.exec(rules)?.[1] ?? ''
    const ranges = set.split(',').map((range) => range.trim())
    expect(ranges.sort()).toEqual(V4_REFUSED.map(([base, bits]) => `${base}/${bits}`).sort())
  })

  test("refuses them, SIM_BLOCK's and all of IPv6 to the emulator's user before it accepts anything new", () => {
    expect(chain('emulator')).toEqual([
      'ct state established,related accept',
      'ip daddr @private4 counter reject',
      'ip daddr @blocked4 counter reject',
      'meta nfproto ipv6 counter reject',
      'accept',
    ])
  })

  test('drops by default: the slot reaches loopback only, and nobody else opens anything', () => {
    expect(chain('output')).toEqual([
      'type filter hook output priority filter; policy drop;',
      'ct state established,related accept',
      'meta skuid 2001 jump emulator',
      'meta skuid 2002 ip daddr 127.0.0.1 accept',
      'meta skuid 2002 ip6 daddr ::1 accept',
      'counter reject',
    ])
  })
})

describe('start.sh', () => {
  test('is a script bash reads', () => {
    expect(Bun.spawnSync(['bash', '-n', startScript]).exitCode).toBe(0)
  })

  /** The script up to the first thing it does to the machine, and what it would hand to nft. */
  const checked = (env: Record<string, string>): { code: number; out: string; err: string } => {
    const script = readFileSync(startScript, 'utf8')
    const checks = script.slice(0, script.indexOf('kvm=$(stat'))
    const run = Bun.spawnSync(['bash', '-c', `${checks}\necho "$blocked|$dns"`, 'start.sh', 'slot'], {
      env: { PATH: process.env.PATH ?? '', ...env },
      cwd: folder,
    })
    return { code: run.exitCode, out: run.stdout.toString().trim(), err: run.stderr.toString().trim() }
  }

  test('takes addresses and ranges of SIM_BLOCK, and leaves IPv6 to the rule that refuses all of it', () => {
    const SIM_BLOCK = '203.0.113.7, 168.63.129.16/32\n2001:db8::1 10.0.0.0/8'
    expect(checked({ SIM_BLOCK })).toMatchObject({
      code: 0,
      out: '203.0.113.7, 168.63.129.16/32, 10.0.0.0/8|1.1.1.1',
    })
    expect(checked({})).toMatchObject({ code: 0, out: '|1.1.1.1' })
    expect(checked({ SIM_DNS: '9.9.9.9,8.8.8.8' }).out).toBe('|9.9.9.9,8.8.8.8')
  })

  const bad = [
    'example.com',
    '1.2.3.4}; flush ruleset',
    '1.2.3.4;id',
    '256.1.1.1',
    '1.2.3.4/33',
    '1.2.3',
    '010.0.0.1',
    '*',
    '$(id)',
    '1.2.3.4 -a',
  ]
  for (const value of bad)
    test(`stops the slot on SIM_BLOCK="${value}", and says why`, () => {
      const run = checked({ SIM_BLOCK: value })
      expect(run.code).toBe(1)
      expect(run.out).toBe('')
      expect(run.err).toMatch(/^slot: SIM_BLOCK holds ".*", which is no IP address or range$/)
    })

  for (const value of ['dns.example.com', '1.1.1.1 -qemu', '::1', '1.1.1.1,', '1.1.1.1\n-qemu'])
    test(`stops the slot on SIM_DNS=${JSON.stringify(value)}`, () => {
      const run = checked({ SIM_DNS: value })
      expect(run.code).toBe(1)
      expect(run.err).toStartWith('slot: SIM_DNS is')
    })

  test('keeps the secret off every command line and out of what else it starts', () => {
    const lines = readFileSync(startScript, 'utf8').split('\n')
    const uses = lines.filter((line) => /SIM_SECRET|\$secret/.test(line) && !line.startsWith('#'))
    expect(uses).toEqual([
      'secret=${SIM_SECRET:-}',
      'unset SIM_SECRET',
      'SIM_SECRET=$secret exec "${box[@]}" torq-sim slot',
    ])
  })
})
