import { describe, expect, test } from 'bun:test'
import { copy } from './copy'

const act = copy.act

describe('device counts read right for one device', () => {
  test('the estimate sentences agree with their number', () => {
    expect(act.sentence.pause(1)).toBe('About 1 device keeps it. No new device gets it.')
    expect(act.sentence.pause(412)).toBe('About 412 devices keep it. No new device gets it.')
    expect(act.sentence.raise(1)).toBe('Up to about 1 more device can get this release on their next launch.')
    expect(act.sentence.raise(2300)).toBe('Up to about 2,300 more devices can get this release on their next launch.')
    expect(act.sentence.enable(1)).toBe('Up to about 1 device can get this release again on their next launch.')
    expect(act.sentence.stop.before(1)).toBe('About 1 device moves off it on their next launch, to ')
    expect(act.sentence.stop.before(3870)).toBe('About 3,870 devices move off it on their next launch, to ')
  })

  test('the Roll back lines agree with their number, and all end in a full stop', () => {
    const lines = [
      act.rollback.specificLine,
      act.rollback.newestLine,
      ...[1, 412].flatMap((n) => [
        act.rollback.aboutDevices(n),
        act.rollback.aboutDevicesTo(n),
        act.rollback.storeLine(n),
      ]),
    ]
    for (const line of lines) expect(line).toMatch(/\.$/)
    expect(act.rollback.aboutDevices(1)).toBe('About 1 device is on it.')
    expect(act.rollback.aboutDevicesTo(1)).toBe('About 1 device moves to it.')
    expect(act.rollback.storeLine(1)).toBe('About 1 device goes back to it.')
    expect(act.rollback.storeLine(3900)).toBe('About 3,900 devices go back to it.')
    expect(act.raise.moreDevices(1)).toBe('about 1 more device')
  })

  test('the Stop sentence joins the store build without a doubled word', () => {
    const { before, store } = act.sentence.stop
    expect(before(5) + store).toBe(
      'About 5 devices move off it on their next launch, to the bundle in the store build.',
    )
  })
})

describe('the auto-pause line', () => {
  test('reads as a sentence at every age', () => {
    expect(act.autoPaused('now')).toBe('The failure-rate check paused this just now. It won’t pause it again.')
    expect(act.autoPaused('14 min. ago')).toBe(
      'The failure-rate check paused this 14 min. ago. It won’t pause it again.',
    )
    expect(act.autoPaused('yesterday')).toBe('The failure-rate check paused this yesterday. It won’t pause it again.')
    expect(act.autoPaused('3 Dec')).toBe(
      'The failure-rate check paused this release on 3 Dec. It won’t pause it again.',
    )
  })
})

describe('the server’s message as a sentence', () => {
  test('gets a capital and one full stop', () => {
    const { serverSentence } = copy.errors
    expect(serverSentence('a stopped release cannot be paused; re-enable it first')).toBe(
      'A stopped release cannot be paused; re-enable it first.',
    )
    expect(serverSentence('Already stopped.')).toBe('Already stopped.')
    expect(serverSentence('')).toBe('')
  })
})

describe('the channel table’s Alert badge', () => {
  test('names the alert by its number, as the release page’s strip does', () => {
    expect(copy.channel.alertLabel(12)).toBe('Alert #12')
    expect(copy.release.alertStrip(12)).toStartWith(copy.channel.alertLabel(12))
  })
})

describe('Send again reads right for one message', () => {
  const words = copy.notifications

  test('the hint for the count in the Last delivery cell', () => {
    expect(words.undeliveredHint(1)).toBe('1 message in the last 7 days was not delivered.')
    expect(words.undeliveredHint(3)).toBe('3 messages in the last 7 days were not delivered.')
  })

  test('the toasts agree with their number', () => {
    expect(words.resent(3, '#releases')).toBe('3 messages queued for #releases. They go out within 15 minutes.')
    expect(words.resent(1, '#releases')).toBe('1 message queued for #releases. It goes out within 15 minutes.')
    expect(words.resent(20, '#releases')).toBe('20 messages queued for #releases. They go out within 15 minutes.')
    expect(words.resent(50, '#releases')).toBe(
      '50 messages queued for #releases. They go out 20 at a time, every 15 minutes.',
    )
    expect(words.resentNothing('#releases')).toBe('Nothing to send again for #releases.')
    expect(words.resendFailed('the database is busy')).toBe('Couldn’t queue the messages. the database is busy')
  })
})

describe('the Roll back dialog during an experiment', () => {
  test('the first option and its line say what End does', () => {
    expect(act.rollback.stopExperiment('checkout', 'v21, v22')).toBe('Stop experiment checkout (v21, v22)')
    expect(act.rollback.stopExperimentLine('v21 and v22', 'checkout', 'v20')).toBe(
      'Stops v21 and v22 and ends experiment checkout. Their devices go back to v20.',
    )
  })

  test('the other options name the experiments they end', () => {
    expect(act.rollback.endsExperiments(['checkout'])).toBe('Also ends experiment checkout.')
    expect(act.rollback.endsExperiments(['checkout', 'search'])).toBe('Also ends experiments checkout and search.')
    expect(copy.toast.endedExperiments(['checkout'])).toBe('Ended experiment checkout.')
  })
})

describe('error groups', () => {
  const words = copy.errorGroups

  test('counts read right for one report and one device', () => {
    expect(words.reports(1, false)).toBe('1 report')
    expect(words.reports(214, false)).toBe('214 reports')
    expect(words.reports(1920, true)).toBe('at most 1,920 reports')
    expect(words.ended(1)).toBe('ended the update on 1 device')
    expect(words.ended(41)).toBe('ended the update on 41 devices')
    expect(words.totals(1)).toBe('1 error in all. Groups count launches, at most one per launch and error.')
    expect(words.totals(1920)).toBe('1,920 errors in all. Groups count launches, at most one per launch and error.')
  })

  test('the empty state and the confirm use the release’s name', () => {
    expect(words.empty.title('v13')).toBe('No errors from v13')
    expect(words.empty.line('v13')).toBe(
      'Errors that devices report while running v13 appear here, grouped by where they were thrown.',
    )
    expect(words.clear.body(37, 'v13')).toBe('Clears 37 groups of v13. Counts in Failure reasons stay.')
    expect(words.clear.body(1, 'v13')).toBe('Clears 1 group of v13. Counts in Failure reasons stay.')
    expect(words.clear.toast(1)).toBe('Cleared 1 group.')
    expect(words.noMap('v13')).toBe('v13 has no source map, so frames show bytecode offsets. Store one with')
  })

  test('the empty headline is five words or fewer and none of the banned phrases', () => {
    const title = words.empty.title('v13')
    expect(title).not.toMatch(/nothing yet|no data|oops/i)
    expect(title.split(' ').length).toBeLessThanOrEqual(5)
  })
})
