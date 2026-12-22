import { describe, expect, test } from 'bun:test'
import { FAILURE_REASONS } from 'torq-protocol'
import {
  baselineStep,
  brokenBefore,
  inDoubt,
  loopStep,
  quietLimit,
  settle,
  splitReason,
  verdictOf,
  type Attempt,
  type BaselineFacts,
  type LaunchFacts,
} from '../src/sim/decide'
import { explain } from '../src/sim/text'
import { exitCodeOf } from '../src/sim/types'

const QUIET = 15_000

const launch = (over: Partial<LaunchFacts> = {}): LaunchFacts => ({
  now: 1_000,
  openedAt: 0,
  launch: 1,
  pid: 100,
  goneSince: null,
  lastNewProcessAt: 0,
  lastActivityAt: 0,
  asked: true,
  downloaded: true,
  inFront: null,
  ...over,
})
const attempt = (over: Partial<Attempt> = {}): Attempt => ({
  result: 'rolled_back',
  reason: 'not_marked',
  threw: false,
  deviceReason: null,
  ...over,
})

describe('reasons', () => {
  test('every reason of the SDK has the result the design gives it', () => {
    const results = Object.fromEntries(FAILURE_REASONS.map((reason) => [reason, verdictOf(reason)]))
    expect(results).toEqual({
      js_error: { result: 'rolled_back', reason: 'js_error' },
      not_marked: { result: 'rolled_back', reason: 'not_marked' },
      load_error: { result: 'rolled_back', reason: 'load_error' },
      incompatible: { result: 'refused', reason: 'incompatible' },
      bytecode: { result: 'refused', reason: 'bytecode' },
      hook_miss: { result: 'inconclusive', reason: 'hook_miss' },
      signature: { result: 'inconclusive', reason: 'device_refused' },
      hash: { result: 'inconclusive', reason: 'device_refused' },
      invalid: { result: 'inconclusive', reason: 'device_refused' },
      failed_before: { result: 'inconclusive', reason: 'device_refused' },
    })
  })

  test('frames are cut off, and an unknown reason does not blame the update', () => {
    expect(splitReason('js_error@1:22,1:90')).toEqual({ reason: 'js_error', frames: '1:22,1:90' })
    expect(verdictOf('js_error@1:22')).toEqual({ result: 'rolled_back', reason: 'js_error' })
    expect(verdictOf('made_up')).toEqual({ result: 'inconclusive', reason: 'device_refused' })
    expect(verdictOf('toString')).toEqual({ result: 'inconclusive', reason: 'device_refused' })
  })
})

test('the quiet limit is at least 15 seconds and grows with the machine', () => {
  expect(quietLimit(0)).toBe(15_000)
  expect(quietLimit(1_000)).toBe(15_000)
  expect(quietLimit(3_000)).toBe(23_000)
  expect(quietLimit(10_000)).toBe(65_000)
})

describe('the baseline', () => {
  const facts = (over: Partial<BaselineFacts> = {}): BaselineFacts => ({
    now: 12_000,
    openedAt: 0,
    firstRequestAt: 2_000,
    pid: 100,
    inFront: true,
    ...over,
  })
  const finish = (result: string, reason: string | null) => ({ do: 'finish', verdict: { result, reason } }) as unknown

  test.each([
    ['passes 10 seconds after the first request', {}, { do: 'pass' }],
    ['waits for those 10 seconds', { now: 11_999 }, { do: 'wait' }],
    ['waits for the first request', { firstRequestAt: null, now: 59_999 }, { do: 'wait' }],
    ['asks what is in front before it passes', { inFront: null }, { do: 'ask_front' }],
    ['the process is gone', { pid: null }, finish('broken_before_update', null)],
    [
      'no request and no process',
      { firstRequestAt: null, now: 60_000, pid: null },
      finish('broken_before_update', null),
    ],
    ['no request in 60 seconds', { firstRequestAt: null, now: 60_000 }, finish('inconclusive', 'no_contact')],
    ['something covers it', { inFront: false }, finish('inconclusive', 'not_in_front')],
    [
      'covered, so it could not ask',
      { firstRequestAt: null, now: 60_000, inFront: false },
      finish('inconclusive', 'not_in_front'),
    ],
    ['a slow machine', { firstRequestAt: 10_001, now: 20_001 }, finish('inconclusive', 'slow_machine')],
  ])('%s', (_name, over, expected) => {
    expect(baselineStep(facts(over as Partial<BaselineFacts>)) as unknown).toEqual(expected)
  })
})

