import { beforeEach, describe, expect, test } from 'bun:test'
import { readInstallReport, resetInstallReportMemory, writeInstallReport } from './installReport'
import { runLaunchCheck } from './launch'
import { createUpdateStore } from './updateStore'
import type { InstallReport } from './types'
import {
  FRAMEWORK_ID,
  bundle,
  fakeNative,
  json,
  launchHarness,
  makeState,
  manifestText,
  names,
  statefulNative,
  update,
  withInstallReport,
  type ReportingNative,
  type FakeNative,
} from './fakes'

const RELEASE = '22222222-2222-4222-8222-222222222222'
const NOW = 1_800_000_000_000
const offered = manifestText()
const answer = update(offered, { label: 13 })
const now = () => NOW

/** A launch check that offers `offered`, then answers the bundle request with `download`. */
async function check(native: FakeNative, download: () => Promise<any> = bundle(), extra: Record<string, unknown> = {}) {
  const { options } = launchHarness(native, [json(answer), download], { now, ...extra })
  return runLaunchCheck(options)
}

const stored = (native: ReportingNative): InstallReport | null =>
  native.storedReport === '' ? null : JSON.parse(native.storedReport)
const reports = (native: FakeNative) => native.calls.filter((call) => call.name === 'setInstallReport')

const failedAt = (step: 'download' | 'verify' | 'stage', code: string) => ({
  releaseId: RELEASE,
  label: 13,
  at: NOW,
  install: { outcome: 'failed', step, code },
})

beforeEach(resetInstallReportMemory)

describe('an install report: how each ending is written', () => {
  test('a staged update', async () => {
    const native = withInstallReport(statefulNative())
    await check(native)
    expect(stored(native)).toEqual({
      releaseId: RELEASE,
      label: 13,
      at: NOW,
      install: { outcome: 'staged' },
      launch: null,
    })
    expect(reports(native)).toHaveLength(1)
  })

  test('a download that times out or fails is network, at download', async () => {
    const native = withInstallReport(statefulNative())
    await check(native, async () => Promise.reject(new Error('offline')))
    expect(stored(native)).toMatchObject(failedAt('download', 'network'))
    expect(reports(native)).toHaveLength(1)
  })

  test('a 404 on the bundle is server, at download', async () => {
    const native = withInstallReport(statefulNative())
    expect(await check(native, async () => ({ ok: false, status: 404 }))).toMatchObject({
      kind: 'network',
      status: 404,
    })
    expect(stored(native)).toMatchObject(failedAt('download', 'server'))
  })

  test('checkForUpdate() still says network for it, with the 60-second floor', async () => {
    const native = withInstallReport(statefulNative())
    let clock = NOW
    const store = createUpdateStore({
      native,
      now: () => clock,
      runningUpdateId: undefined,
      runLaunchCheck: () => check(native, async () => ({ ok: false, status: 500 })),
      reload: () => true,
    })
    store.setStarted({
      onCommit() {},
      onError: () => false,
      reloadNotStarted() {},
      whenHealthy() {},
      whenWindowEnds: (callback) => callback(),
      restart: () => false,
      reportWhenHealthy() {},
    })
    expect(await store.check()).toEqual({ status: 'error', reason: 'network' })
    clock += 59_000
    expect(await store.check()).toEqual({ status: 'error', reason: 'network' })
    expect(reports(native)).toHaveLength(1)
    clock += 2_000
    await store.check()
    expect(reports(native)).toHaveLength(2)
  })

  test('a manifest that does not parse is invalid, with a null releaseId', async () => {
    const native = withInstallReport(statefulNative())
    const { options } = launchHarness(native, [json(update('not json', { label: 15 }))], { now })
    await runLaunchCheck(options)
    expect(stored(native)).toMatchObject({
      releaseId: null,
      label: 15,
      install: { outcome: 'failed', step: 'verify', code: 'invalid' },
    })
  })

  test('incompatible', async () => {
    const native = withInstallReport(statefulNative())
    const { options } = launchHarness(
      native,
      [json(update(manifestText({ framework: 'react-native' }), { label: 13 }))],
      { now },
    )
    await runLaunchCheck(options)
    expect(stored(native)).toMatchObject(failedAt('verify', 'incompatible'))
  })

  for (const code of ['signature', 'hash', 'bytecode', 'failed_before', 'incompatible', 'invalid']) {
    test(`native reason ${code} is a verify failure`, async () => {
      const native = withInstallReport(statefulNative())
      native.reasons.set(RELEASE, code)
      await check(native)
      expect(stored(native)).toMatchObject(failedAt('verify', code))
    })
  }

  test('write_failed is storage, at stage', async () => {
    const native = withInstallReport(statefulNative())
    native.reasons.set(RELEASE, 'write_failed')
    await check(native)
    expect(stored(native)).toMatchObject(failedAt('stage', 'storage'))
  })

  test('a native throw is unknown, at stage', async () => {
    const native = withInstallReport(statefulNative())
    native.stageUpdate = () => {
      throw new Error('boom')
    }
    await check(native)
    expect(stored(native)).toMatchObject(failedAt('stage', 'unknown'))
  })

  test('hasHybridClass throwing is unknown, at verify, and the check still ends as failed', async () => {
    const native = withInstallReport(statefulNative())
    const needs = manifestText({ requires: { classes: ['x'], images: [], fonts: [] } })
    const { options } = launchHarness(native, [json(update(needs, { label: 13 }))], {
      now,
      hasHybridClass: () => {
        throw new Error('no registry')
      },
    })
    expect(await runLaunchCheck(options)).toMatchObject({ kind: 'failed', detail: 'unexpected' })
    expect(stored(native)).toMatchObject(failedAt('verify', 'unknown'))
    expect(reports(native)).toHaveLength(1)
  })

  test('a throw from the download body is network, rethrown to the check as before', async () => {
    const native = withInstallReport(statefulNative())
    const broken = async () => ({ ok: true, arrayBuffer: async () => Promise.reject(new Error('reset')) })
    expect(await check(native, broken)).toMatchObject({ kind: 'network' })
    expect(stored(native)).toMatchObject(failedAt('download', 'network'))
  })
})

