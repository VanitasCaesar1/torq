import { expect, test } from 'bun:test'
import { verifyLaunchEnvelope } from '../src'
import file from './vectors/launch.json'

const encoder = new TextEncoder()

test('the launch vectors cover valid answers and every tampered variant', () => {
  expect(file.vectors.filter((v) => v.expected.ok).length).toBeGreaterThanOrEqual(5)
  const reasons = new Set(file.vectors.map((v) => ('reason' in v.expected ? v.expected.reason : null)))
  for (const reason of ['unsigned', 'bad_statement', 'old_statement', 'bad_signature']) {
    expect(reasons.has(reason)).toBe(true)
  }
})

test('each launch vector gives its expected result through verifyLaunchEnvelope', async () => {
  for (const v of file.vectors) {
    const got = await verifyLaunchEnvelope(
      { releasePublicKeys: v.releasePublicKeys, appId: v.appId, server: v.server, statementSeq: v.statementSeq },
      v.status,
      encoder.encode(v.request),
      v.envelope,
    )
    expect({ name: v.name, got: got as unknown }).toEqual({ name: v.name, got: v.expected as unknown })
  }
})
