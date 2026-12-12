import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { diffSources, ENGINE, FINGERPRINT_VERSION, fingerprint, type Platform } from '../src'
import { commitAll, makeRepo, removeAll, stubReactNativeCli, write } from './repo.mjs'

// Each test fingerprints whole projects, several times, with git and the React Native CLI as child processes. On a
// busy CI runner one takes longer than Bun's 5 seconds, and a timeout kills those processes under the next test.
setDefaultTimeout(60_000)

afterAll(removeAll)

type Name = Parameters<typeof makeRepo>[0]

async function both(root: string, salt?: string): Promise<Record<Platform, string>> {
  const [ios, android] = await Promise.all([
    fingerprint({ root, platform: 'ios', salt }),
    fingerprint({ root, platform: 'android', salt }),
  ])
  return { ios: ios.frameworkId, android: android.frameworkId }
}

function edit(root: string, path: string, change: (text: string) => string): void {
  const file = join(root, path)
  writeFileSync(file, change(readFileSync(file, 'utf8')))
}

const PBX = 'ios/HelloWorld.xcodeproj/project.pbxproj'
const PLIST = 'ios/HelloWorld/Info.plist'
const MANIFEST = 'android/app/src/main/AndroidManifest.xml'
const GRADLE = 'android/app/build.gradle'

/** A change to a fresh checkout, and which platforms' fingerprints it moves (spikes 3 and 4). */
interface Case {
  name: string
  fixture: Name
  change: (root: string) => void | Promise<void>
  moves: Platform[]
  /** Commit the change, as a developer does; false leaves it untracked or modified, as a build machine does. */
  commit?: boolean
}

const none: Platform[] = []
const both2: Platform[] = ['ios', 'android']

