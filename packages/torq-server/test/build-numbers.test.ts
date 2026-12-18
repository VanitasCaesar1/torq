import type { BuildNumberResponse } from 'torq-protocol'
import { describe, expect, it } from 'vitest'
import { register, registerBody } from './binary-helpers'
import { adminHeaders } from './console-helpers'
import { freshApp } from './helpers'
import { dash } from './ramps-helpers'
import { env } from './target'
import { auditFor, seedToken } from './token-helpers'

async function take(
  appId: string,
  floor: number,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = adminHeaders,
  platform = 'ios',
): Promise<Response> {
  return dash('POST', '/v1/dash/build-numbers', { appId, platform, floor, ...extra }, { headers })
}

async function numberOf(response: Response): Promise<number> {
  expect(response.status, await response.clone().text()).toBe(200)
  return ((await response.json()) as BuildNumberResponse).buildNumber
}

async function errorOf(response: Response): Promise<{ status: number; error: string }> {
  return { status: response.status, error: ((await response.json()) as { error: string }).error }
}

const counter = (appId: string, platform = 'ios') =>
  env.DB.prepare('SELECT last FROM build_numbers WHERE app_id = ? AND platform = ?')
    .bind(appId, platform)
    .first<number>('last')

describe('POST /v1/dash/build-numbers', () => {
  it('gives the floor plus 1 the first time, then counts up', async () => {
    const app = freshApp()
    expect(await numberOf(await take(app, 41))).toBe(42)
    expect(await numberOf(await take(app, 0))).toBe(43)
    expect(await counter(app)).toBe(43)
  })

  it('starts from 1 with a floor of 0', async () => {
    expect(await numberOf(await take(freshApp(), 0))).toBe(1)
  })

  it('lets the counter win over a lower floor', async () => {
    const app = freshApp()
    await numberOf(await take(app, 100))
    expect(await numberOf(await take(app, 5))).toBe(102)
  })

  it('lets a higher floor win over the counter, and keeps the counter at the new number', async () => {
    const app = freshApp()
    await numberOf(await take(app, 10))
    expect(await numberOf(await take(app, 500))).toBe(501)
    expect(await counter(app)).toBe(501)
  })

  it('lets a registered build win over the floor and the counter', async () => {
    const app = freshApp()
    await numberOf(await take(app, 10))
    expect((await register(registerBody(app, { binaryVersion: '2.0.0/700' }))).status).toBe(201)
    expect(await numberOf(await take(app, 20))).toBe(701)
    expect(await numberOf(await take(app, 20))).toBe(702)
  })

  it('reads the build part after the last slash, and ignores a part that is not an integer', async () => {
    const app = freshApp()
    await register(registerBody(app, { binaryVersion: '2.0.0/900x' }))
    await register(registerBody(app, { binaryVersion: '2.0.0-beta' }))
    await register(registerBody(app, { binaryVersion: '2.0.0/1.5' }))
    await register(registerBody(app, { binaryVersion: '1.0.0/30' }))
    expect(await numberOf(await take(app, 0))).toBe(31)
  })

  it('keeps each app and platform apart', async () => {
    const app = freshApp()
    await register(registerBody(app, { binaryVersion: '1.0.0/50' }))
    expect(await numberOf(await take(app, 0, {}, adminHeaders, 'android'))).toBe(1)
    expect(await numberOf(await take(app, 0))).toBe(51)
    expect(await numberOf(await take(freshApp(), 0))).toBe(1)
  })

  it('gives ten concurrent requests ten different numbers', async () => {
    const app = freshApp()
    const numbers = await Promise.all(Array.from({ length: 10 }, async () => numberOf(await take(app, 7))))
    expect(new Set(numbers).size).toBe(10)
    expect([...numbers].sort((a, b) => a - b)).toEqual(Array.from({ length: 10 }, (_, i) => 8 + i))
    expect(await counter(app)).toBe(17)
  })

  it('refuses a floor more than 1,000 above the server’s highest number, and stores nothing', async () => {
    const app = freshApp()
    await numberOf(await take(app, 10))
    expect(await errorOf(await take(app, 1011 + 1))).toEqual({ status: 409, error: 'conflict' })
    expect(await counter(app)).toBe(11)
    // 1,000 above is allowed.
    expect(await numberOf(await take(app, 1011))).toBe(1012)
  })

  it('counts a registered build as the server’s highest number', async () => {
    const app = freshApp()
    await register(registerBody(app, { binaryVersion: '1.0.0/500' }))
    expect((await take(app, 1501)).status).toBe(409)
    expect(await numberOf(await take(app, 1500))).toBe(1501)
  })

  it('allows a raise for the admin token and an owner’s personal token, and writes build_number.raised', async () => {
    const app = freshApp()
    expect(await numberOf(await take(app, 50_000, { raise: true }))).toBe(50_001)
    const owner = await seedToken('pat', 'owner')
    expect(await numberOf(await take(app, 90_000, { raise: true }, owner.headers))).toBe(90_001)
    const rows = await auditFor('build_number.raised', `${app}/ios`)
    expect(rows.map((r) => r.actor)).toEqual(['admin-token', `pat:${owner.id}`])
    expect(rows[0]?.detail).toEqual({ floor: 50_000, from: 0, to: 50_001, buildNumber: 50_001 })
    expect(rows[1]?.detail).toMatchObject({ from: 50_001, to: 90_001 })
  })

  it('refuses a raise for every token without build_number.raise: 403, and stores nothing', async () => {
    const app = freshApp()
    const refused = [
      await seedToken('pat', 'releaser'),
      await seedToken('pat', 'viewer'),
      await seedToken('svc', 'releaser'),
    ]
    for (const token of refused) {
      expect(await errorOf(await take(app, 50_000, { raise: true }, token.headers))).toEqual({
        status: 403,
        error: 'forbidden',
      })
    }
    expect(await counter(app)).toBeNull()
    // Even a raise that was not needed is refused: the flag is the request for the permission.
    expect((await take(app, 5, { raise: true }, refused[0]!.headers)).status).toBe(403)
  })

  it('treats raise as ordinary when the floor is within bounds: build_number.taken', async () => {
    const app = freshApp()
    expect(await numberOf(await take(app, 5, { raise: true }))).toBe(6)
    expect(await auditFor('build_number.raised', `${app}/ios`)).toEqual([])
    expect(await auditFor('build_number.taken', `${app}/ios`)).toHaveLength(1)
  })

  it('lets a releaser token take a number but not a viewer or a service viewer', async () => {
    const app = freshApp()
    const releaser = await seedToken('pat', 'releaser')
    expect(await numberOf(await take(app, 0, {}, releaser.headers))).toBe(1)
    const service = await seedToken('svc', 'releaser')
    expect(await numberOf(await take(app, 0, {}, service.headers))).toBe(2)
    for (const token of [await seedToken('pat', 'viewer'), await seedToken('svc', 'viewer')]) {
      expect((await take(app, 0, {}, token.headers)).status).toBe(403)
    }
  })

  it('refuses a result of 2,100,000,000 or more and stores nothing', async () => {
    const app = freshApp()
    // The floor's own limit is 2,099,999,999, so the first number would be 2,100,000,000.
    expect(await errorOf(await take(app, 2_099_999_999, { raise: true }))).toEqual({ status: 409, error: 'conflict' })
    expect(await counter(app)).toBeNull()
    // One below the limit is the highest number handed out.
    expect(await numberOf(await take(app, 2_099_999_998, { raise: true }))).toBe(2_099_999_999)
    expect(await errorOf(await take(app, 0))).toEqual({ status: 409, error: 'conflict' })
    expect(await counter(app)).toBe(2_099_999_999)
    expect(await auditFor('build_number.taken', `${app}/ios`)).toEqual([])
  })

  it('refuses when a registered build is already at the limit', async () => {
    const app = freshApp()
    await register(registerBody(app, { binaryVersion: '1.0.0/2099999999' }))
    expect((await take(app, 0)).status).toBe(409)
    expect(await counter(app)).toBeNull()
  })

  it('refuses a bad body: 400', async () => {
    const app = freshApp()
    for (const body of [
      { appId: app, platform: 'ios', floor: -1 },
      { appId: app, platform: 'ios', floor: 1.5 },
      { appId: app, platform: 'ios', floor: 2_100_000_000 },
      { appId: app, platform: 'web', floor: 1 },
      { appId: app, platform: 'ios' },
      { appId: app, platform: 'ios', floor: 1, raise: 'yes' },
    ]) {
      expect((await dash('POST', '/v1/dash/build-numbers', body)).status, JSON.stringify(body)).toBe(400)
    }
    expect(await counter(app)).toBeNull()
  })

  it('writes build_number.taken with the actor, the floor and the number', async () => {
    const app = freshApp()
    await numberOf(await take(app, 9))
    expect(await auditFor('build_number.taken', `${app}/ios`)).toEqual([
      {
        actor: 'admin-token',
        action: 'build_number.taken',
        target: `${app}/ios`,
        detail: { floor: 9, buildNumber: 10 },
      },
    ])
  })
})