describe('the loop', () => {
  test('an event for the update decides at once', () => {
    expect(loopStep(launch(), { type: 'applied' }, QUIET)).toEqual({
      do: 'finish',
      verdict: { result: 'healthy', reason: null },
    })
    expect(loopStep(launch(), { type: 'failed', reason: 'js_error@1:2' }, QUIET)).toEqual({
      do: 'finish',
      verdict: { result: 'rolled_back', reason: 'js_error' },
    })
    expect(loopStep(launch(), { type: 'hook_not_run' }, QUIET)).toEqual({
      do: 'finish',
      verdict: { result: 'inconclusive', reason: 'hook_not_run' },
    })
  })

  test('the app is never closed while something still happens', () => {
    expect(loopStep(launch({ now: 14_999 }), null, QUIET)).toEqual({ do: 'wait' })
    // A download that goes on, and an app that restarted itself.
    expect(loopStep(launch({ now: 40_000, lastActivityAt: 30_000 }), null, QUIET)).toEqual({ do: 'wait' })
    // Past the limit of a launch, but the process is new.
    expect(loopStep(launch({ now: 181_000, lastActivityAt: 180_000, lastNewProcessAt: 170_000 }), null, QUIET)).toEqual(
      { do: 'wait' },
    )
  })

  test('quiet: it asks what is in front, then closes the app or stops', () => {
    expect(loopStep(launch({ now: 15_000 }), null, QUIET)).toEqual({ do: 'ask_front' })
    expect(loopStep(launch({ now: 15_000, inFront: true }), null, QUIET)).toEqual({ do: 'relaunch', hung: false })
    expect(loopStep(launch({ now: 15_000, inFront: true, asked: false }), null, QUIET)).toEqual({
      do: 'relaunch',
      hung: true,
    })
    expect(loopStep(launch({ now: 15_000, inFront: false }), null, QUIET)).toEqual({
      do: 'finish',
      verdict: { result: 'inconclusive', reason: 'not_in_front' },
    })
  })

  test('a launch that never gets quiet ends after 3 minutes, after the same question', () => {
    const busy = { now: 180_000, lastActivityAt: 179_000, lastNewProcessAt: 1_000 }
    expect(loopStep(launch(busy), null, QUIET)).toEqual({ do: 'ask_front' })
    expect(loopStep(launch({ ...busy, inFront: true }), null, QUIET)).toEqual({ do: 'relaunch', hung: false })
  })

  test('a process that is gone for 10 seconds means the next launch, with no question', () => {
    const gone = { pid: null, goneSince: 5_000, asked: false }
    expect(loopStep(launch({ ...gone, now: 14_999 }), null, QUIET)).toEqual({ do: 'wait' })
    expect(loopStep(launch({ ...gone, now: 15_000 }), null, QUIET)).toEqual({ do: 'relaunch', hung: false })
  })

  test('four launches are the end', () => {
    const last = { launch: 4, now: 15_000, inFront: true }
    expect(loopStep(launch(last), null, QUIET)).toEqual({
      do: 'finish',
      verdict: { result: 'inconclusive', reason: 'timeout' },
    })
    expect(loopStep(launch({ ...last, downloaded: false }), null, QUIET)).toEqual({
      do: 'finish',
      verdict: { result: 'inconclusive', reason: 'not_staged' },
    })
  })
})