const cases: Case[] = [
  { name: 'run again', fixture: 'bare-088', change: () => {}, moves: none },
  {
    name: 'version and build numbers bumped',
    fixture: 'bare-088',
    change: (root) => {
      edit(root, PBX, (t) => t.replace(/MARKETING_VERSION = 1.0;/g, 'MARKETING_VERSION = 2.4.0;'))
      edit(root, PBX, (t) => t.replace(/CURRENT_PROJECT_VERSION = 1;/g, 'CURRENT_PROJECT_VERSION = 88;'))
      edit(root, GRADLE, (t) =>
        t.replace('versionCode 1', 'versionCode 88').replace('versionName "1.0"', 'versionName "2.4.0"'),
      )
    },
    moves: none,
  },
  {
    name: 'JavaScript file edited',
    fixture: 'bare-088',
    change: (root) => write(root, 'App.tsx', 'export default function App() { return null }\n'),
    moves: none,
  },
  {
    name: 'JavaScript-only dependency added',
    fixture: 'bare-088',
    change: (root) =>
      edit(root, 'package.json', (t) => t.replace('"dependencies": {', '"dependencies": {\n    "lodash": "4.17.21",')),
    moves: none,
  },
  {
    name: 'local.properties, .xcworkspace and .idea created',
    fixture: 'bare-088',
    change: (root) => {
      write(root, 'android/local.properties', 'sdk.dir=/x\n')
      write(root, 'ios/HelloWorld.xcworkspace/contents.xcworkspacedata', '<x/>\n')
      write(root, 'android/.idea/workspace.xml', '<x/>\n')
    },
    moves: none,
    commit: true,
  },
  {
    name: 'Podfile.lock created',
    fixture: 'bare-089',
    change: (root) => write(root, 'ios/Podfile.lock', 'PODS:\n  - React (0.89.0)\n\nCOCOAPODS: 1.16.2\n'),
    moves: ['ios'],
    commit: true,
  },
  {
    name: 'google-services.json added, untracked',
    fixture: 'bare-088',
    change: (root) => write(root, 'android/app/google-services.json', '{}\n'),
    moves: none,
    commit: false,
  },
  {
    name: 'GoogleService-Info.plist added, untracked',
    fixture: 'bare-088',
    change: (root) => write(root, 'ios/HelloWorld/GoogleService-Info.plist', '<plist/>\n'),
    moves: none,
    commit: false,
  },
  {
    name: 'a keystore added, untracked',
    fixture: 'bare-088',
    change: (root) => write(root, 'android/app/release.keystore', 'k\n'),
    moves: none,
    commit: false,
  },
  {
    name: 'a git-ignored file added to ios and android',
    fixture: 'bare-088',
    change: (root) => {
      write(root, '.gitignore', `${readFileSync(join(root, '.gitignore'), 'utf8')}\nsecrets/\n`)
      write(root, 'android/secrets/a.json', '{}\n')
      write(root, 'ios/secrets/a.json', '{}\n')
    },
    moves: none,
    commit: false,
  },
  {
    name: 'xcuserdata added, untracked',
    fixture: 'bare-088',
    change: (root) => write(root, 'ios/HelloWorld.xcodeproj/xcuserdata/ci.xcuserdatad/a.plist', 'x\n'),
    moves: none,
    commit: false,
  },
  {
    name: '.xcode.env.local added',
    fixture: 'bare-088',
    change: (root) => write(root, 'ios/.xcode.env.local', 'export NODE_BINARY=/x\n'),
    moves: none,
    commit: false,
  },
  {
    name: 'DEVELOPMENT_TEAM and signing settings added to project.pbxproj',
    fixture: 'bare-088',
    change: (root) =>
      edit(root, PBX, (t) =>
        t.replace(
          /(\t+)("CODE_SIGN_IDENTITY\[sdk=iphoneos\*\]" = "iPhone Developer";)/g,
          '$1$2\n$1DEVELOPMENT_TEAM = ABCDE12345;\n$1CODE_SIGN_STYLE = Manual;\n$1PROVISIONING_PROFILE_SPECIFIER = "match AppStore x";',
        ),
      ),
    moves: none,
  },
  {
    name: 'Podfile.lock COCOAPODS version changed',
    fixture: 'bare-088',
    change: (root) => edit(root, 'ios/Podfile.lock', (t) => t.replace(/COCOAPODS: [\d.]+/, 'COCOAPODS: 1.99.0')),
    moves: none,
  },
  {
    name: 'Info.plist versions as literals',
    fixture: 'bare-088',
    change: (root) =>
      edit(root, PLIST, (t) => t.replace('$(MARKETING_VERSION)', '2.3.4').replace('$(CURRENT_PROJECT_VERSION)', '57')),
    moves: none,
  },
  {
    name: 'Torq dictionary added to Info.plist',
    fixture: 'bare-088',
    change: (root) =>
      edit(root, PLIST, (t) =>
        t.replace(
          '<dict>\n',
          '<dict>\n\t<key>Torq</key>\n\t<dict>\n\t\t<key>MinStatementSeq</key>\n\t\t<integer>812</integer>\n\t\t<key>PublicKeys</key>\n\t\t<array>\n\t\t\t<string>a:b</string>\n\t\t</array>\n\t</dict>\n',
        ),
      ),
    moves: none,
  },
  {
    name: 'dev.torq meta-data added to AndroidManifest.xml',
    fixture: 'bare-088',
    change: (root) =>
      edit(root, MANIFEST, (t) =>
        t.replace(
          /(<application[^>]*>)/,
          '$1\n      <meta-data android:name="dev.torq.minStatementSeq" android:value="812"/>',
        ),
      ),
    moves: none,
  },
  {
    name: 'postinstall script added to package.json',
    fixture: 'bare-088',
    change: (root) =>
      edit(root, 'package.json', (t) =>
        t.replace('"test": "jest"', '"test": "jest",\n    "postinstall": "node scripts/patch.js"'),
      ),
    moves: both2,
  },
  {
    name: 'a line added to AppDelegate.swift',
    fixture: 'bare-088',
    change: (root) => edit(root, 'ios/HelloWorld/AppDelegate.swift', (t) => `${t}// change\n`),
    moves: ['ios'],
  },
  {
    name: 'a line added to MainApplication.kt',
    fixture: 'bare-089',
    change: (root) =>
      edit(root, 'android/app/src/main/java/com/helloworld/MainApplication.kt', (t) => `${t}// change\n`),
    moves: ['android'],
  },
  {
    name: 'Expo: versions, build numbers and name changed',
    fixture: 'expo-58-cng',
    change: (root) =>
      edit(root, 'app.json', (t) =>
        t
          .replace('"version": "1.0.0"', '"version": "2.0.0"')
          .replace('"buildNumber": "1"', '"buildNumber": "9"')
          .replace('"versionCode": 1', '"versionCode": 9')
          .replace('"name": "expo-58-cng"', '"name": "Renamed"'),
      ),
    moves: none,
  },
  {
    name: 'Expo: ios.infoPlist key added',
    fixture: 'expo-58-cng',
    change: (root) =>
      edit(root, 'app.json', (t) =>
        t.replace('"buildNumber": "1"', '"buildNumber": "1", "infoPlist": { "NSFoo": "bar" }'),
      ),
    moves: ['ios'],
  },
  {
    name: 'Expo: android.permissions added',
    fixture: 'expo-59-cng',
    change: (root) =>
      edit(root, 'app.json', (t) => t.replace('"versionCode": 1', '"versionCode": 1, "permissions": ["CAMERA"]')),
    moves: ['android'],
  },
  {
    name: 'Expo: generated ios and android present and git-ignored',
    fixture: 'expo-58-cng',
    change: (root) => {
      write(root, 'ios/Podfile', 'target "x" do\nend\n')
      write(root, 'ios/x/AppDelegate.swift', 'import UIKit\n')
      write(root, 'android/build.gradle', '// generated\n')
    },
    moves: none,
    commit: false,
  },
  {
    name: 'Expo: a native change in a committed ios folder',
    fixture: 'expo-59-bare',
    change: (root) => edit(root, 'ios/Podfile', (t) => `${t}# change\n`),
    moves: ['ios'],
  },
  {
    name: 'Expo bare: version numbers bumped',
    fixture: 'expo-59-bare',
    change: (root) => {
      edit(root, 'ios/HelloWorld.xcodeproj/project.pbxproj', (t) =>
        t.replace(/MARKETING_VERSION = [^;]+;/g, 'MARKETING_VERSION = 9.9;'),
      )
      edit(root, GRADLE, (t) =>
        t.replace(/versionCode \d+/, 'versionCode 99').replace(/versionName "[^"]*"/, 'versionName "9.9"'),
      )
    },
    moves: none,
  },
]

