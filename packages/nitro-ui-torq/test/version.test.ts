import { expect, test } from 'bun:test'
import pkg from '../package.json'
import { SDK_VERSION } from '../src/version'

test('the version the SDK reports is the package version', () => {
  expect(SDK_VERSION).toBe(pkg.version)
})
