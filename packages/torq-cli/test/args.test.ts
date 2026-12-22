import { describe, expect, test } from 'bun:test'
import { commandHelp, intOption, parseCommand, platformOption, topLevelHelp } from '../src/args'
import { publishOptions } from '../src/commands/publish'
import { runRollout } from '../src/commands/rollout'
import { CliError } from '../src/errors'
import { makeContext } from './helpers'

describe('the hidden sim group', () => {
  const unknown = (name: string) => `unknown command "${name}". Run \`torq --help\``

  test.each([
    [['sim']],
    [['sim', 'build']],
    [['sim', '--help']],
    [['help', 'sim']],
    [['sim', 'build', '--key-only']],
    [['sim', 'nonsense']],
  ])('without the switch %p answers as an unknown command does', (argv) => {
    expect(() => parseCommand(argv)).toThrow(unknown('sim'))
    expect(() => parseCommand(argv.map((word) => (word === 'sim' ? 'simx' : word)))).toThrow(unknown('simx'))
  })

  test('it is not in the list of commands', () => {
    expect(topLevelHelp()).not.toMatch(/\bsim\b/)
  })

  test('with the switch it parses', () => {
    const on = { experimental: true }
    expect(parseCommand(['sim', 'build', '--abi', 'arm64-v8a', '--out', 'x', '--key-only'], on)).toMatchObject({
      command: 'sim',
      subcommand: 'build',
      values: { abi: 'arm64-v8a', out: 'x', 'key-only': true },
    })
    expect(parseCommand(['sim', 'check', '--serial', 'emulator-5554', '--json'], on)).toMatchObject({
      subcommand: 'check',
      values: { serial: 'emulator-5554', json: true },
    })
    expect(() => parseCommand(['sim', 'dance'], on)).toThrow(/unknown subcommand "dance"/)
    expect(() => parseCommand(['sim', 'build', '--serial', 'x'], on)).toThrow(/Usage: torq sim build/)
    expect(commandHelp('sim', 'build')).toContain('--key-only')
  })
})

