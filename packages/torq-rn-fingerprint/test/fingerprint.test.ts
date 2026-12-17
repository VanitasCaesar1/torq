import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { diffSources, ENGINE, FINGERPRINT_VERSION, fingerprint, type Platform } from '../src'
import { packagesIn } from '../src/options'
import { commitAll, git, makeRepo, removeAll, stubReactNativeCli, write } from './repo.mjs'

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

describe('where a package lives', () => {
  test('packagesIn names the package after the last node_modules folder', () => {
    expect(
      [
        ...packagesIn([
          'node_modules/a/package.json',
          'node_modules/@s/b/package.json',
          'node_modules/.pnpm/c@1.0.0/node_modules/c/package.json',
          'node_modules/.pnpm/@s+d@1.0.0/node_modules/@s/d/package.json',
          'node_modules/.bun/e@1.0.0/node_modules/e/package.json',
          'node_modules/f/node_modules/g/package.json',
          'ios',
        ]),
      ].sort(),
    ).toEqual(['@s/b', '@s/d', 'a', 'c', 'e', 'g'])
  })

  /** A native package for both platforms, in the isolated layout of pnpm and Bun, and the lockfile that names its source. */
  async function isolated(lockfile: string, lock: (commit: string) => string): Promise<void> {
    const root = makeRepo('bare-088')
    const folder = 'node_modules/.pnpm/fake-native@1.0.0/node_modules/fake-native'
    write(root, `${folder}/package.json`, JSON.stringify({ name: 'fake-native', version: '1.0.0' }))
    stubReactNativeCli(root, {
      'fake-native': {
        root: join(root, folder),
        name: 'fake-native',
        platforms: { ios: { podspecPath: 'x' }, android: { sourceDir: 'y' } },
      },
    })
    write(root, lockfile, lock('1'.repeat(40)))
    commitAll(root)
    const first = await both(root)
    write(root, lockfile, lock('2'.repeat(40)))
    commitAll(root)
    const second = await both(root)
    expect(second.ios).not.toBe(first.ios)
    expect(second.android).not.toBe(first.android)
  }

  test('a git dependency in a pnpm isolated install moves the fingerprint with its commit (package-lock.json)', () =>
    isolated('package-lock.json', (commit) =>
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/fake-native': { version: '1.0.0', resolved: `git+ssh://git@github.com/e/f.git#${commit}` },
        },
      }),
    ))

  test('a git dependency moves the fingerprint with its commit (pnpm-lock.yaml)', () =>
    isolated(
      'pnpm-lock.yaml',
      (commit) => `lockfileVersion: '9.0'

packages:

  fake-native@https://codeload.github.com/e/f/tar.gz/${commit}:
    resolution: {tarball: https://codeload.github.com/e/f/tar.gz/${commit}}
    version: 1.0.0
`,
    ))

  test('a git dependency moves the fingerprint with its commit (bun.lock)', () =>
    isolated(
      'bun.lock',
      (commit) => `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "app" } },
  "packages": {
    "fake-native": ["fake-native@github:e/f#${commit}", {}, "e-f-${commit.slice(0, 7)}"],
  }
}
`,
    ))

  test('a nested git dependency moves the fingerprint with its commit (bun.lock)', async () => {
    const root = makeRepo('bare-088')
    const folder = 'node_modules/outer/node_modules/fake-native'
    write(root, `${folder}/package.json`, JSON.stringify({ name: 'fake-native', version: '1.0.0' }))
    stubReactNativeCli(root, {
      'fake-native': {
        root: join(root, folder),
        name: 'fake-native',
        platforms: { ios: { podspecPath: 'x' }, android: { sourceDir: 'y' } },
      },
    })
    const lock = (commit: string) => `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "app" } },
  "packages": {
    "outer/fake-native": ["fake-native@github:e/f#${commit}", {}, "e-f-${commit.slice(0, 7)}"],
  }
}
`
    write(root, 'bun.lock', lock('1'.repeat(40)))
    commitAll(root)
    const first = await both(root)
    write(root, 'bun.lock', lock('2'.repeat(40)))
    commitAll(root)
    expect((await both(root)).ios).not.toBe(first.ios)
  })

  test('an aliased git dependency moves the fingerprint with its commit (bun.lock)', async () => {
    const root = makeRepo('bare-088')
    // The folder is named by the alias, the package's own name (in the id) is another.
    write(root, 'node_modules/alias-name/package.json', JSON.stringify({ name: 'real-name', version: '1.0.0' }))
    stubReactNativeCli(root, {
      'alias-name': {
        root: join(root, 'node_modules/alias-name'),
        name: 'alias-name',
        platforms: { ios: { podspecPath: 'x' }, android: { sourceDir: 'y' } },
      },
    })
    const lock = (commit: string) => `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "app" } },
  "packages": {
    "alias-name": ["real-name@github:e/f#${commit}", {}, "e-f-${commit.slice(0, 7)}"],
  }
}
`
    write(root, 'bun.lock', lock('1'.repeat(40)))
    commitAll(root)
    const first = await both(root)
    write(root, 'bun.lock', lock('2'.repeat(40)))
    commitAll(root)
    const second = await both(root)
    expect(second.ios).not.toBe(first.ios)
    expect(second.android).not.toBe(first.android)
  })

  test('a top-level and a nested copy of a git package both count (bun.lock)', async () => {
    const root = makeRepo('bare-088')
    write(root, 'node_modules/fake-native/package.json', JSON.stringify({ name: 'fake-native', version: '1.0.0' }))
    stubReactNativeCli(root, {
      'fake-native': {
        root: join(root, 'node_modules/fake-native'),
        name: 'fake-native',
        platforms: { ios: { podspecPath: 'x' }, android: { sourceDir: 'y' } },
      },
    })
    // Bun sorts its keys, so the nested copy is written last.
    const lock = (top: string) => `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "app" } },
  "packages": {
    "fake-native": ["fake-native@github:e/f#${top}", {}, "e-f-${top.slice(0, 7)}"],
    "outer/fake-native": ["fake-native@github:e/f#${'2'.repeat(40)}", {}, "e-f-2222222"],
  }
}
`
    write(root, 'bun.lock', lock('1'.repeat(40)))
    commitAll(root)
    const first = await both(root)
    write(root, 'bun.lock', lock('3'.repeat(40)))
    commitAll(root)
    expect((await both(root)).ios).not.toBe(first.ios)
  })

  test('a package inside another package is named by the inner one', async () => {
    const root = makeRepo('bare-088')
    const folder = 'node_modules/outer/node_modules/fake-native'
    write(root, `${folder}/package.json`, JSON.stringify({ name: 'fake-native', version: '1.0.0' }))
    stubReactNativeCli(root, {
      'fake-native': {
        root: join(root, folder),
        name: 'fake-native',
        platforms: { ios: { podspecPath: 'x' }, android: { sourceDir: 'y' } },
      },
    })
    const lock = (commit: string) =>
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/outer/node_modules/fake-native': {
            version: '1.0.0',
            resolved: `git+ssh://git@github.com/e/f.git#${commit}`,
          },
        },
      })
    write(root, 'package-lock.json', lock('1'.repeat(40)))
    commitAll(root)
    const first = await both(root)
    write(root, 'package-lock.json', lock('2'.repeat(40)))
    commitAll(root)
    expect((await both(root)).ios).not.toBe(first.ios)
  })
})