describe('an install report: when nothing is written', () => {
  const running = { id: RELEASE, frameworkId: FRAMEWORK_ID, confirmed: true, attempts: 0 }

  test('a successful sameAsRunning writes nothing', async () => {
    const native = withInstallReport(statefulNative(makeState({ current: running })))
    expect(await check(native)).toMatchObject({ kind: 'sameAsRunning' })
    expect(reports(native)).toHaveLength(0)
  })

  test('a failed restage of the same id is reported', async () => {
    const native = withInstallReport(statefulNative(makeState({ current: running })))
    native.stageUpdate = () => 'write_failed'
    await check(native)
    expect(stored(native)).toMatchObject(failedAt('stage', 'storage'))
  })

  test('none, a refused answer and a rollback leave the previous report as it was', async () => {
    const native = withInstallReport(statefulNative())
    await check(native)
    const before = native.storedReport
    for (const answers of [
      [json({ action: 'none', eventsAccepted: true })],
      [json({ action: 'rollBackToEmbedded', eventsAccepted: true })],
      [async () => ({ ok: false, status: 500, text: async () => '' })],
      [async () => Promise.reject(new Error('offline'))],
    ]) {
      await runLaunchCheck(launchHarness(native, answers, { now: () => NOW + 1 }).options)
      expect(native.storedReport).toBe(before)
    }
    expect(reports(native)).toHaveLength(1)
  })

  test('a newer install replaces the report', async () => {
    const native = withInstallReport(statefulNative())
    await check(native, async () => ({ ok: false, status: 500 }))
    await check(native)
    expect(stored(native)?.install).toEqual({ outcome: 'staged' })
  })
})