describe('parseCommand', () => {
  test('publish flags', () => {
    const parsed = parseCommand([
      'publish',
      '--platform',
      'ios',
      '--rollout',
      '10',
      '--message',
      'fix',
      '--critical',
      '--force',
      '--dry-run',
    ])
    if (parsed.command === null) throw new Error('unexpected help')
    expect(publishOptions(parsed)).toEqual({
      platform: 'ios',
      channel: undefined,
      rollout: 10,
      message: 'fix',
      critical: true,
      stopped: false,
      ramp: null,
      sourceMap: 'paths',
      requireSourceMap: false,
      noAssets: false,
      force: true,
      dryRun: true,
      check: false,
      json: false,
    })
  })

  test('publish --no-assets', () => {
    const parsed = parseCommand(['publish', '--no-assets'])
    if (parsed.command === null) throw new Error('unexpected help')
    expect(publishOptions(parsed).noAssets).toBe(true)
  })

  test('doctor is a dry run', () => {
    const parsed = parseCommand(['doctor'])
    if (parsed.command === null) throw new Error('unexpected help')
    expect(publishOptions(parsed)).toMatchObject({ dryRun: true, platform: 'all', rollout: 100 })
  })

  test('rollout takes a release id and one action', () => {
    const parsed = parseCommand(['rollout', 'abc', '--percent', '50'])
    expect(parsed).toMatchObject({ command: 'rollout', positionals: ['abc'], values: { percent: '50' } })
    expect(() => parseCommand(['rollout', '--percent', '50'])).toThrow(CliError)
  })

  test('rollout takes a label with --platform and --channel', () => {
    const parsed = parseCommand(['rollout', 'v13', '--platform', 'ios', '--channel', 'beta', '--pause'])
    expect(parsed).toMatchObject({
      command: 'rollout',
      positionals: ['v13'],
      values: { platform: 'ios', channel: 'beta', pause: true },
    })
    expect(commandHelp('rollout')).toContain('vN')
    expect(commandHelp('rollback')).toContain('--to <releaseId|vN>')
    expect(commandHelp('insights')).toContain('--release <id|vN>')
  })

  test('unknown command and unknown option are errors', () => {
    expect(() => parseCommand(['bogus'])).toThrow(/unknown command/)
    expect(() => parseCommand(['publish', '--nope'])).toThrow(CliError)
  })

  test('help', () => {
    expect(parseCommand([])).toMatchObject({ help: true, command: null })
    expect(parseCommand(['rollback', '--help'])).toMatchObject({ command: 'rollback', help: true })
    expect(commandHelp('rollback')).toContain('torq rollback --platform')
  })

  test('move has six subcommands, each with its own flags', () => {
    expect(parseCommand(['move', 'prepare', '--account-id', 'a'.repeat(32), '--new-statement-key'])).toMatchObject({
      command: 'move',
      subcommand: 'prepare',
      values: { 'account-id': 'a'.repeat(32), 'new-statement-key': true },
    })
    expect(parseCommand(['move', 'export'])).toMatchObject({ subcommand: 'export' })
    expect(
      parseCommand([
        'move',
        'cutover',
        '--ip',
        '203.0.113.7',
        '--ipv6',
        '2001:db8::7',
        '--host-checked',
        '--account-id',
        'x',
      ]),
    ).toMatchObject({ subcommand: 'cutover', values: { ip: '203.0.113.7', ipv6: '2001:db8::7', 'host-checked': true } })
    expect(parseCommand(['move', 'abort'])).toMatchObject({ subcommand: 'abort' })
    expect(parseCommand(['move', 'finish', '--now'])).toMatchObject({ subcommand: 'finish', values: { now: true } })
    expect(parseCommand(['move', 'sign', 'input.json', '--out', 'signed.json', '--new-statement-key'])).toMatchObject({
      subcommand: 'sign',
      positionals: ['input.json'],
      values: { out: 'signed.json', 'new-statement-key': true },
    })
  })

  test('move refuses a sign with no input file, a flag of another subcommand and an unknown subcommand', () => {
    expect(() => parseCommand(['move', 'sign'])).toThrow(CliError)
    expect(() => parseCommand(['move', 'finish', '--ip', '1.2.3.4'])).toThrow(/Unknown option/)
    expect(() => parseCommand(['move', 'prepare', '--bogus'])).toThrow(/Unknown option/)
    expect(() => parseCommand(['move', 'start'])).toThrow(/unknown subcommand "start"/)
    expect(commandHelp('move', 'cutover')).toContain('--host-checked')
    expect(commandHelp('move')).toContain('Move a live Cloudflare server to Docker')
  })

  test('binaries has register and unregister, and the help names their options', () => {
    expect(parseCommand(['binaries', 'unregister', '--platform', 'ios', '--version', '2.4.0/45'])).toMatchObject({
      subcommand: 'unregister',
      values: { platform: 'ios', version: '2.4.0/45' },
    })
    expect(() => parseCommand(['binaries', 'list'])).toThrow(/unknown subcommand "list"/)
    expect(commandHelp('binaries')).toContain('register')
    expect(commandHelp('binaries', 'register')).toContain('--dry-run')
    expect(commandHelp('binaries', 'unregister')).toContain('--framework-id')
  })

  test('option validation', () => {
    expect(intOption('10', 'rollout', 1, 100)).toBe(10)
    expect(() => intOption('0', 'rollout', 1, 100)).toThrow(/--rollout/)
    expect(() => intOption('abc', 'rollout', 1, 100)).toThrow(CliError)
    expect(() => platformOption('windows', 'all')).toThrow(CliError)
    expect(() => publishOptions(parseCommand(['publish', '--message', 'x'.repeat(201)]) as never)).toThrow(/200/)
    expect(() => publishOptions(parseCommand(['publish', '--channel', 'Beta']) as never)).toThrow(
      /--channel must match/,
    )
    expect(publishOptions(parseCommand(['publish', '--channel', 'beta-2']) as never).channel).toBe('beta-2')
  })
})