describe('patches', () => {
  /** An app in `apps/mobile` of a workspace whose root holds the lockfile, as a copy of a fixture app. */
  function workspace(): { app: string; ws: string } {
    const source = makeRepo('bare-088')
    const ws = makeRepo('bare-088', { commit: false })
    rmSync(ws, { recursive: true })
    mkdirSync(ws, { recursive: true })
    const app = join(ws, 'apps/mobile')
    cpSync(source, app, { recursive: true, verbatimSymlinks: true })
    rmSync(join(app, '.git'), { recursive: true })
    stubReactNativeCli(app)
    write(ws, 'yarn.lock', '# yarn lockfile v1\n')
    git(ws, 'init', '-q', '-b', 'main')
    commitAll(ws)
    return { app, ws }
  }

  test('a Yarn patch in .yarn/patches moves both platforms, and its edit moves them again', async () => {
    const root = makeRepo('bare-088')
    const before = await both(root)
    write(root, '.yarn/patches/fake-native-npm-1.0.0-abc.patch', 'one\n')
    commitAll(root)
    const patched = await both(root)
    expect(patched.ios).not.toBe(before.ios)
    expect(patched.android).not.toBe(before.android)
    expect(await both(root)).toEqual(patched)
    write(root, '.yarn/patches/fake-native-npm-1.0.0-abc.patch', 'two\n')
    commitAll(root)
    expect((await both(root)).ios).not.toBe(patched.ios)
  })

  test('a patches folder at the workspace root moves an app in the workspace', async () => {
    const { app, ws } = workspace()
    const before = await both(app)
    write(ws, 'patches/fake-native+1.0.0.patch', 'one\n')
    commitAll(ws)
    const patched = await both(app)
    expect(patched.ios).not.toBe(before.ios)
    expect(patched.android).not.toBe(before.android)
    write(ws, 'patches/fake-native+1.0.0.patch', 'two\n')
    commitAll(ws)
    expect((await both(app)).android).not.toBe(patched.android)
  })

  test('a lockfile above the checkout does not pull in the folders above it', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'torq-fp-stray-'))
    try {
      write(parent, 'package-lock.json', '{"lockfileVersion":3,"packages":{}}')
      const app = join(parent, 'checkout')
      cpSync(makeRepo('bare-088'), app, { recursive: true, verbatimSymlinks: true })
      stubReactNativeCli(app)
      const before = await both(app)
      write(parent, 'patches/stray.patch', 'one\n')
      expect(await both(app)).toEqual(before)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  test('the patches folder of the app is hashed by the library, once', async () => {
    const { app } = workspace()
    write(app, 'patches/fake-native+1.0.0.patch', 'one\n')
    const sources = (await fingerprint({ root: app, platform: 'ios' })).sources
    expect(sources.filter((source) => source.id === 'patches')).toHaveLength(1)
    expect(sources.some((source) => source.id.startsWith('torqPatches:'))).toBe(false)
  })

  test('the same workspace in another folder has the same fingerprint', async () => {
    const one = workspace()
    const two = workspace()
    write(one.ws, 'patches/a.patch', 'x\n')
    write(two.ws, 'patches/a.patch', 'x\n')
    commitAll(one.ws)
    commitAll(two.ws)
    expect(await both(two.app)).toEqual(await both(one.app))
  })

  test('a folder between the app and the workspace root counts too', async () => {
    const { app, ws } = workspace()
    const before = await both(app)
    write(ws, 'apps/patches/a.patch', 'one\n')
    commitAll(ws)
    const sources = (await fingerprint({ root: app, platform: 'ios' })).sources
    expect(sources.some((source) => source.id === 'torqPatches:apps/patches')).toBe(true)
    expect((await both(app)).ios).not.toBe(before.ios)
  })

  test('a file git does not track, and a folder with only .gitkeep, change nothing', async () => {
    const { app, ws } = workspace()
    const before = await both(app)
    write(ws, 'patches/.gitkeep', '')
    commitAll(ws)
    expect(await both(app)).toEqual(before)
    write(ws, 'patches/a.patch', 'one\n')
    commitAll(ws)
    const patched = await both(app)
    write(ws, 'patches/a.patch~', 'editor backup\n')
    write(ws, '.yarn/patches/stray.patch', 'untracked\n')
    expect(await both(app)).toEqual(patched)
  })

  /** A native package for both platforms whose lockfile entry is written by `lock`; changing `identity` moves both ids. */
  async function patchedByLockfile(
    lockfile: string,
    lock: (identity: string) => string,
    extra?: (root: string, identity: string) => void,
  ): Promise<void> {
    const root = makeRepo('bare-088')
    write(root, 'node_modules/fake-native/package.json', JSON.stringify({ name: 'fake-native', version: '1.0.0' }))
    stubReactNativeCli(root, {
      'fake-native': {
        root: join(root, 'node_modules/fake-native'),
        name: 'fake-native',
        platforms: { ios: { podspecPath: 'x' }, android: { sourceDir: 'y' } },
      },
    })
    const set = (identity: string) => {
      write(root, lockfile, lock(identity))
      extra?.(root, identity)
      commitAll(root)
    }
    set('aaaa')
    const first = await both(root)
    expect(await both(root)).toEqual(first)
    set('bbbb')
    const second = await both(root)
    expect(second.ios).not.toBe(first.ios)
    expect(second.android).not.toBe(first.android)
  }

  test('a Yarn patch: resolution moves both platforms with the hash of the patch, wherever the patch is kept', () =>
    patchedByLockfile(
      'yarn.lock',
      (hash) => `__metadata:
  version: 8

"fake-native@patch:fake-native@npm%3A1.0.0#./my-patches/fake-native.patch::version=1.0.0&hash=${hash}&locator=app%40workspace%3A.":
  version: 1.0.0
  resolution: "fake-native@patch:fake-native@npm%3A1.0.0#./my-patches/fake-native.patch::version=1.0.0&hash=${hash}&locator=app%40workspace%3A."
  languageName: node
  linkType: hard
`,
    ))

  test('a pnpm patchedDependencies entry moves both platforms with the hash of the patch', () =>
    patchedByLockfile(
      'pnpm-lock.yaml',
      (hash) => `lockfileVersion: '9.0'

patchedDependencies:
  fake-native@1.0.0:
    hash: ${hash}
    path: custom/fake-native.patch

packages:

  fake-native@1.0.0:
    resolution: {integrity: sha512-x}
`,
    ))

  test('a pnpm 10 patchedDependencies entry on one line moves both platforms with the hash of the patch', () =>
    patchedByLockfile(
      'pnpm-lock.yaml',
      (hash) => `lockfileVersion: '9.0'

patchedDependencies:
  fake-native@1.0.0: ${hash}

packages:

  fake-native@1.0.0:
    resolution: {integrity: sha512-x}
`,
    ))

  test('a pnpm patch_hash in a snapshot key moves both platforms', () =>
    patchedByLockfile(
      'pnpm-lock.yaml',
      (hash) => `lockfileVersion: '9.0'

packages:

  fake-native@1.0.0:
    resolution: {integrity: sha512-x}

snapshots:

  fake-native@1.0.0(patch_hash=${hash}):
    dependencies: {}
`,
    ))

  test('a patch of a peer in a pnpm snapshot key does not move the package that lists the peer', async () => {
    const root = makeRepo('bare-088')
    write(root, 'node_modules/fake-native/package.json', JSON.stringify({ name: 'fake-native', version: '1.0.0' }))
    stubReactNativeCli(root, {
      'fake-native': {
        root: join(root, 'node_modules/fake-native'),
        name: 'fake-native',
        platforms: { ios: { podspecPath: 'x.podspec' }, android: { sourceDir: 'android' } },
      },
    })
    const lock = (peerHash: string, ownHash: string) => `lockfileVersion: '9.0'

packages:

  fake-native@1.0.0:
    resolution: {integrity: sha512-x}

snapshots:

  fake-native@1.0.0(react@18.2.0(patch_hash=${peerHash}))${ownHash ? `(patch_hash=${ownHash})` : ''}:
    dependencies: {}
`
    write(root, 'pnpm-lock.yaml', lock('a'.repeat(8), ''))
    commitAll(root)
    const first = await both(root)
    write(root, 'pnpm-lock.yaml', lock('b'.repeat(8), ''))
    commitAll(root)
    expect(await both(root)).toEqual(first)
    // The package's own patch, listed after the peer's, still counts.
    write(root, 'pnpm-lock.yaml', lock('b'.repeat(8), 'c'.repeat(8)))
    commitAll(root)
    const own = await both(root)
    expect(own.ios).not.toBe(first.ios)
    write(root, 'pnpm-lock.yaml', lock('b'.repeat(8), 'd'.repeat(8)))
    commitAll(root)
    expect((await both(root)).ios).not.toBe(own.ios)
  })

  test('a Bun patchedDependencies entry moves both platforms with the content of the patch file', () =>
    patchedByLockfile(
      'bun.lock',
      () => `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "app" } },
  "patchedDependencies": { "fake-native@1.0.0": "custom/fake-native.patch" },
  "packages": {
    "fake-native": ["fake-native@1.0.0", "", {}, "sha512-x"],
  }
}
`,
      (root, identity) => write(root, 'custom/fake-native.patch', `${identity}\n`),
    ))
})