describe('what moves the fingerprint', () => {
  for (const item of cases) {
    test(item.name, async () => {
      const root = makeRepo(item.fixture)
      const before = await both(root)
      await item.change(root)
      if (item.commit !== false) commitAll(root)
      const after = await both(root)
      for (const platform of ['ios', 'android'] as const) {
        const moved = after[platform] !== before[platform]
        expect({ platform, moved }).toEqual({ platform, moved: item.moves.includes(platform) })
      }
    })
  }

  test('a fingerprint is 64 hex characters and its sources hold hashes, never contents', async () => {
    const root = makeRepo('expo-59-bare')
    const result = await fingerprint({ root, platform: 'ios' })
    expect(result.frameworkId).toMatch(/^[0-9a-f]{64}$/)
    expect(result.engine).toBe(ENGINE)
    expect(result.sources.length).toBeGreaterThan(3)
    for (const source of result.sources) {
      expect(Object.keys(source).sort()).toEqual(['hash', 'id', 'type'])
      expect(source.hash).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(result.sources.some((source) => source.id === 'torqEngine')).toBe(true)
  })

  test('the native salt moves both platforms, and an empty one moves nothing', async () => {
    const root = makeRepo('bare-088')
    const plain = await both(root)
    expect(await both(root, '')).toEqual(plain)
    const salted = await both(root, 'gradle-range-2')
    expect(salted.ios).not.toBe(plain.ios)
    expect(salted.android).not.toBe(plain.android)
    expect(await both(root, 'gradle-range-3')).not.toEqual(salted)
  })

  test('the same project in another folder has the same fingerprint', async () => {
    const root = makeRepo('bare-088')
    const copy = makeRepo('bare-088')
    expect(await both(copy)).toEqual(await both(root))
    for (const name of ['expo-58-cng', 'expo-59-bare'] as const) {
      expect(await both(makeRepo(name))).toEqual(await both(makeRepo(name)))
    }
  })

  test('a copied tree, with its git folder, has the fingerprint of the tree it came from', async () => {
    const root = makeRepo('bare-088')
    const copy = makeRepo('bare-088', { commit: false })
    rmSync(copy, { recursive: true })
    cpSync(root, copy, { recursive: true, verbatimSymlinks: true })
    stubReactNativeCli(copy)
    expect(await both(copy)).toEqual(await both(root))
  })

  test('without git every file under ios and android counts', async () => {
    const root = makeRepo('bare-088')
    const withGit = await both(root)
    write(root, 'android/app/google-services.json', '{}\n')
    expect((await both(root)).android).toBe(withGit.android)
    rmSync(join(root, '.git'), { recursive: true })
    expect(existsSync(join(root, '.git'))).toBe(false)
    const withoutGit = await both(root)
    expect(withoutGit.android).not.toBe(withGit.android)
    expect(withoutGit.ios).toBe(withGit.ios)
  })

  test('a file name with glob characters is ignored as written', async () => {
    const root = makeRepo('bare-088')
    const before = await both(root)
    write(root, 'ios/HelloWorld/Secret [dev] (1).plist', '<plist/>\n')
    write(root, 'android/app/{prod}.json', '{}\n')
    expect(await both(root)).toEqual(before)
  })
})

describe('packages outside the registry and native packages', () => {
  const fakePackage = (root: string, name = 'fake-native', version = '1.0.0') =>
    write(root, `node_modules/${name}/package.json`, JSON.stringify({ name, version }))
  const dependency = (root: string, folder: string) => ({
    'fake-native': {
      root: join(root, folder),
      name: 'fake-native',
      platforms: {
        ios: { podspecPath: `${join(root, folder)}/FakeNative.podspec` },
        android: { sourceDir: `${join(root, folder)}/android` },
      },
    },
  })

  test('a native dependency moves both platforms, and removing it restores the fingerprint', async () => {
    const root = makeRepo('bare-088')
    const base = await both(root)
    fakePackage(root)
    stubReactNativeCli(root, dependency(root, 'node_modules/fake-native'))
    const added = await both(root)
    expect(added.ios).not.toBe(base.ios)
    expect(added.android).not.toBe(base.android)
    stubReactNativeCli(root)
    expect(await both(root)).toEqual(base)
  })

  test('a registry package counts by name and version, not by its files', async () => {
    const root = makeRepo('bare-088')
    fakePackage(root)
    write(root, 'node_modules/fake-native/index.js', 'one\n')
    stubReactNativeCli(root, dependency(root, 'node_modules/fake-native'))
    const before = await both(root)
    write(root, 'node_modules/fake-native/index.js', 'two\n')
    expect(await both(root)).toEqual(before)
    fakePackage(root, 'fake-native', '1.0.1')
    expect((await both(root)).ios).not.toBe(before.ios)
  })

  const lock = (resolved: string) =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'HelloWorld' },
        'node_modules/fake-native': {
          version: '1.0.0',
          resolved,
          integrity: resolved.endsWith('.tgz') ? 'sha512-aaa' : undefined,
        },
      },
    })

  test('a git dependency whose commit changes moves the fingerprint', async () => {
    const root = makeRepo('bare-088')
    fakePackage(root)
    stubReactNativeCli(root, dependency(root, 'node_modules/fake-native'))
    write(
      root,
      'package-lock.json',
      lock('git+ssh://git@github.com/example/fake-native.git#1111111111111111111111111111111111111111'),
    )
    commitAll(root)
    const firstSources = (await fingerprint({ root, platform: 'ios' })).sources
    const first = await both(root)
    expect(await both(root)).toEqual(first)
    write(
      root,
      'package-lock.json',
      lock('git+ssh://git@github.com/example/fake-native.git#2222222222222222222222222222222222222222'),
    )
    commitAll(root)
    const second = await both(root)
    expect(second.ios).not.toBe(first.ios)
    expect(second.android).not.toBe(first.android)
    const diff = diffSources(firstSources, (await fingerprint({ root, platform: 'ios' })).sources)
    expect(diff.map((item) => (item.op === 'changed' ? item.after.id : item.source.id))).toEqual([
      'torqLockEntry:fake-native',
    ])
  })

  test('a tarball dependency moves with its URL and integrity hash', async () => {
    const root = makeRepo('bare-088')
    fakePackage(root)
    stubReactNativeCli(root, dependency(root, 'node_modules/fake-native'))
    write(root, 'package-lock.json', lock('https://example.com/builds/fake-native-1.0.0.tgz'))
    commitAll(root)
    const first = await both(root)
    write(root, 'package-lock.json', lock('https://example.com/builds/fake-native-1.0.0-b.tgz'))
    commitAll(root)
    expect((await both(root)).ios).not.toBe(first.ios)
  })

  test('a registry tarball in the lockfile adds nothing', async () => {
    const root = makeRepo('bare-088')
    fakePackage(root)
    stubReactNativeCli(root, dependency(root, 'node_modules/fake-native'))
    write(root, 'package-lock.json', lock('https://registry.npmjs.org/fake-native/-/fake-native-1.0.0.tgz'))
    commitAll(root)
    const first = await both(root)
    write(root, 'package-lock.json', lock('https://registry.npmjs.org/fake-native/-/fake-native-1.0.0.tgz?x=1'))
    commitAll(root)
    expect(await both(root)).toEqual(first)
    const sources = (await fingerprint({ root, platform: 'ios' })).sources
    expect(sources.some((source) => source.id.startsWith('torqLockEntry:'))).toBe(false)
  })

  test('a git dependency that is not autolinked does not move the fingerprint', async () => {
    const root = makeRepo('bare-088')
    fakePackage(root)
    write(
      root,
      'package-lock.json',
      lock('git+ssh://git@github.com/example/fake-native.git#1111111111111111111111111111111111111111'),
    )
    commitAll(root)
    const first = await both(root)
    write(
      root,
      'package-lock.json',
      lock('git+ssh://git@github.com/example/fake-native.git#2222222222222222222222222222222222222222'),
    )
    commitAll(root)
    expect(await both(root)).toEqual(first)
  })

  test('a workspace native package is hashed by folder', async () => {
    const root = makeRepo('bare-088')
    write(root, 'packages/native-lib/package.json', JSON.stringify({ name: 'fake-native', version: '1.0.0' }))
    write(root, 'packages/native-lib/ios/Lib.m', '// one\n')
    write(root, 'packages/native-lib/src/index.js', '// js\n')
    stubReactNativeCli(root, dependency(root, 'packages/native-lib'))
    commitAll(root)
    const before = await both(root)
    write(root, 'packages/native-lib/ios/Lib.m', '// two\n')
    const native = await both(root)
    expect(native.ios).not.toBe(before.ios)
    expect(native.android).not.toBe(before.android)
    write(root, 'packages/native-lib/src/index.js', '// js changed\n')
    expect((await both(root)).ios).not.toBe(native.ios)
  })
})

