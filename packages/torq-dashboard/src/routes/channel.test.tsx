import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { DashBinary } from 'torq-protocol'
import { Binaries } from '@/routes/channel'

const row = (over: Partial<DashBinary> = {}): DashBinary => ({
  frameworkId: 'a'.repeat(64),
  binaryVersion: '2.3.0/40',
  firstSeen: '2026-12-01T09:00:00Z',
  getsNow: null,
  source: 'reported',
  registeredAt: null,
  framework: 'react-native',
  engine: null,
  bytecodeVersion: null,
  reportedBytecodeVersion: null,
  bundleSha256: null,
  channel: null,
  ...over,
})

const render = (binaries: DashBinary[]) =>
  renderToStaticMarkup(
    <Binaries binaries={binaries} releases={[]} channel="production" now={new Date('2026-12-20T00:00:00Z')} />,
  )

describe('the binaries table (reported-bytecode.md)', () => {
  test('shows the version a device reported for a build nobody registered', () => {
    expect(render([row({ reportedBytecodeVersion: 99 })])).toContain('Reported bytecode version 99')
  })

  test('shows nothing for a registered build, which has the proven version, or a build with no report', () => {
    const registered = row({ bytecodeVersion: 96, reportedBytecodeVersion: 99, registeredAt: '2026-12-11T10:00:00Z' })
    const html = render([
      registered,
      row({ binaryVersion: '2.2.0/30' }),
      row({ binaryVersion: '2.1.0/20', reportedBytecodeVersion: undefined }),
    ])
    expect(html).not.toContain('Reported bytecode version')
  })
})