describe('reading the report', () => {
  const staged = { outcome: 'staged' } as const
  const save = (native: FakeNative) =>
    writeInstallReport(native, { releaseId: RELEASE, label: 13, install: staged }, NOW)

  test('is null when there is none', () => {
    expect(readInstallReport(withInstallReport(fakeNative()))).toBeNull()
    expect(readInstallReport(fakeNative())).toBeNull()
  })

  test('a stored value that does not parse reads as null', () => {
    const native = withInstallReport(fakeNative())
    for (const text of ['not json', '[]', '{"releaseId":1}', '{"releaseId":null,"at":1,"install":{"outcome":"x"}}']) {
      native.storedReport = text
      expect(readInstallReport(native)).toBeNull()
    }
  })

  test('launch is healthy for the confirmed current release', () => {
    const native = withInstallReport(
      fakeNative(makeState({ current: { id: RELEASE, frameworkId: FRAMEWORK_ID, confirmed: true, attempts: 1 } })),
    )
    save(native)
    expect(readInstallReport(native)).toEqual({
      releaseId: RELEASE,
      label: 13,
      at: NOW,
      install: staged,
      launch: { outcome: 'healthy' },
    })
  })

  test('launch is null for a current release that is not confirmed yet', () => {
    const native = withInstallReport(
      fakeNative(makeState({ current: { id: RELEASE, frameworkId: FRAMEWORK_ID, confirmed: false, attempts: 1 } })),
    )
    save(native)
    expect(readInstallReport(native)?.launch).toBeNull()
  })

  test('launch is failed when the release is in failed', () => {
    const native = withInstallReport(fakeNative(makeState({ failed: [RELEASE] })))
    save(native)
    expect(readInstallReport(native)?.launch).toEqual({ outcome: 'failed' })
  })

  test('launch is null when another release replaced it, as after a later rollback', () => {
    const other = '33333333-3333-4333-8333-333333333333'
    const native = withInstallReport(
      fakeNative(makeState({ current: { id: other, frameworkId: FRAMEWORK_ID, confirmed: true, attempts: 0 } })),
    )
    save(native)
    expect(readInstallReport(native)?.launch).toBeNull()
  })

  test('launch stays null for a failed install, even when the id is in failed', () => {
    const native = withInstallReport(fakeNative(makeState({ failed: [RELEASE] })))
    writeInstallReport(
      native,
      { releaseId: RELEASE, label: null, install: { outcome: 'failed', step: 'verify', code: 'hash' } },
      NOW,
    )
    expect(readInstallReport(native)?.launch).toBeNull()
  })

  test('getState that throws leaves launch null', () => {
    const native = withInstallReport(fakeNative())
    save(native)
    native.getState = () => {
      throw new Error('no state')
    }
    expect(readInstallReport(native)?.launch).toBeNull()
  })

  test('the stored text is the report without launch, and native getState never carries it', async () => {
    const native = withInstallReport(statefulNative())
    await check(native)
    expect(JSON.parse(native.storedReport).launch).toBeNull()
    expect(native.getState()).not.toContain('installReport')
  })
})

describe('a binary without the native methods', () => {
  test('keeps the report in memory, with launch null', async () => {
    const native = statefulNative()
    expect('setInstallReport' in native).toBe(false)
    await check(native)
    expect(readInstallReport(native)).toEqual({
      releaseId: RELEASE,
      label: 13,
      at: NOW,
      install: { outcome: 'staged' },
      launch: null,
    })
    expect(names(native)).not.toContain('setInstallReport')
  })

  test('a failed install is reported, and a restart (a fresh runtime) forgets it', async () => {
    const native = statefulNative()
    await check(native, async () => ({ ok: false, status: 404 }))
    expect(readInstallReport(native)?.install).toEqual({ outcome: 'failed', step: 'download', code: 'server' })
    resetInstallReportMemory()
    expect(readInstallReport(native)).toBeNull()
  })

  test('a property access that throws counts as a missing method', async () => {
    const native = statefulNative()
    Object.defineProperty(native, 'setInstallReport', {
      get() {
        throw new Error('unknown member')
      },
    })
    await check(native)
    expect(readInstallReport(native)?.install).toEqual({ outcome: 'staged' })
  })

  test('a binary with only one of the two methods keeps the report in memory', async () => {
    const native = statefulNative()
    native.setInstallReport = () => {
      throw new Error('should not be used')
    }
    await check(native)
    expect(readInstallReport(native)?.install).toEqual({ outcome: 'staged' })
  })

  test('a native write that throws never changes the outcome of the check', async () => {
    const native = withInstallReport(statefulNative())
    native.setInstallReport = () => {
      throw new Error('disk full')
    }
    expect(await check(native)).toMatchObject({ kind: 'staged' })
  })
})