describe('doubt', () => {
  test.each([
    ['a death, by crash, hang or Android', attempt(), true],
    ["an error from the update's own JavaScript", attempt({ reason: 'js_error', threw: true }), false],
    ['an error from native code', attempt({ reason: 'js_error' }), true],
    ['a broken transfer', attempt({ result: 'inconclusive', reason: 'device_refused', deviceReason: 'hash' }), true],
    [
      'a bad signature',
      attempt({ result: 'inconclusive', reason: 'device_refused', deviceReason: 'signature' }),
      false,
    ],
    ['not staged', attempt({ result: 'inconclusive', reason: 'not_staged' }), true],
    ['timeout', attempt({ result: 'inconclusive', reason: 'timeout' }), true],
    ['install failed', attempt({ result: 'inconclusive', reason: 'install_failed' }), true],
    ['covered', attempt({ result: 'inconclusive', reason: 'not_in_front' }), false],
    ['healthy', attempt({ result: 'healthy', reason: null }), false],
    ['an app that died as built', attempt({ result: 'broken_before_update', reason: null }), true],
    ['an app that throws as built', attempt({ result: 'broken_before_update', reason: 'js_error' }), false],
    ['refused', attempt({ result: 'refused', reason: 'incompatible' }), false],
  ])('%s', (_name, value, expected) => {
    expect(inDoubt(value)).toBe(expected)
  })

  const healthy = attempt({ result: 'healthy', reason: null })
  const died = attempt({ result: 'broken_before_update', reason: null })
  const timeout = attempt({ result: 'inconclusive', reason: 'timeout' })
  const nativeError = attempt({ reason: 'js_error' })
  const ownError = attempt({ reason: 'js_error', threw: true })
  const unstable = { result: 'inconclusive', reason: 'unstable' }
  const badly = (reason: string) => ({ result: 'rolled_back', reason })
  test.each([
    ['one good run is enough', [healthy], { result: 'healthy', reason: null }],
    ["the update's own error is enough", [ownError], badly('js_error')],
    ['one failure is not', [attempt()], null],
    ['two are', [attempt(), attempt()], badly('not_marked')],
    ['two with different names are', [attempt(), nativeError], badly('js_error')],
    ['a failure and a good run', [attempt(), healthy], unstable],
    ['a failure and no answer', [attempt(), timeout], unstable],
    ['a failure, then an app that died as built', [attempt(), died], null],
    ['and then another failure', [attempt(), died, attempt()], badly('not_marked')],
    ['and then a good run', [attempt(), died, healthy], unstable],
    ['and then a second death as built', [attempt(), died, died], unstable],
    ['no answer, then a good run', [timeout, healthy], { result: 'healthy', reason: null }],
    ['no answer twice', [timeout, timeout], { result: 'inconclusive', reason: 'timeout' }],
    ['an app that died as built, then one failure', [died, attempt()], null],
    ['and then another', [died, attempt(), attempt()], badly('not_marked')],
    ['and then a good run', [died, attempt(), healthy], unstable],
    ['an app that died as built, then its own error', [died, ownError], badly('js_error')],
  ])('%s', (_name, runs, expected) => {
    expect(settle(runs)).toEqual(expected as never)
  })
})

test('an update is not blamed for an error the built-in code already had', () => {
  const error = { result: 'rolled_back', reason: 'js_error' } as const
  expect(brokenBefore(error, true)).toEqual({ result: 'broken_before_update', reason: 'js_error' })
  expect(brokenBefore(error, false)).toEqual(error)
  expect(brokenBefore({ result: 'healthy', reason: null }, true)).toEqual({ result: 'healthy', reason: null })
  expect(brokenBefore({ result: 'rolled_back', reason: 'not_marked' }, true).result).toBe('rolled_back')
})

test('only 0 means go on', () => {
  expect(exitCodeOf('healthy')).toBe(0)
  expect(exitCodeOf('healthy', [{ name: 'offline', passed: false, detail: null }])).toBe(5)
  expect(exitCodeOf('healthy', [{ name: 'offline', passed: true, detail: null }], { command: 'x', exitCode: 1 })).toBe(
    5,
  )
  expect(exitCodeOf('rolled_back', [{ name: 'offline', passed: false, detail: null }])).toBe(2)
  expect(exitCodeOf('refused')).toBe(2)
  expect(exitCodeOf('inconclusive')).toBe(3)
  expect(exitCodeOf('broken_before_update')).toBe(4)
  expect(exitCodeOf('needs_store_build')).toBe(10)
})

test('says that a check whose session was ended has no answer', () => {
  expect(explain('inconclusive', 'stopped')).toBe('The session was ended before the update had a result.')
})
