// How a link that holds a secret gets to the browser (src/commands/open-link.ts).
import { beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { openLink, type OpenLinkDeps } from '../src/commands/open-link'
import { realHostDeps } from '../src/commands/sim-host'
import { makeApp } from './helpers'

const LINK = `http://127.0.0.1:50000/s/7f3k#p.${'S'.repeat(43)}`
let root: string
let folder: string
let ran: string[][]
let direct: string[]
let later: string[]
let code: number
/** What the last program got on its standard input. */
let given: string
beforeEach(async () => {
  root = await makeApp()
  folder = join(root, '.torq', 'sim')
  ;[ran, direct, later, code, given] = [[], [], [], 0, '']
})

const on = (platform: NodeJS.Platform, changes: Partial<OpenLinkDeps> = {}): OpenLinkDeps => ({
  platform,
  release: '6.8.0-generic',
  env: {},
  chromebook: () => false,
  run: async (argv, stdin = '') => {
    ran.push(argv)
    given = stdin
    return { code, stdout: 'true\n' }
  },
  removeLater: (file) => void later.push(file),
  direct: async (link) => void direct.push(link),
  ...changes,
})

test('`torq sim open` opens its link this way', () => {
  expect(realHostDeps.open).toBe(openLink)
})

describe('a link is no argument of any process', () => {
  test('on Linux, where a file leads to it', async () => {
    await openLink(LINK, root, on('linux'))
    const [name] = readdirSync(folder)
    const file = join(folder, name as string)
    expect(ran).toEqual([['xdg-open', file]])
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const page = readFileSync(file, 'utf8')
    expect(page).toContain(`content="0;url=${LINK}"`)
    expect(page).toContain('<meta name="referrer" content="no-referrer">')
    expect(later).toEqual([file])
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toContain('.torq/')
  })

  test('on macOS, which reads it from standard input', async () => {
    await openLink(LINK, root, on('darwin'))
    expect(ran).toEqual([['osascript', '-l', 'JavaScript', '-']])
    expect(given).toContain(JSON.stringify(LINK))
    expect([existsSync(folder), direct]).toEqual([false, []])
  })

  test('and is text in the page, whatever it holds', async () => {
    await openLink('http://x/"><script>&', root, on('linux'))
    const page = readFileSync(join(folder, readdirSync(folder)[0] as string), 'utf8')
    expect(page).not.toContain('<script>')
    expect(page).toContain('url=http://x/&#34;&#62;&#60;script&#62;&#38;"')
  })
})

test.each([
  ['WSL', on('linux', { release: '5.15.167.4-microsoft-standard-WSL2' })],
  ['a Chromebook', on('linux', { chromebook: () => true })],
  [
    'VS Code on another machine',
    on('linux', { env: { BROWSER: '/home/me/.vscode-server/bin/a/bin/helpers/browser.sh' } }),
  ],
  ['Windows', on('win32')],
  ['macOS that does not open it', on('darwin', { run: async () => ({ code: 0, stdout: 'false' }) })],
])('%s gets the link itself, and no file is left', async (_, deps) => {
  await openLink(LINK, root, deps)
  expect(direct).toEqual([LINK])
  expect(existsSync(folder)).toBe(false)
})

test('the file goes at once when no browser opens, and an old one at the next run', async () => {
  await mkdir(folder, { recursive: true })
  const names = ['open-0123456789abcdef.html', 'open-fedcba9876543210.html', 'open-me.html']
  for (const name of names) writeFileSync(join(folder, name), LINK)
  const past = new Date(Date.now() - 10 * 60_000)
  for (const name of [names[0], names[2]]) utimesSync(join(folder, name as string), past, past)
  code = 3
  const failed = await openLink(LINK, root, on('linux')).catch(String)
  expect(failed).toContain('xdg-open exited with 3')
  expect(failed).not.toContain('SSS')
  // The browser of another command may still have to read the second, and the third is not Torq's.
  expect(readdirSync(folder).sort()).toEqual(names.slice(1))
})