describe('what the fingerprint checks', () => {
  test('without an autolinking source it throws, naming the command to run', async () => {
    const root = makeRepo('bare-088', { autolinking: null })
    const failure = await fingerprint({ root, platform: 'ios' }).then(
      () => null,
      (error: unknown) => error as Error,
    )
    expect(failure).not.toBeNull()
    expect(failure?.message).toContain('rncoreAutolinkingConfig')
    expect(failure?.message).toContain('npx react-native config')
  })

  test('without the react-native package it throws', async () => {
    const root = makeRepo('bare-088')
    rmSync(join(root, 'node_modules/react-native'))
    const failure = await fingerprint({ root, platform: 'android' }).catch((error: unknown) => error as Error)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toContain('the react-native package')
  })

  test('with Expo it asks for the Expo autolinking result of the platform', async () => {
    const root = makeRepo('expo-59-cng')
    const ios = await fingerprint({ root, platform: 'ios' })
    expect(ios.sources.some((source) => source.id === 'expoAutolinkingConfig:ios')).toBe(true)
    expect(ios.sources.some((source) => source.id === 'expoAutolinkingConfig:android')).toBe(false)
  })

  test('ENGINE is expo-fingerprint@0.22.0+torq1 and names the installed library', () => {
    expect(ENGINE).toBe('expo-fingerprint@0.22.0+torq1')
    const installed = JSON.parse(readFileSync(require.resolve('@expo/fingerprint/package.json'), 'utf8')) as {
      version: string
    }
    expect(installed.version).toBe(FINGERPRINT_VERSION)
  })
})

