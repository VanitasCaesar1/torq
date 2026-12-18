import { describe, expect, test } from 'bun:test'
import { EVENT_ACTIONS, type AuditEntry } from 'torq-protocol'
import { EVENT_KIND, eventKind, sentence, whoOf } from './audit'

const entry = (action: string, detail: AuditEntry['detail'] = null, actor = 'user:u1'): AuditEntry => ({
  id: 1,
  at: '2026-12-05T10:42:00.000Z',
  actor,
  actorName: 'Sam',
  action,
  target: '01JG8Q2MXXXXXXXXXXXXXXXXXX',
  channel: 'ios/production',
  label: 12,
  detail,
})

describe('chart events', () => {
  test('every event action has a glyph kind and a sentence', () => {
    for (const action of EVENT_ACTIONS) {
      expect(EVENT_KIND[action]).toBeDefined()
      expect(sentence(entry(action, { from: 5, to: 10, percent: 10, number: 12 })).length).toBeGreaterThan(0)
    }
    expect(eventKind(entry('release.created'))).toBeNull()
  })

  test('the audit log sentences', () => {
    expect(sentence(entry('release.rollout', { from: 5, to: 10 }))).toBe('Rollout 5% → 10%')
    expect(sentence(entry('release.paused', { percent: 10 }))).toBe('Paused at 10%')
    expect(sentence(entry('release.unpaused', { percent: 10 }))).toBe('Unpaused at 10%')
    expect(sentence(entry('release.enabled', { percent: 25 }))).toBe('Re-enabled at 25%')
    expect(sentence(entry('release.stopped'))).toBe('Stopped')
    expect(sentence(entry('release.created'))).toBe('Release published')
    expect(sentence(entry('release.source_map', { bytes: 49152, sha256: 'a', replacedSha256: null }))).toBe(
      'Stored a source map',
    )
    expect(sentence(entry('release.source_map', { bytes: 49152, sha256: 'b', replacedSha256: 'a' }))).toBe(
      'Replaced the source map',
    )
    expect(sentence(entry('release.source_map'))).toBe('Stored a source map')
    expect(sentence(entry('release.errors_cleared', { cleared: 37 }))).toBe('Cleared 37 error groups')
    expect(sentence(entry('release.errors_cleared', { cleared: 1 }))).toBe('Cleared 1 error group')
    expect(sentence(entry('release.errors_cleared'))).toBe('Cleared the error groups')
    expect(sentence(entry('release.rollback', { to: '01JF8K3PXXXXXXXXXXXXXXXXXX', effect: 'stopped' }))).toBe(
      'Rolled back to 01JF8K3P…',
    )
    expect(sentence(entry('release.rollback', { to: 'embedded', effect: 'stopped' }))).toBe(
      'Rolled back to the store build',
    )
    expect(sentence(entry('release.rollback', { to: 'x', effect: 'enabled' }))).toBe('Made live by a rollback')
    expect(sentence(entry('experiment.started', { name: 'checkout', arms: ['a', 'b'] }))).toBe(
      'Started experiment checkout',
    )
    expect(sentence(entry('experiment.started', {}))).toBe('Started an experiment')
    expect(sentence(entry('experiment.raised', { from: 20, to: 50 }))).toBe('Raised an experiment 20% → 50%')
    expect(sentence(entry('experiment.ended', { name: 'checkout', outcome: 'winner', winner: 'x' }))).toBe(
      'Ended experiment checkout with a winner',
    )
    expect(sentence(entry('experiment.ended', { name: 'checkout', outcome: 'none', cause: 'ended' }))).toBe(
      'Ended experiment checkout with no winner',
    )
    expect(sentence(entry('experiment.ended', { name: 'checkout', outcome: 'none', cause: 'rolled_back' }))).toBe(
      'Ended experiment checkout by a rollback',
    )
    expect(sentence(entry('item.opened', { number: 12 }))).toBe('Alert #12 opened')
    expect(sentence(entry('item.opened', { number: 12, reopened: true }))).toBe('Alert #12 reopened')
    expect(sentence(entry('item.resolved', { number: 12 }))).toBe('Alert #12 resolved')
  })

  test('store build sentences name the version, and read plainly without one', () => {
    expect(sentence(entry('binary.registered', { binaryVersion: '2.4.0/45' }))).toBe('Registered store build 2.4.0/45')
    expect(sentence(entry('binary.registered'))).toBe('Registered a store build')
    expect(sentence(entry('binary.registered', { binaryVersion: '' }))).toBe('Registered a store build')
    expect(sentence(entry('binary.unregistered', { binaryVersion: '2.4.0/45' }))).toBe(
      'Unregistered store build 2.4.0/45',
    )
    expect(sentence(entry('binary.unregistered'))).toBe('Unregistered a store build')
  })

  test('ship sentences name the number, version and state, and read plainly without them', () => {
    expect(sentence(entry('build_number.taken', { buildNumber: 42 }))).toBe('Took build number 42')
    expect(sentence(entry('build_number.taken'))).toBe('Took a build number')
    expect(sentence(entry('build_number.raised', { buildNumber: 5000 }))).toBe('Raised the build number to 5000')
    expect(sentence(entry('build_number.raised'))).toBe('Raised a build number')
    expect(sentence(entry('store_upload.started', { binaryVersion: '2.4.0/45' }))).toBe(
      'Started uploading build 2.4.0/45 to a store',
    )
    expect(sentence(entry('store_upload.started'))).toBe('Started a store upload')
    expect(sentence(entry('store_upload.changed', { from: 'uploading', to: 'ready' }))).toBe(
      'A store upload is now ready',
    )
    expect(sentence(entry('store_upload.changed'))).toBe('Changed a store upload')
  })

  test('the team sentences name the role and the removed member', () => {
    expect(sentence(entry('member.invited', { role: 'releaser' }))).toBe('Invited a releaser')
    expect(sentence(entry('member.invited', { role: 'owner' }))).toBe('Invited an owner')
    expect(sentence(entry('member.invited'))).toBe('Invited a member')
    expect(sentence(entry('member.joined', { role: 'releaser' }))).toBe('Joined as a releaser')
    expect(sentence(entry('member.role', { from: 'viewer', to: 'owner', name: 'Sam' }))).toBe('Made Sam an owner')
    expect(sentence(entry('member.role', { from: 'owner', to: 'viewer', name: 'Priya Nair' }))).toBe(
      'Made Priya Nair a viewer',
    )
    // A row written before the name was kept.
    expect(sentence(entry('member.role', { from: 'viewer', to: 'owner' }))).toBe('Made a member an owner')
    expect(sentence(entry('member.role', { from: 'viewer', to: 'releaser', name: '' }))).toBe(
      'Made a member a releaser',
    )
    expect(sentence(entry('member.removed', { name: 'Sam', role: 'viewer' }))).toBe('Removed Sam')
    expect(sentence(entry('member.removed'))).toBe('Removed a member')
    expect(sentence(entry('member.invite_revoked', { role: 'viewer' }))).toBe('Revoked an invite')
  })

  describe('item.updated', () => {
    const base = { appId: 'my-app', number: 12, kind: 'failure_rate' }
    const item = (extra: Record<string, unknown>, number = 12) =>
      sentence(entry('item.updated', { ...base, number, ...extra }))

    test('a state change', () => {
      expect(item({ state: 'acknowledged' })).toBe('Acknowledged #12')
      // A report or a reminder resolved by a member (an alert's Resolve is `item.resolved`).
      expect(item({ state: 'resolved' }, 9)).toBe('Resolved #9')
      expect(item({ state: 'open' }, 9)).toBe('Reopened #9')
    })

    test('an assignment names the member, and an older row has no name', () => {
      expect(item({ assignee: 'u-sam', assigneeName: 'Sam' })).toBe('Assigned #12 to Sam')
      expect(item({ assignee: 'u-sam' })).toBe('Assigned #12')
      expect(item({ assignee: 'u-sam', assigneeName: '' })).toBe('Assigned #12')
      expect(item({ assignee: null })).toBe('Unassigned #12')
    })

    test('tags: one, several, removed, and added with removed', () => {
      expect(item({ addTags: ['checkout'] })).toBe('Tagged #12 checkout')
      expect(item({ addTags: ['billing', 'urgent'] })).toBe('Tagged #12 billing and urgent')
      expect(item({ addTags: ['billing', 'urgent', 'ios'] })).toBe('Tagged #12 billing, urgent and ios')
      expect(item({ removeTags: ['checkout'] })).toBe('Untagged #12 checkout')
      expect(item({ removeTags: ['a', 'b'] })).toBe('Untagged #12 a and b')
      expect(item({ addTags: ['ios'], removeTags: ['billing'] })).toBe('Tagged #12 ios and untagged billing')
      expect(item({ addTags: ['ios', 'web'], removeTags: ['billing', 'urgent'] })).toBe(
        'Tagged #12 ios and web and untagged billing and urgent',
      )
    })

    test('a row it cannot read falls back to the generic sentence', () => {
      expect(sentence(entry('item.updated'))).toBe('Changed an item')
      expect(sentence(entry('item.updated', { appId: 'my-app' }))).toBe('Changed an item')
      expect(item({})).toBe('Changed an item')
      expect(item({ addTags: [], removeTags: [] })).toBe('Changed an item')
    })
  })

  describe('alert targets', () => {
    const changed = (detail: Record<string, unknown>) => sentence(entry('alert_target.changed', detail))
    const updated = (detail: Record<string, unknown>) => sentence(entry('alert_target.updated', detail))

    test('added and deleted', () => {
      expect(changed({ change: 'added', kind: 'slack', name: '#releases' })).toBe('Added the target #releases')
      expect(changed({ change: 'deleted', kind: 'slack', name: '#releases' })).toBe('Deleted the target #releases')
      expect(changed({ change: 'added', kind: 'email' })).toBe('Added an alert target')
      expect(changed({ change: 'deleted', kind: 'email' })).toBe('Deleted an alert target')
      expect(sentence(entry('alert_target.changed'))).toBe('Changed an alert target')
    })

    test('switched on or off, and what it sends', () => {
      expect(updated({ name: '#releases', enabled: false })).toBe('Turned off the target #releases')
      expect(updated({ name: '#releases', enabled: true })).toBe('Turned on the target #releases')
      expect(updated({ name: '#releases', severities: ['alert', 'report'] })).toBe('Changed what #releases sends')
      expect(updated({ name: '#releases', enabled: false, severities: ['report'] })).toBe(
        'Turned off the target #releases and changed what it sends',
      )
      expect(updated({ enabled: false })).toBe('Turned off an alert target')
      expect(updated({ severities: ['alert'] })).toBe('Changed what an alert target sends')
      expect(updated({ name: '#releases' })).toBe('Changed an alert target')
      expect(sentence(entry('alert_target.updated'))).toBe('Changed an alert target')
    })
  })

  test('sent again names the target and counts the messages', () => {
    const resent = (detail?: Record<string, unknown>) => sentence(entry('alert_target.resent', detail))
    expect(resent({ name: '#releases', count: 3 })).toBe('Sent 3 messages to #releases again')
    expect(resent({ name: '#releases', count: 1 })).toBe('Sent 1 message to #releases again')
    expect(resent({ name: '#releases', count: 50 })).toBe('Sent 50 messages to #releases again')
    expect(resent({ count: 2 })).toBe('Sent 2 messages to an alert target again')
    expect(resent({ name: '#releases' })).toBe('Sent messages again')
    expect(resent()).toBe('Sent messages again')
  })

  test('feedback sentences name the replied report and the erased count', () => {
    expect(sentence(entry('item.reply', { number: 9 }))).toBe('Replied to #9')
    expect(sentence(entry('feedback.erased', { appId: 'my-app', installId: 'abc', erased: 3 }))).toBe(
      'Erased an install’s reports (3)',
    )
    expect(sentence(entry('feedback.erased'))).toBe('Erased an install’s reports')
  })

  test('a project change names what changed', () => {
    expect(sentence(entry('project.updated', { appId: 'field-app', name: 'Field app' }))).toBe(
      'Renamed the project to Field app',
    )
    expect(sentence(entry('project.updated', { appId: 'field-app', name: null }))).toBe('Cleared the project’s name')
    expect(sentence(entry('project.updated', { appId: 'my-app', feedbackEnabled: true }))).toBe('Turned feedback on')
    expect(sentence(entry('project.updated', { appId: 'my-app', feedbackEnabled: false }))).toBe('Turned feedback off')
    expect(sentence(entry('project.updated', { appId: 'my-app', name: 'My app', feedbackEnabled: true }))).toBe(
      'Renamed the project to My app and turned feedback on',
    )
    expect(sentence(entry('project.updated', { appId: 'my-app', errorReports: false }))).toBe(
      'Turned error reports off',
    )
    expect(sentence(entry('project.updated', { appId: 'my-app', feedbackEnabled: true, errorReports: true }))).toBe(
      'Turned feedback on and turned error reports on',
    )
    expect(sentence(entry('project.updated'))).toBe('Changed a project')
  })

  test('the ramp rows read as sentences', () => {
    expect(sentence(entry('ramp.started', { steps: [1, 5, 25, 100], dwellMinutes: 120 }, 'user:u1'))).toBe(
      'Ramp started: 1% → 5% → 25% → 100%, 2 h a step',
    )
    expect(sentence(entry('ramp.started', {}))).toBe('Ramp started')
    expect(
      sentence(entry('ramp.edited', { from: { steps: [5, 100] }, to: { steps: [5, 50, 100], dwellMinutes: 360 } })),
    ).toBe('Ramp changed: 5% → 50% → 100%, 6 h a step')
    expect(sentence(entry('ramp.resumed', { step: 2, percent: 5 }))).toBe('Ramp resumed at 5% (step 2)')
    expect(sentence(entry('ramp.moved', { fromStep: 1, toStep: 3, percent: 50 }, 'guard'))).toBe(
      'Ramp moved to 50% (step 3) after a raise by hand',
    )
    expect(sentence(entry('ramp.held', { reason: 'failure_rate', step: 2, percent: 5 }, 'guard'))).toBe(
      'Ramp held at 5%: failure rate',
    )
    expect(sentence(entry('ramp.held', { reason: 'failure_cap', step: 2, percent: 5 }, 'guard'))).toBe(
      'Ramp held at 5%: failure cap',
    )
    expect(sentence(entry('ramp.done', { percent: 100 }, 'guard'))).toBe('Ramp finished at 100%')
    expect(sentence(entry('ramp.ended', { cause: 'cancelled', percent: 5 }))).toBe('Ramp cancelled at 5%')
    expect(sentence(entry('ramp.ended', { cause: 'stopped', percent: 5 }, 'guard'))).toBe(
      'Ramp ended: the release was stopped',
    )
    expect(sentence(entry('ramp.ended', { cause: 'superseded' }, 'guard'))).toBe(
      'Ramp ended: a newer release reached 100%',
    )
  })

  test('the ramp check’s raise names its step, and a raise by hand does not', () => {
    expect(sentence(entry('release.rollout', { from: 5, to: 25, ramp: { step: 3, of: 4 } }, 'guard'))).toBe(
      'Moved to 25% (ramp step 3 of 4)',
    )
    expect(sentence(entry('release.rollout', { from: 5, to: 25 }))).toBe('Rollout 5% → 25%')
  })

  test('the ramp guard is named in the checks’ style', () => {
    expect(whoOf(entry('ramp.held', null, 'guard'))).toEqual({ kind: 'check', name: 'Ramp guard' })
  })

  test('who did it', () => {
    expect(whoOf(entry('release.paused'))).toEqual({ kind: 'member', name: 'Sam' })
    expect(whoOf(entry('release.paused', null, 'svc:github-actions'))).toEqual({
      kind: 'machine',
      label: 'svc:github-actions',
    })
    expect(whoOf(entry('item.opened', null, 'check:failure_rate'))).toEqual({
      kind: 'check',
      name: 'Failure-rate check',
    })
  })
})
