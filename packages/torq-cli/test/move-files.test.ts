import { expect, test } from 'bun:test'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import {
  movePaths,
  parseSignInput,
  parseState,
  parseStatementsFile,
  readState,
  writeState,
  type MoveState,
} from '../src/commands/move-files'
import { makeApp } from './helpers'

const key = { keyId: 'aaaaaaaa', publicKey: 'QUJD' }
const input = {
  version: 1,
  server: 'https://torq.example.com',
  k1: key,
  k2: { keyId: 'bbbbbbbb', publicKey: 'REVG' },
  apps: [],
}
const pair = (seq: number) => ({ seq, statement: { statement: '{}', signature: 'aaaaaaaa.x' } })
const statements = {
  version: 1,
  appId: 'myapp',
  signerKeyId: 'aaaaaaaa',
  releasePublicKeys: ['aaaaaaaa:QUJD'],
  k2: pair(10),
  abort: pair(11),
}
const state: MoveState = {
  version: 1,
  server: 'https://torq.example.com',
  console: 'https://console.torq.example.com',
  accountId: null,
  zoneId: null,
  preparedAt: '2026-12-19T00:00:00.000Z',
  movingSince: null,
  exportedAt: null,
  detachedAt: null,
  cutoverAt: null,
  dns: { server: { a: null, aaaa: null }, console: { a: null, aaaa: null } },
  skippedApps: [],
}

test('every reader refuses an unknown version and names the file', () => {
  expect(() => parseSignInput(JSON.stringify({ ...input, version: 2 }))).toThrow(/sign-input\.json has version 2/)
  expect(() => parseStatementsFile(JSON.stringify({ ...statements, version: 2 }), 'statements/myapp.json')).toThrow(
    /statements\/myapp\.json has version 2/,
  )
  expect(() => parseState(JSON.stringify({ ...state, version: 0 }))).toThrow(/state\.json has version 0/)
  expect(() => parseState('nope')).toThrow(/state\.json is not valid JSON/)
})

test('a missing field or a wrong type is refused with the field name', () => {
  expect(() => parseSignInput(JSON.stringify({ ...input, server: undefined }))).toThrow(/"server" is missing/)
  expect(() => parseSignInput(JSON.stringify({ ...input, apps: [{ appId: 'a' }] }))).toThrow(/apps\[0\]/)
  expect(() => parseState(JSON.stringify({ ...state, movingSince: 5 }))).toThrow(/"movingSince"/)
  expect(() =>
    parseState(JSON.stringify({ ...state, dns: { server: { a: 'x' }, console: state.dns.console } })),
  ).toThrow(/"server"/)
})

test('the statements reader checks that the abort seq is the K2 seq plus one', () => {
  expect(parseStatementsFile(JSON.stringify(statements), 'x.json').abort.seq).toBe(11)
  expect(() => parseStatementsFile(JSON.stringify({ ...statements, abort: pair(12) }), 'x.json')).toThrow(/plus 1/)
})

test('state is written owner-only and read back', async () => {
  const root = await makeApp()
  expect(await readState(root)).toBeNull()
  await writeState(root, state)
  expect(await readState(root)).toEqual(state)
  expect(statSync(movePaths(root).state).mode & 0o777).toBe(0o600)
  expect(statSync(join(root, '.torq/move')).mode & 0o777).toBe(0o700)
})