describe('a package for one platform', () => {
  const dependency = (root: string, name: string, platforms: { ios: boolean; android: boolean }) => ({
    [name]: {
      root: join(root, 'node_modules', name),
      name,
      platforms: {
        ios: platforms.ios ? { podspecPath: `${join(root, 'node_modules', name)}/x.podspec` } : null,
        android: platforms.android ? { sourceDir: `${join(root, 'node_modules', name)}/android` } : null,
      },
    },
  })
  const install = (root: string, name: string, version = '1.0.0') =>
    write(root, `node_modules/${name}/package.json`, JSON.stringify({ name, version }))

  test('an Android-only package moves Android and leaves the iOS fingerprint as it was', async () => {
    const root = makeRepo('bare-088')
    const base = await both(root)
    install(root, 'android-only')
    stubReactNativeCli(root, dependency(root, 'android-only', { ios: false, android: true }))
    const added = await both(root)
    expect(added.android).not.toBe(base.android)
    expect(added.ios).toBe(base.ios)
    install(root, 'android-only', '2.0.0')
    expect((await both(root)).ios).toBe(base.ios)
    expect((await both(root)).android).not.toBe(added.android)
  })

  test('an iOS-only package moves iOS and leaves the Android fingerprint as it was', async () => {
    const root = makeRepo('bare-088')
    const base = await both(root)
    install(root, 'ios-only')
    stubReactNativeCli(root, dependency(root, 'ios-only', { ios: true, android: false }))
    const added = await both(root)
    expect(added.ios).not.toBe(base.ios)
    expect(added.android).toBe(base.android)
  })

  test('the packages of the other platform drop out of a list that has others', async () => {
    const root = makeRepo('bare-088')
    install(root, 'both')
    install(root, 'android-only')
    stubReactNativeCli(root, dependency(root, 'both', { ios: true, android: true }))
    const alone = await both(root)
    stubReactNativeCli(root, {
      ...dependency(root, 'both', { ios: true, android: true }),
      ...dependency(root, 'android-only', { ios: false, android: true }),
    })
    const withOther = await both(root)
    expect(withOther.ios).toBe(alone.ios)
    expect(withOther.android).not.toBe(alone.android)
  })

  test('a git package of the other platform does not move the fingerprint', async () => {
    const root = makeRepo('bare-088')
    install(root, 'android-only')
    stubReactNativeCli(root, dependency(root, 'android-only', { ios: false, android: true }))
    const lock = (commit: string) =>
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/android-only': { version: '1.0.0', resolved: `git+ssh://git@github.com/e/f.git#${commit}` },
        },
      })
    write(root, 'package-lock.json', lock('1'.repeat(40)))
    commitAll(root)
    const first = await both(root)
    write(root, 'package-lock.json', lock('2'.repeat(40)))
    commitAll(root)
    const second = await both(root)
    expect(second.ios).toBe(first.ios)
    expect(second.android).not.toBe(first.android)
  })

  test('a package whose autolinking the project turned off for a platform keeps moving that platform', async () => {
    for (const off of ['ios', 'android'] as const) {
      const root = makeRepo('bare-089')
      const folder = join(root, 'node_modules/x')
      const install = (version: string) => {
        write(root, 'node_modules/x/package.json', JSON.stringify({ name: 'x', version }))
        write(root, 'node_modules/x/x.podspec', 'Pod::Spec.new\n')
        write(root, 'node_modules/x/android/build.gradle', 'apply plugin: "com.android.library"\n')
      }
      // `react-native.config.js` sets `dependencies.x.platforms.<off> = null` and links the package by hand.
      stubReactNativeCli(root, {
        x: {
          root: folder,
          name: 'x',
          platforms: {
            ios: off === 'ios' ? null : { podspecPath: join(folder, 'x.podspec') },
            android: off === 'android' ? null : { sourceDir: join(folder, 'android') },
          },
        },
      })
      install('1.0.0')
      const before = await both(root)
      install('2.0.0')
      const after = await both(root)
      expect(after.ios).not.toBe(before.ios)
      expect(after.android).not.toBe(before.android)
    }
  })

  test('a package the app names in react-native.config.js keeps counting for both platforms', async () => {
    const root = makeRepo('bare-089')
    const folder = join(root, 'node_modules/x')
    const install = (version: string) =>
      write(root, 'node_modules/x/package.json', JSON.stringify({ name: 'x', version }))
    stubReactNativeCli(root, {
      x: { root: folder, name: 'x', platforms: { ios: null, android: { sourceDir: join(folder, 'android') } } },
    })
    // Linked by hand: the podspec lives in the app's own ios/ folder, outside the package.
    write(root, 'react-native.config.js', 'module.exports = { dependencies: { x: { platforms: { ios: null } } } }\n')
    install('1.0.0')
    const before = await both(root)
    install('2.0.0')
    expect((await both(root)).ios).not.toBe(before.ios)
  })

  test('a library with native sources and no podspec or Gradle file under android/ keeps counting', async () => {
    const root = makeRepo('bare-089')
    const folder = join(root, 'node_modules/legacy')
    const install = (version: string) => {
      write(root, 'node_modules/legacy/package.json', JSON.stringify({ name: 'legacy', version }))
      write(root, 'node_modules/legacy/ios/LegacyLib.m', `// ${version}\n`)
      write(root, 'node_modules/legacy/ios/LegacyLib.xcodeproj/project.pbxproj', '{}\n')
      write(root, 'node_modules/legacy/src/main/java/Legacy.java', `// ${version}\n`)
    }
    // Linked by hand from a podspec in the app's ios/ folder: the CLI finds no podspec in the package.
    write(root, 'ios/LegacyLib.podspec', "s.source_files = '../node_modules/legacy/ios/*.m'\n")
    stubReactNativeCli(root, { legacy: { root: folder, name: 'legacy', platforms: { ios: null, android: null } } })
    install('1.0.0')
    const before = await both(root)
    install('2.0.0')
    const after = await both(root)
    expect(after.ios).not.toBe(before.ios)
    expect(after.android).not.toBe(before.android)
  })

  test('C++ sources, prebuilt binaries and frameworks keep counting for the platform the CLI reports none for', async () => {
    const cases: [string, string, string][] = [
      ['cpp', 'ios/X.podspec', 'cpp/core.cpp'],
      ['aar', 'ios/X.podspec', 'android/libs/sdk.aar'],
      ['so', 'ios/X.podspec', 'android/libs/arm64/libx.so'],
      ['xcf', 'android/build.gradle', 'ios/XF.xcframework/Info.plist'],
    ]
    for (const [name, otherFile, ownFile] of cases) {
      const root = makeRepo('bare-089')
      const folder = join(root, `node_modules/${name}pkg`)
      const install = (version: string) => {
        write(root, `node_modules/${name}pkg/package.json`, JSON.stringify({ name: `${name}pkg`, version }))
        write(root, `node_modules/${name}pkg/${otherFile}`, '\n')
        write(root, `node_modules/${name}pkg/${ownFile}`, '\n')
      }
      // The app's own build compiles or links the code, so the CLI reports nothing for that platform.
      const reported = ownFile.startsWith('ios/')
        ? { ios: null, android: { sourceDir: join(folder, 'android') } }
        : { ios: { podspecPath: join(folder, 'ios/X.podspec') }, android: null }
      stubReactNativeCli(root, { [`${name}pkg`]: { root: folder, name: `${name}pkg`, platforms: reported } })
      install('1.0.0')
      const before = await both(root)
      install('2.0.0')
      const after = await both(root)
      expect(after.ios).not.toBe(before.ios)
      expect(after.android).not.toBe(before.android)
    }
  })

  test('a workspace package linked into node_modules counts for both platforms, as it did', async () => {
    const root = makeRepo('bare-089')
    const folder = join(root, 'packages/wsx')
    const config = () =>
      stubReactNativeCli(root, {
        wsx: { root: folder, name: 'wsx', platforms: { ios: null, android: { sourceDir: join(folder, 'android') } } },
      })
    write(root, 'packages/wsx/package.json', JSON.stringify({ name: 'wsx', version: '1.0.0' }))
    write(root, 'packages/wsx/android/build.gradle', 'apply plugin: "com.android.library"\n')
    mkdirSync(join(root, 'node_modules'), { recursive: true })
    symlinkSync(folder, join(root, 'node_modules/wsx'), 'dir')
    config()
    const before = await both(root)
    write(root, 'packages/wsx/android/build.gradle', 'apply plugin: "com.android.application"\n')
    const after = await both(root)
    expect(after.android).not.toBe(before.android)
    // The folder has no podspec and the CLI reports no iOS code, yet its config entry stays in the iOS id, as before
    // packages were told apart by platform: a change to the entry moves it.
    const reported = await both(root)
    stubReactNativeCli(root, {
      wsx: { root: folder, name: 'wsx', platforms: { ios: null, android: { sourceDir: join(folder, 'other') } } },
    })
    expect((await both(root)).ios).not.toBe(reported.ios)
  })

  test('a package with only Android code keeps moving Android when its iOS side is null', async () => {
    const root = makeRepo('bare-089')
    const folder = join(root, 'node_modules/x')
    const install = (version: string) => {
      write(root, 'node_modules/x/package.json', JSON.stringify({ name: 'x', version }))
      write(root, 'node_modules/x/android/build.gradle', 'apply plugin: "com.android.library"\n')
    }
    stubReactNativeCli(root, {
      x: { root: folder, name: 'x', platforms: { ios: null, android: { sourceDir: join(folder, 'android') } } },
    })
    const base = await both(makeRepo('bare-089'))
    install('1.0.0')
    const before = await both(root)
    install('2.0.0')
    const after = await both(root)
    expect(after.ios).toBe(before.ios)
    expect(before.ios).toBe(base.ios)
    expect(after.android).not.toBe(before.android)
  })
})

