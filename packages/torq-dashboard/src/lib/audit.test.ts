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
    expect(sentence(entry('release.rollback', { to: '01JF8K3PXXXXXXXXXXXXXXXXXX', effect: 'stopped' }))).toBe(
      'Rolled back to 01JF8K3P…',
    )
    expect(sentence(entry('release.rollback', { to: 'embedded', effect: 'stopped' }))).toBe(
      'Rolled back to the store build',
    )
    expect(sentence(entry('release.rollback', { to: 'x', effect: 'enabled' }))).toBe('Made live by a rollback')
    expect(sentence(entry('item.opened', { number: 12 }))).toBe('Alert #12 opened')
    expect(sentence(entry('item.opened', { number: 12, reopened: true }))).toBe('Alert #12 reopened')
    expect(sentence(entry('item.resolved', { number: 12 }))).toBe('Alert #12 resolved')
  })

  test('the team sentences name the role and the removed member', () => {
    expect(sentence(entry('member.invited', { role: 'releaser' }))).toBe('Invited a releaser')
    expect(sentence(entry('member.invited', { role: 'owner' }))).toBe('Invited an owner')
    expect(sentence(entry('member.invited'))).toBe('Invited a member')
    expect(sentence(entry('member.joined', { role: 'releaser' }))).toBe('Joined as a releaser')
    expect(sentence(entry('member.role', { from: 'viewer', to: 'owner' }))).toBe('Made a member an owner')
    expect(sentence(entry('member.removed', { name: 'Sam', role: 'viewer' }))).toBe('Removed Sam')
    expect(sentence(entry('member.removed'))).toBe('Removed a member')
    expect(sentence(entry('member.invite_revoked', { role: 'viewer' }))).toBe('Revoked an invite')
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
    expect(sentence(entry('project.updated'))).toBe('Changed a project')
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