describe('ramp flags', () => {
  const options = (argv: string[]) => publishOptions(parseCommand(argv) as never)
  const rollout = async (argv: string[]) => {
    const { ctx } = makeContext('/nonexistent')
    return runRollout(ctx, parseCommand(argv) as never)
  }

  test('publish --ramp sets the first step as the rollout, and sends only what was typed', () => {
    expect(options(['publish', '--ramp', '1,5,25,100'])).toMatchObject({
      rollout: 1,
      ramp: { steps: [1, 5, 25, 100], replace: false },
    })
    const full = options(['publish', '--ramp', '5%,100%', '--dwell', '2d', '--min-launches', '30', '--replace-ramp'])
    expect(full.ramp).toEqual({ steps: [5, 100], dwellMinutes: 2880, minSample: 30, replace: true })
    expect(options(['publish']).ramp).toBeNull()
  })

  test('publish: --ramp cannot go with --rollout or --stopped', () => {
    expect(() => options(['publish', '--ramp', '1,100', '--rollout', '10'])).toThrow(
      '--ramp cannot be used with --rollout',
    )
    expect(() => options(['publish', '--ramp', '1,100', '--stopped'])).toThrow('--ramp cannot be used with --stopped')
  })

  test('publish: --dwell, --min-launches and --replace-ramp need --ramp', () => {
    expect(() => options(['publish', '--dwell', '2h'])).toThrow('--dwell needs --ramp')
    expect(() => options(['publish', '--min-launches', '30'])).toThrow('--min-launches needs --ramp')
    expect(() => options(['publish', '--replace-ramp'])).toThrow('--replace-ramp needs --ramp')
  })

  test('--dwell takes whole hours or days and refuses 90m and 1h30m', () => {
    for (const bad of ['90m', '1h30m', '2', '1.5h', 'h']) {
      expect(() => options(['publish', '--ramp', '1,100', '--dwell', bad])).toThrow(/Use whole hours, such as 2h/)
    }
    expect(() => options(['publish', '--ramp', '1,100', '--dwell', '0h'])).toThrow(/from 1h to 7d/)
    expect(() => options(['publish', '--ramp', '1,100', '--dwell', '8d'])).toThrow(/from 1h to 7d/)
    expect(options(['publish', '--ramp', '1,100', '--dwell', '168h']).ramp?.dwellMinutes).toBe(10080)
  })

  test("steps and --min-launches are checked with the server's words", () => {
    expect(() => options(['publish', '--ramp', '5'])).toThrow('A ramp needs 2 to 10 steps, not 1.')
    expect(() => options(['publish', '--ramp', '5,5'])).toThrow('Steps must rise')
    expect(() => options(['publish', '--ramp', '1,101'])).toThrow('Each step must be a whole percent from 1 to 100.')
    expect(() => options(['publish', '--ramp', 'a,b'])).toThrow('Steps must be whole percents')
    expect(() => options(['publish', '--ramp', '1,100', '--min-launches', '19'])).toThrow(/--min-launches/)
  })

  test('rollout: the ramp flags are actions, and exactly one action is allowed', async () => {
    const one = /give exactly one of/
    await expect(rollout(['rollout', 'v1', '--ramp', '1,100', '--percent', '50'])).rejects.toThrow(one)
    await expect(rollout(['rollout', 'v1', '--cancel-ramp', '--resume-ramp'])).rejects.toThrow(one)
    await expect(rollout(['rollout', 'v1', '--status', '--pause'])).rejects.toThrow(one)
    await expect(rollout(['rollout', 'v1'])).rejects.toThrow(one)
  })

  test('rollout: --dwell, --min-launches and --replace-ramp need --ramp; --json needs --status', async () => {
    await expect(rollout(['rollout', 'v1', '--pause', '--dwell', '2h'])).rejects.toThrow('--dwell needs --ramp')
    await expect(rollout(['rollout', 'v1', '--status', '--min-launches', '30'])).rejects.toThrow(
      '--min-launches needs --ramp',
    )
    await expect(rollout(['rollout', 'v1', '--cancel-ramp', '--replace-ramp'])).rejects.toThrow(
      '--replace-ramp needs --ramp',
    )
    await expect(rollout(['rollout', 'v1', '--pause', '--json'])).rejects.toThrow('--json needs --status')
    await expect(rollout(['rollout', 'v1', '--ramp', '1,100', '--dwell', '90m'])).rejects.toThrow(
      /Use whole hours, such as 2h/,
    )
  })

  test('the help lists every ramp flag', () => {
    const publish = commandHelp('publish')
    for (const flag of ['--ramp <p1,p2,…>', '--dwell', '--min-launches', '--replace-ramp']) {
      expect(publish).toContain(flag)
    }
    const help = commandHelp('rollout')
    for (const flag of [
      '--ramp',
      '--dwell',
      '--min-launches',
      '--replace-ramp',
      '--cancel-ramp',
      '--resume-ramp',
      '--status',
    ]) {
      expect(help).toContain(flag)
    }
  })
})