describe('what differs between two fingerprints', () => {
  test('a second Android flavor changes nothing but the android folder', async () => {
    const root = makeRepo('bare-088')
    const before = {
      ios: await fingerprint({ root, platform: 'ios' }),
      android: await fingerprint({ root, platform: 'android' }),
    }
    write(
      root,
      'android/app/src/staging/res/values/strings.xml',
      '<resources><string name="app_name">Staging</string></resources>\n',
    )
    edit(root, GRADLE, (t) =>
      t.replace(
        'android {',
        'android {\n    flavorDimensions "env"\n    productFlavors { staging { dimension "env" } }',
      ),
    )
    commitAll(root)
    const ios = await fingerprint({ root, platform: 'ios' })
    const android = await fingerprint({ root, platform: 'android' })
    expect(ios.frameworkId).toBe(before.ios.frameworkId)
    expect(diffSources(before.android.sources, android.sources)).toEqual([
      expect.objectContaining({ op: 'changed', before: expect.objectContaining({ id: 'android' }) }),
    ])
  })

  test('a second iOS app target changes nothing but the ios folder', async () => {
    const root = makeRepo('bare-088')
    const before = {
      ios: await fingerprint({ root, platform: 'ios' }),
      android: await fingerprint({ root, platform: 'android' }),
    }
    write(root, 'ios/HelloWorldTV/Info.plist', '<plist version="1.0"><dict/></plist>\n')
    write(root, 'ios/HelloWorldTV/AppDelegate.swift', 'import UIKit\n')
    commitAll(root)
    const android = await fingerprint({ root, platform: 'android' })
    const ios = await fingerprint({ root, platform: 'ios' })
    expect(android.frameworkId).toBe(before.android.frameworkId)
    expect(diffSources(before.ios.sources, ios.sources)).toEqual([
      expect.objectContaining({ op: 'changed', before: expect.objectContaining({ id: 'ios' }) }),
    ])
  })

  test('a changed source is named by its id', async () => {
    const root = makeRepo('expo-59-cng')
    const before = await fingerprint({ root, platform: 'ios' })
    edit(root, 'app.json', (t) => t.replace('"plugins": []', '"plugins": [], "scheme": "myapp"'))
    commitAll(root)
    const after = await fingerprint({ root, platform: 'ios' })
    expect(
      diffSources(before.sources, after.sources).map((item) =>
        item.op === 'changed' ? item.after.id : item.source.id,
      ),
    ).toEqual(['expoConfig'])
  })
})