describe('the ids of projects without these inputs', () => {
  // Recorded from the code before the pnpm, patch-folder and one-platform changes. A fixture has none of those inputs,
  // so its ids must not move; a change here is a change to every project like it.
  const pinned: Record<Name, Record<Platform, string>> = {
    'bare-088': {
      ios: 'ca91417f75df750c5c3374aad009794e2b0e99a507ade2a978845f10d297132b',
      android: '538535210ba877af2a0cd3dab2ff766368985c8bc40c36b16f0d0a1f8207e142',
    },
    'bare-089': {
      ios: 'c167299d61b7249c8d0b70268cda9ca412e751bb06e0a470100d6cf909e68dfe',
      android: 'cc6b43ed9dd3e73580f0edde30a55d97929c06c923d65050177a35a5acb2957a',
    },
    'expo-58-cng': {
      ios: '145d76f2f3a483387bfd3cfe675efec8d2daad5fdfb80216a05e177e72fc70aa',
      android: '7da9bef6bc293ee2d39fee7d42a36538c3a78b114ea4e386bb4730dac82b04a9',
    },
    'expo-59-cng': {
      ios: 'a146d1d0fffcc46d5d586892f054fb525de5220a5a80884bd00625912cee2c5f',
      android: '32331af478b233cea530f8cebfab7f3d3f04fb37d8d01aa06c99125122f2e640',
    },
    'expo-59-bare': {
      ios: '926439809192fb8b7334aedb11c8bf9d9bf4c62187946147c42db42e80db4434',
      android: 'f7cf611ebd04a694165eea502d09d740e23d866102037802ed00c004f173e2bf',
    },
  }
  for (const [name, ids] of Object.entries(pinned) as [Name, Record<Platform, string>][]) {
    test(`${name} keeps its ids`, async () => {
      expect(await both(makeRepo(name))).toEqual(ids)
    })
  }

  test('a bare app with a package for both platforms and a patches folder of its own keeps the ids it had', async () => {
    const root = makeRepo('bare-089')
    write(root, 'node_modules/both/package.json', JSON.stringify({ name: 'both', version: '1.0.0' }))
    write(root, 'patches/both+1.0.0.patch', 'x\n')
    stubReactNativeCli(root, {
      both: {
        root: join(root, 'node_modules/both'),
        name: 'both',
        platforms: { ios: { podspecPath: 'x' }, android: { sourceDir: 'y' } },
      },
    })
    commitAll(root)
    const sources = (await fingerprint({ root, platform: 'ios' })).sources
    expect(sources.some((source) => source.id.startsWith('torqPatches:'))).toBe(false)
    expect(sources.some((source) => source.id === 'patches')).toBe(true)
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

  test('with Expo it also asks for the React Native autolinking result, which the library drops when it fails', async () => {
    const root = makeRepo('expo-59-cng')
    write(root, 'react-native.config.js', "throw new Error('needs a devDependency')\n")
    commitAll(root)
    const failure = await fingerprint({ root, platform: 'ios' }).then(
      () => null,
      (error: unknown) => error as Error,
    )
    expect(failure?.message).toContain('rncoreAutolinkingConfig:ios')
    expect(failure?.message).toContain('npx expo-modules-autolinking react-native-config --platform ios')
  })

  test('a bare app whose workspace holds expo gets an id, with the Expo sources it adds', async () => {
    const app = makeRepo('bare-089')
    const outers: string[] = []
    const place = (withExpo: boolean, config?: string): string => {
      const outer = mkdtempSync(join(tmpdir(), 'torq-fp-hoisted-'))
      outers.push(outer)
      const root = join(outer, 'apps/bare')
      mkdirSync(join(outer, 'apps'), { recursive: true })
      cpSync(app, root, { recursive: true, verbatimSymlinks: true })
      stubReactNativeCli(root)
      if (config) write(root, 'fingerprint.config.js', config)
      if (withExpo) {
        mkdirSync(join(outer, 'node_modules'))
        symlinkSync(realpathSync(join(makeRepo('expo-59-cng'), 'node_modules/expo')), join(outer, 'node_modules/expo'))
      }
      return root
    }
    try {
      for (const platform of ['ios', 'android'] as const) {
        const hoisted = await fingerprint({ root: place(true), platform })
        const alone = await fingerprint({ root: place(false), platform })
        expect(hoisted.sources.some((source) => source.id === 'rncoreAutolinkingConfig')).toBe(true)
        // Expo's sources stay: counting too much is the safe side, and the id is not the bare app's own.
        expect(hoisted.sources.some((source) => source.id.startsWith('expo'))).toBe(true)
        expect(hoisted.frameworkId).not.toBe(alone.frameworkId)
        // A config that turns Expo's autolinking off (the workaround for the old error) gives the same id.
        const configured = await fingerprint({
          root: place(true, 'module.exports = { useRNCoreAutolinkingFromExpo: false }\n'),
          platform,
        })
        expect(configured.frameworkId).toBe(hoisted.frameworkId)
      }
    } finally {
      for (const outer of outers) rmSync(outer, { recursive: true, force: true })
    }
  })

  test('an Expo app that gets expo from a workspace root takes the Expo path and counts its Expo config', async () => {
    const root = makeRepo('expo-59-cng')
    const file = join(root, 'package.json')
    const pkg = JSON.parse(readFileSync(file, 'utf8')) as { dependencies: Record<string, string> }
    delete pkg.dependencies.expo
    writeFileSync(file, JSON.stringify(pkg, null, 2))
    stubReactNativeCli(root)
    commitAll(root)
    const before = await fingerprint({ root, platform: 'ios' })
    expect(before.sources.some((source) => source.id === 'rncoreAutolinkingConfig:ios')).toBe(true)
    expect(before.sources.some((source) => source.id === 'rncoreAutolinkingConfig')).toBe(false)
    expect(before.sources.some((source) => source.id.startsWith('expo'))).toBe(true)
    const app = JSON.parse(readFileSync(join(root, 'app.json'), 'utf8')) as { expo: { ios?: Record<string, unknown> } }
    app.expo.ios = { ...app.expo.ios, infoPlist: { NSCameraUsageDescription: 'Scan codes' } }
    writeFileSync(join(root, 'app.json'), JSON.stringify(app, null, 2))
    commitAll(root)
    const after = await fingerprint({ root, platform: 'ios' })
    expect(after.frameworkId).not.toBe(before.frameworkId)
  })

  /** The Expo app `expo-59-cng` with `expo` taken out of its `package.json`, as when a workspace root provides it. */
  function hoistedExpoApp(): string {
    const root = makeRepo('expo-59-cng')
    const file = join(root, 'package.json')
    const pkg = JSON.parse(readFileSync(file, 'utf8')) as { dependencies: Record<string, string> }
    delete pkg.dependencies.expo
    writeFileSync(file, JSON.stringify(pkg, null, 2))
    stubReactNativeCli(root)
    return root
  }

  const sourceIds = async (root: string): Promise<string[]> =>
    (await fingerprint({ root, platform: 'ios' })).sources.map((source) => source.id)

  /** Links the `expo` of `expo-59-cng` into the app's `node_modules`, as a workspace root's `expo` is found. */
  function hoistExpo(root: string): void {
    mkdirSync(join(root, 'node_modules'), { recursive: true })
    symlinkSync(realpathSync(join(makeRepo('expo-59-cng'), 'node_modules/expo')), join(root, 'node_modules/expo'))
  }

  const rncoreOf = (ids: string[]): { plain: boolean; ios: boolean } => ({
    plain: ids.includes('rncoreAutolinkingConfig'),
    ios: ids.includes('rncoreAutolinkingConfig:ios'),
  })

  for (const fixture of ['bare-088', 'bare-089'] as const) {
    test(`${fixture} with expo hoisted keeps the React Native CLI path and its id`, async () => {
      const root = makeRepo(fixture)
      stubReactNativeCli(root)
      hoistExpo(root)
      const configured = makeRepo(fixture)
      stubReactNativeCli(configured)
      hoistExpo(configured)
      write(configured, 'fingerprint.config.js', 'module.exports = { useRNCoreAutolinkingFromExpo: false }\n')
      commitAll(configured)
      for (const platform of ['ios', 'android'] as const) {
        const result = await fingerprint({ root, platform })
        const ids = result.sources.map((source) => source.id)
        // Expo's autolinking resolves here, so the Podfile and settings.gradle are what keep the app bare.
        expect(ids).toContain(`expoAutolinkingConfig:${platform}`)
        expect(ids).toContain('rncoreAutolinkingConfig')
        expect(ids).not.toContain(`rncoreAutolinkingConfig:${platform}`)
        expect(result.frameworkId).toBe((await fingerprint({ root: configured, platform })).frameworkId)
      }
    })
  }

  test('a react-native-test-app style flat app.json stays a bare app with expo hoisted', async () => {
    const appJson = JSON.stringify({
      name: 'HelloWorld',
      displayName: 'HelloWorld',
      components: [{ appKey: 'HelloWorld' }],
      ios: { bundleIdentifier: 'com.example.hello' },
      android: { package: 'com.example.hello' },
    })
    const make = (config: boolean): string => {
      const root = makeRepo('bare-089')
      stubReactNativeCli(root)
      hoistExpo(root)
      write(root, 'app.json', appJson)
      // The option a user set before Torq decided Expo itself: the id main gives a bare app with expo hoisted.
      if (config) write(root, 'fingerprint.config.js', 'module.exports = { useRNCoreAutolinkingFromExpo: false }\n')
      commitAll(root)
      return root
    }
    const root = make(false)
    const configured = make(true)
    for (const platform of ['ios', 'android'] as const) {
      const result = await fingerprint({ root, platform })
      const ids = result.sources.map((source) => source.id)
      expect(ids).toContain(`expoAutolinkingConfig:${platform}`)
      expect(ids).toContain('rncoreAutolinkingConfig')
      expect(ids).not.toContain(`rncoreAutolinkingConfig:${platform}`)
      expect(result.frameworkId).toBe((await fingerprint({ root: configured, platform })).frameworkId)
    }
  })

  test('a bare app whose react-native.config.js moves its android folder stays bare with expo hoisted', async () => {
    const root = makeRepo('bare-089')
    stubReactNativeCli(root)
    hoistExpo(root)
    renameSync(join(root, 'android'), join(root, 'native-android'))
    write(
      root,
      'react-native.config.js',
      "module.exports = { project: { android: { sourceDir: './native-android' } } }\n",
    )
    commitAll(root)
    const ids = (await fingerprint({ root, platform: 'android' })).sources.map((source) => source.id)
    expect(ids).toContain('expoAutolinkingConfig:android')
    expect(ids).toContain('rncoreAutolinkingConfig')
    expect(ids).not.toContain('rncoreAutolinkingConfig:android')
  })

  test('an Expo app that gets expo from a root, with no native folders, takes the Expo path on both platforms', async () => {
    const root = hoistedExpoApp()
    // The app.json holds only keys that are not an Expo config's `expo` key: it does not decide.
    write(root, 'app.json', JSON.stringify({ scheme: 'myapp', icon: './icon.png', orientation: 'portrait' }))
    commitAll(root)
    expect(existsSync(join(root, 'ios'))).toBe(false)
    for (const platform of ['ios', 'android'] as const) {
      const ids = (await fingerprint({ root, platform })).sources.map((source) => source.id)
      expect(ids).toContain(`rncoreAutolinkingConfig:${platform}`)
      expect(ids).not.toContain('rncoreAutolinkingConfig')
    }
  })

  test('a prebuilt Expo app that does not list expo takes the Expo path by its Podfile and settings.gradle', async () => {
    const root = hoistedExpoApp()
    mkdirSync(join(root, 'ios'), { recursive: true })
    mkdirSync(join(root, 'android'), { recursive: true })
    write(root, 'ios/Podfile', "platform :ios, '15.1'\ntarget 'HelloWorld' do\n  use_expo_modules!\nend\n")
    write(
      root,
      'android/settings.gradle',
      'plugins { id("expo-autolinking-settings") }\nexpoAutolinking.useExpoModules()\n',
    )
    commitAll(root)
    for (const platform of ['ios', 'android'] as const) {
      const ids = (await fingerprint({ root, platform })).sources.map((source) => source.id)
      expect(ids).toContain(`rncoreAutolinkingConfig:${platform}`)
      expect(ids).not.toContain('rncoreAutolinkingConfig')
    }
  })

  test('the decision is per platform: an Expo Podfile with no android folder is Expo on Android only', async () => {
    const root = hoistedExpoApp()
    mkdirSync(join(root, 'ios'), { recursive: true })
    write(root, 'ios/Podfile', "platform :ios, '15.1'\ntarget 'HelloWorld' do\nend\n")
    commitAll(root)
    expect(rncoreOf(await sourceIds(root))).toEqual({ plain: true, ios: false })
    const android = (await fingerprint({ root, platform: 'android' })).sources.map((source) => source.id)
    expect(rncoreOf(android).ios).toBe(false)
    expect(android).toContain('rncoreAutolinkingConfig:android')
  })

  test('a bare app with an expo key in app.json and no expo installed keeps its id and gets no error', async () => {
    const plain = makeRepo('bare-088')
    stubReactNativeCli(plain)
    const withKey = makeRepo('bare-088')
    stubReactNativeCli(withKey)
    write(withKey, 'app.json', JSON.stringify({ name: 'App', displayName: 'App', expo: { name: 'App', slug: 'app' } }))
    commitAll(withKey)
    for (const platform of ['ios', 'android'] as const) {
      const a = await fingerprint({ root: plain, platform })
      const b = await fingerprint({ root: withKey, platform })
      expect(b.sources.map((source) => source.id)).not.toContain(`expoAutolinkingConfig:${platform}`)
      expect(b.frameworkId).toBe(a.frameworkId)
    }
  })

  test('an app that gets expo from a workspace root fails when expo-modules-autolinking resolve fails', async () => {
    const root = makeRepo('expo-59-cng')
    const file = join(root, 'package.json')
    const pkg = JSON.parse(readFileSync(file, 'utf8')) as { dependencies: Record<string, string> }
    delete pkg.dependencies.expo
    // A module whose Expo config is not JSON makes `expo-modules-autolinking resolve` fail.
    pkg.dependencies['broken-module'] = '1.0.0'
    writeFileSync(file, JSON.stringify(pkg, null, 2))
    write(root, 'node_modules/broken-module/package.json', JSON.stringify({ name: 'broken-module', version: '1.0.0' }))
    write(root, 'node_modules/broken-module/expo-module.config.json', '{ not json')
    stubReactNativeCli(root)
    commitAll(root)
    const failure = await fingerprint({ root, platform: 'ios' }).then(
      () => null,
      (error: unknown) => error as Error,
    )
    expect(failure?.message).toContain('expoAutolinkingConfig:ios')
    expect(failure?.message).toContain('npx expo-modules-autolinking resolve -p apple')
  })

  test('a failing React Native CLI under an Expo app with the option off names both commands', async () => {
    const root = makeRepo('expo-59-cng')
    write(root, 'fingerprint.config.js', 'module.exports = { useRNCoreAutolinkingFromExpo: false }\n')
    write(root, 'react-native.config.js', "throw new Error('needs a devDependency')\n")
    commitAll(root)
    const failure = await fingerprint({ root, platform: 'ios' }).then(
      () => null,
      (error: unknown) => error as Error,
    )
    expect(failure?.message).toContain('npx react-native config')
    expect(failure?.message).toContain('npx expo-modules-autolinking react-native-config --platform ios')
  })

  test("an Expo app whose fingerprint.config.js turns off Expo's React Native autolinking keeps that choice", async () => {
    const root = makeRepo('expo-59-cng')
    write(root, 'fingerprint.config.js', 'module.exports = { useRNCoreAutolinkingFromExpo: false }\n')
    stubReactNativeCli(root)
    commitAll(root)
    const ios = await fingerprint({ root, platform: 'ios' })
    expect(ios.sources.some((source) => source.id === 'rncoreAutolinkingConfig')).toBe(true)
    expect(ios.sources.some((source) => source.id === 'rncoreAutolinkingConfig:ios')).toBe(false)
    expect(ios.frameworkId).toBe('67fa30c4967d46c84e7978d2f08ce86d8edf186f4a7dd3f33e8f33527a838b84')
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