describe('symbolicate and source-map', () => {
  test('symbolicate takes a release or a map, and up to 100 offsets', () => {
    expect(
      parseCommand(['symbolicate', '--release', 'v13', '--platform', 'ios', '--channel', 'beta', '1', '2']),
    ).toMatchObject({
      command: 'symbolicate',
      positionals: ['1', '2'],
      values: { release: 'v13', platform: 'ios', channel: 'beta' },
    })
    expect(parseCommand(['symbolicate', '--map', 'a.map', '--json'])).toMatchObject({
      values: { map: 'a.map', json: true },
      positionals: [],
    })
    const offsets = Array.from({ length: 100 }, (_, i) => String(i))
    expect(parseCommand(['symbolicate', '--map', 'a.map', ...offsets])).toMatchObject({ positionals: offsets })
    expect(() => parseCommand(['symbolicate', '--map', 'a.map', ...offsets, '100'])).toThrow(
      /expected 0 to 100 argument/,
    )
    expect(() => parseCommand(['symbolicate', '--nope'])).toThrow(CliError)
    expect(commandHelp('symbolicate')).toContain('--map <file>')
  })

  test('source-map upload takes one file and its options, strictly', () => {
    expect(
      parseCommand(['source-map', 'upload', '--release', 'v13', '--platform', 'ios', '--replace', 'a.map.gz']),
    ).toMatchObject({
      command: 'source-map',
      subcommand: 'upload',
      positionals: ['a.map.gz'],
      values: { release: 'v13', platform: 'ios', replace: true },
    })
    expect(() => parseCommand(['source-map', 'upload', '--release', 'v13'])).toThrow(/Usage: torq source-map upload/)
    expect(() => parseCommand(['source-map', 'upload', 'a', 'b'])).toThrow(CliError)
    expect(() => parseCommand(['source-map', 'upload', '--force', 'a'])).toThrow(CliError)
    expect(() => parseCommand(['source-map', 'nope'])).toThrow(/unknown subcommand "nope"/)
    expect(parseCommand(['source-map', '--help'])).toMatchObject({ subcommand: null, help: true })
    expect(commandHelp('source-map', 'upload')).toContain('--replace')
  })
})

