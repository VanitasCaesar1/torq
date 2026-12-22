import { describe, expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { createMasker, maskAll } from '../src/ship/redact'

const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
}) as string

function masker(env: Record<string, string | undefined> = {}) {
  const announced: string[] = []
  return { announced, ...createMasker(env, (line) => announced.push(line)) }
}

describe('createMasker', () => {
  test('leaves ordinary output alone when no secret was read', () => {
    const { mask, announced } = masker()
    for (const text of [
      'Stored the App Store Connect key ABCDEFGHIJ',
      'a -- b --- c ----- d',
      'https://example.com/path?x=1&y=2',
      '',
      '*** already starred ***',
    ])
      expect(mask(text)).toBe(text)
    expect(announced).toEqual([])
  })

  test('masks every value of 6 or more characters, and nothing shorter', () => {
    const { add, mask } = masker()
    add('hunter2')
    add('abc12')
    expect(mask('password hunter2 and abc12, again hunter2')).toBe('password *** and abc12, again ***')
  })

  test('masks the longer value first when one holds another', () => {
    const { add, mask } = masker()
    add('secret1')
    add('secret1-and-more')
    expect(mask('x secret1-and-more y')).toBe('x *** y')
  })

  test('masks a PEM block even when it was never added', () => {
    const { mask } = masker()
    expect(mask(`before\n${pem}after`)).toBe('before\n***\nafter')
    expect(mask('the -----BEGIN PRIVATE KEY----- line')).toBe('the *** line')
  })

  test('masks a multi-line value as a whole, line by line, and in its JSON form', () => {
    const { add, mask } = masker()
    add(pem)
    const lines = pem.trim().split('\n')
    expect(mask(lines[1] as string)).toBe('***')
    expect(mask(JSON.stringify({ key: pem }))).not.toContain(lines[1] as string)
    expect(mask(JSON.stringify({ key: pem }))).toBe('{"key":"***"}')
  })

  test('announces each value once in GitHub Actions, one line per command', () => {
    const { add, announced } = masker({ GITHUB_ACTIONS: 'true' })
    add('hunter2')
    add('hunter2')
    add(pem)
    expect(announced[0]).toBe('::add-mask::hunter2')
    expect(announced.filter((line) => line === '::add-mask::hunter2')).toHaveLength(1)
    expect(announced.every((line) => !line.includes('\n') && line.startsWith('::add-mask::'))).toBe(true)
    for (const line of pem.trim().split('\n').slice(1, -1)) expect(announced).toContain(`::add-mask::${line}`)
  })

  test('announces nothing outside GitHub Actions', () => {
    for (const env of [{}, { GITHUB_ACTIONS: 'false' }]) {
      const { add, announced } = masker(env)
      add('hunter2')
      expect(announced).toEqual([])
    }
  })
})

test('masks a megabyte of BEGIN lines with no END at once', () => {
  const { mask } = masker()
  const begins = '-----BEGIN A-----'.repeat(65_536)
  const started = performance.now()
  expect(mask(begins)).toBe(begins)
  expect(performance.now() - started).toBeLessThan(1000)
  expect(mask(`a ${pem} b ${pem} -----BEGIN A-----`)).toBe('a ***\n b ***\n -----BEGIN A-----')
})

test("masks bearer tokens and Torq's own tokens that nobody added", () => {
  const { mask } = createMasker({}, () => undefined)
  expect(mask('Authorization: Bearer eyJhbGciOi.J9_x-1==, next')).toBe('Authorization: Bearer ***, next')
  expect(mask('use torq_pat_abc123DEF and torq_svc_zz-99_aa.')).toBe('use *** and ***.')
  expect(mask('the bearer of news, torq_pat_ and torq publish')).toBe('the bearer of news, torq_pat_ and torq publish')
})

test('leaves the word after "bearer" alone in what Torq prints, and masks it in what an app prints', () => {
  const text = 'The standard bearer illustration is cut off'
  expect(createMasker({}, () => undefined).mask(text)).toBe(text)
  expect(createMasker({}, () => undefined).mask(`bearer ${'abcdefghij'.repeat(2)} x`)).toBe('bearer *** x')
  expect(maskAll('Bearer hunterhunter', [])).toBe('Bearer ***')
})

test("masks a sim host's token, and leaves a file of the sim build readable", () => {
  const { mask } = masker()
  const token = `torq_sim_${'a-_9'.repeat(11).slice(0, 43)}`
  expect(mask(`token ${token}.`)).toBe('token ***.')
  expect(mask('res/xml/torq_sim_network.xml')).toBe('res/xml/torq_sim_network.xml')
})
