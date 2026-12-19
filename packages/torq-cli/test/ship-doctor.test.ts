import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hasShipStore, shipDoctorLines, type ShipDoctorDeps } from '../src/ship/doctor'
import { writeStore } from '../src/ship/store'
import { makeContext } from './helpers'

let work: string
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'torq-ship-doctor-'))
})
afterAll(() => rm(work, { recursive: true, force: true }))

const profile = (bundleId: string): Buffer =>
  Buffer.from(`<?xml version="1.0"?>
<plist version="1.0"><dict>
<key>Name</key><string>p</string><key>UUID</key><string>u-${bundleId}</string>
<key>TeamIdentifier</key><array><string>TEAM123456</string></array>
<key>ExpirationDate</key><date>2099-01-01T00:00:00Z</date>
<key>Entitlements</key><dict><key>application-identifier</key><string>TEAM123456.${bundleId}</string></dict>
</dict></plist>`)

const targetsJson = JSON.stringify([
  {
    target: 'App',
    buildSettings: {
      TARGET_NAME: 'App',
      PRODUCT_BUNDLE_IDENTIFIER: 'com.example.app',
      PRODUCT_TYPE: 'com.apple.product-type.application',
      PROJECT_FILE_PATH: '/x/ios/App.xcodeproj',
    },
  },
  {
    target: 'Ext',
    buildSettings: {
      TARGET_NAME: 'Ext',
      PRODUCT_BUNDLE_IDENTIFIER: 'com.example.app.ext',
      PRODUCT_TYPE: 'com.apple.product-type.app-extension',
      PROJECT_FILE_PATH: '/x/ios/App.xcodeproj',
    },
  },
])

interface Calls {
  appExists: string[]
  canRelease: string[]
  tool: number
}

function fakeDeps(
  calls: Calls,
  over: {
    appExists?: (id: string) => Promise<string | null>
    canRelease?: () => Promise<void>
    timeoutMs?: number
  } = {},
): ShipDoctorDeps {
  return {
    tool: async () => {
      calls.tool++
      return { code: 0, stdout: targetsJson, stderr: '' }
    },
    numbers: {
      expoConfig: async () => ({
        version: '1.0.0',
        ios: { bundleIdentifier: 'com.example.app' },
        android: { package: 'com.example.app' },
      }),
      xcodeSettings: async () => null,
    },
    sleep: async () => {},
    connectApple: (async () => ({
      client: {
        appExists: async (id: string) => {
          calls.appExists.push(id)
          return over.appExists ? over.appExists(id) : '1'
        },
      },
    })) as never,
    connectPlay: (async () => ({
      token: 't',
      client: {
        canRelease: async (_token: string, name: string) => {
          calls.canRelease.push(name)
          await over.canRelease?.()
        },
      },
    })) as never,
    timeoutMs: over.timeoutMs ?? 10_000,
  }
}

async function project(options: { xcode?: boolean; profiles?: string[]; expires?: string } = {}): Promise<string> {
  const root = await mkdtemp(join(work, 'app-'))
  await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { expo: '*', 'react-native': '*' } }))
  if (options.xcode) {
    await mkdir(join(root, 'ios', 'App.xcworkspace'), { recursive: true })
  }
  await writeStore(root, 'ios', {
    'asc-upload.json': JSON.stringify({ keyId: 'K', issuerId: 'I', privateKey: 'x' }),
    'distribution.p12': 'p12',
    'distribution.json': JSON.stringify({ team: 'TEAM123456', expires: options.expires ?? '2099-01-01T00:00:00Z' }),
    ...Object.fromEntries((options.profiles ?? []).map((id) => [`profiles/${id}.mobileprovision`, profile(id)])),
  })
  await writeStore(root, 'android', {
    'play.json': JSON.stringify({ client_email: 'a@b', private_key: 'x', private_key_id: 'k' }),
    'upload.json': JSON.stringify({ alias: 'upload', sha256: 'ab', expires: '2099-01-01T00:00:00Z' }),
    'upload.jks': 'jks',
  })
  return root
}

const run = (root: string, deps: ShipDoctorDeps, env: Record<string, string | undefined> = {}) =>
  shipDoctorLines(makeContext(root, env).ctx, root, { framework: 'react-native', expo: true }, deps)

describe('shipDoctorLines', () => {
  test('says nothing about a store that is complete, and asks both stores', async () => {
    const root = await project({ xcode: true, profiles: ['com.example.app', 'com.example.app.ext'] })
    const calls: Calls = { appExists: [], canRelease: [], tool: 0 }
    expect(await run(root, fakeDeps(calls))).toEqual([])
    expect(calls).toEqual({ appExists: ['com.example.app'], canRelease: ['com.example.app'], tool: 1 })
  })

  test('warns about a target without a profile, a certificate near its expiry and a missing app', async () => {
    const soon = new Date(Date.now() + 5 * 86_400_000).toISOString()
    const root = await project({ xcode: true, profiles: ['com.example.app'], expires: soon })
    const calls: Calls = { appExists: [], canRelease: [], tool: 0 }
    const lines = await run(root, fakeDeps(calls, { appExists: async () => null }))
    expect(lines.every((line) => line.startsWith('warning: ship: '))).toBe(true)
    const text = lines.join('\n')
    expect(text).toContain('no provisioning profile is stored for com.example.app.ext (target Ext)')
    expect(text).toContain('expires on')
    expect(text).toContain('App Store Connect has no app with bundle id com.example.app')
  })

  test('without an Xcode project it does not read the targets', async () => {
    const root = await project({ profiles: ['com.example.app'] })
    const calls: Calls = { appExists: [], canRelease: [], tool: 0 }
    expect(await run(root, fakeDeps(calls))).toEqual([])
    expect(calls.tool).toBe(0)
  })

  test('a store that refuses is a warning, and a call that does not answer in time is too', async () => {
    const root = await project({ profiles: ['com.example.app'] })
    const calls: Calls = { appExists: [], canRelease: [], tool: 0 }
    const lines = await run(
      root,
      fakeDeps(calls, {
        appExists: () => new Promise<never>(() => {}),
        canRelease: async () => {
          throw new Error('the account may not release')
        },
        timeoutMs: 20,
      }),
    )
    const text = lines.join('\n')
    expect(text).toContain('App Store Connect could not be checked: no answer from the store after 0.02 seconds')
    expect(text).toContain('Google Play could not be checked: the account may not release')
  })

  test('names the credentials a platform lacks', async () => {
    const root = await mkdtemp(join(work, 'bare-'))
    await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }))
    await writeStore(root, 'android', {
      'upload.json': JSON.stringify({ alias: 'a', expires: '2099-01-01T00:00:00Z' }),
    })
    const calls: Calls = { appExists: [], canRelease: [], tool: 0 }
    const text = (await run(root, fakeDeps(calls))).join('\n')
    expect(text).toContain('no ios credentials are stored')
    expect(text).toContain('no Google Play key is stored for android')
    expect(calls.appExists).toEqual([])
  })
})

describe('hasShipStore', () => {
  test('is true for a store folder or a TORQ_STORE_* variable, and false otherwise', async () => {
    const root = await mkdtemp(join(work, 'none-'))
    expect(hasShipStore(root, {})).toBe(false)
    expect(hasShipStore(root, { TORQ_STORE_IOS: 'x' })).toBe(true)
    await mkdir(join(root, '.torq', 'store'), { recursive: true })
    expect(hasShipStore(root, {})).toBe(true)
  })
})