describe('Ship commands', () => {
  const next = ['binaries', 'next-number', '-p', 'ios', '--floor', '7', '--json']

  test('show in help', () => {
    expect(commandHelp('binaries')).toContain('next-number')
    expect(commandHelp('binaries')).toContain('unregister')
    for (const name of ['build', 'submit', 'credentials'])
      expect(topLevelHelp()).toMatch(new RegExp(`^ {2}${name} `, 'm'))
  })

  test('parse without any environment variable, and -p is --platform', () => {
    const parsed = parseCommand(next)
    if (parsed.command === null) throw new Error('unexpected help')
    expect(parsed.subcommand).toBe('next-number')
    expect(parsed.values).toEqual({ platform: 'ios', floor: '7', json: true })
    expect(parseCommand(['binaries', 'next-number', '--platform', 'android'])).toMatchObject({
      values: { platform: 'android' },
    })
  })

  test('submit subcommands parse', () => {
    expect(parseCommand(['submit', 'upload', 'a.aab', '--track', 'internal', '--force', '--json'])).toMatchObject({
      subcommand: 'upload',
      positionals: ['a.aab'],
      values: { track: 'internal', force: true, json: true },
    })
    expect(parseCommand(['submit', 'status', '-p', 'android', '--build', '45'])).toMatchObject({
      values: { platform: 'android', build: '45' },
    })
    expect(parseCommand(['submit', 'list', '--platform', 'android', '--json'])).toMatchObject({
      values: { platform: 'android', json: true },
    })
  })

  test('credentials subcommands parse', () => {
    const credentials = ['credentials', 'import-asc-key', '--key-id', 'ABCDE12345', '--issuer-id', 'i', '--p8', 'k.p8']
    expect(parseCommand(credentials)).toMatchObject({
      subcommand: 'import-asc-key',
      values: { 'key-id': 'ABCDE12345', 'issuer-id': 'i', p8: 'k.p8' },
    })
    expect(parseCommand(['credentials', 'export', '--ci', 'ios'])).toMatchObject({ values: { ci: 'ios' } })
    expect(parseCommand(['credentials', 'remove', 'asc-key'])).toMatchObject({ positionals: ['asc-key'] })
    expect(parseCommand(['credentials', 'list', '--json'])).toMatchObject({ values: { json: true } })
    expect(parseCommand(['credentials', 'import-play-key', '--json-key', 'a.json'])).toMatchObject({
      values: { 'json-key': 'a.json' },
    })
  })
})

describe('the sim host commands', () => {
  const on = { experimental: true }

  test('sim-host is hidden like sim', () => {
    expect(() => parseCommand(['sim-host', 'list'])).toThrow(/unknown command "sim-host"/)
    expect(topLevelHelp()).not.toContain('sim-host')
  })

  test('parse with the switch', () => {
    const cases: [string[], object][] = [
      [['sim-host', 'init', '--domain', 'sims.example.com', '--out', 'x'], { subcommand: 'init' }],
      [['sim-host', 'add', 'vps', 'me@server', '--dir', 'sims'], { positionals: ['vps', 'me@server'] }],
      [['sim-host', 'token', 'vps', '--agent', '--expires', '7'], { values: { agent: true, expires: '7' } }],
      [['sim', 'check', '--host', 'vps', '--wait', '5', '--keep'], { values: { host: 'vps', wait: '5' } }],
      [['sim', 'stop', 'vps/7f3k', '--delete'], { values: { delete: true } }],
      [['sim', 'files', '7f3k', '--out', 'x'], { positionals: ['7f3k'] }],
      [['sim', 'doctor', '--host', 'vps'], { values: { host: 'vps' } }],
    ]
    for (const [argv, expected] of cases) expect(parseCommand(argv, on)).toMatchObject(expected)
    // Not in this release.
    expect(() => parseCommand(['sim', 'stop', 'vps/7f3k', '--force'], on)).toThrow(/Usage/)
  })

  test('every command and option has help', () => {
    for (const sub of ['init', 'add', 'remove', 'list', 'token']) {
      const help = commandHelp('sim-host', sub, on)
      expect(help).toContain(`torq sim-host ${sub}`)
      for (const flag of help.match(/--[a-z-]+/g) ?? []) expect(help).toContain(flag)
    }
    expect(commandHelp('sim', 'check')).toContain('--wait <minutes>')
    expect(commandHelp('sim', 'files')).toContain('--out <dir>')
  })
})
