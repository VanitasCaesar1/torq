import { afterAll, describe, expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { compileModsAsync, XML } from 'expo/config-plugins'
import { androidManifestBlock, infoPlistBlock, rnGradleLine } from '../../torq-cli/src/native-blocks'
import type { TorqConfig } from '../../torq-cli/src/config'
import withTorq from '../plugin/src/withTorq'

// `@expo/plist` is Expo's own dependency, so it is found from `expo/config-plugins` and not from this package.
const requireHere = createRequire(import.meta.url)
const requireFromExpo = createRequire(
  createRequire(requireHere.resolve('expo/config-plugins')).resolve('@expo/config-plugins'),
)
const plist = (requireFromExpo('@expo/plist') as { default: { parse(xml: string): Record<string, unknown> } }).default

type ExpoConfig = Parameters<typeof withTorq>[0]

const PACKAGE = resolve(import.meta.dir, '..')
const FIXTURES = join(import.meta.dir, 'fixtures')
const SDKS = ['expo-58', 'expo-59'] as const
const UPDATE = process.env.TORQ_UPDATE_EXPECTED === '1'
const FILES = [
  'ios/HelloWorld/AppDelegate.swift',
  'ios/HelloWorld/Info.plist',
  'ios/HelloWorld.xcodeproj/project.pbxproj',
  'android/app/build.gradle',
  'android/app/src/main/AndroidManifest.xml',
  'android/app/src/main/java/com/helloworld/MainApplication.kt',
  'android/app/src/main/java/com/helloworld/MainActivity.kt',
]

const KEY_A = '0a1b2c3d:MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEaaaa'
const KEY_B = '4e5f6a7b:MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEbbbb'
const TORQ_JSON = {
  appId: 'hello-world',
  channel: 'production',
  server: 'https://torq.example.com/',
  workerName: 'torq-hello-world',
  publicKeys: [KEY_A, KEY_B],
}

const made: string[] = []
afterAll(async () => {
  await Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true })))
})

interface AppOptions {
  /** `null` writes no `torq.json`. */
  torq?: Record<string, unknown> | null
  /** Files under `.torq/`. */
  torqFiles?: Record<string, string>
  dependencies?: Record<string, string>
}

/** A copy of one fixture as an app folder: the native files, `package.json`, `torq.json` and `.torq/`. */
async function makeApp(sdk: string, options: AppOptions = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'torq-plugin-'))
  made.push(root)
  for (const file of FILES) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await cp(join(FIXTURES, sdk, file), join(root, file))
  }
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app', dependencies: options.dependencies ?? {} }))
  const torq = options.torq === undefined ? TORQ_JSON : options.torq
  if (torq !== null) await writeFile(join(root, 'torq.json'), JSON.stringify(torq))
  for (const [name, text] of Object.entries(options.torqFiles ?? {})) {
    await mkdir(join(root, '.torq'), { recursive: true })
    await writeFile(join(root, '.torq', name), text)
  }
  return root
}

function appConfig(root: string): ExpoConfig {
  return {
    name: 'HelloWorld',
    slug: 'hello-world',
    ios: { bundleIdentifier: 'com.helloworld' },
    android: { package: 'com.helloworld' },
    _internal: { projectRoot: root },
  } as ExpoConfig
}

/** Runs the plugin `times` times over the app's folder, as `expo prebuild` does, and writes the files back. */
async function prebuild(root: string, times = 1, props?: Parameters<typeof withTorq>[1]): Promise<void> {
  let config = appConfig(root)
  for (let i = 0; i < times; i++) config = withTorq(config, props)
  await compileModsAsync(config, { projectRoot: root, platforms: ['ios', 'android'], assertMissingModProviders: false })
}

const read = (root: string, file: string) => readFile(join(root, file), 'utf8')

describe('output', () => {
  for (const sdk of SDKS) {
    test(`${sdk}: equals the checked-in expected files`, async () => {
      const root = await makeApp(sdk)
      await prebuild(root)
      for (const file of FILES) {
        const expected = join(FIXTURES, sdk, 'expected', file)
        if (UPDATE) {
          await mkdir(dirname(expected), { recursive: true })
          await writeFile(expected, await read(root, file))
        }
        expect(await read(root, file)).toBe(await readFile(expected, 'utf8'))
      }
    })

    test(`${sdk}: the Release path asks Torq first and keeps the embedded bundle`, async () => {
      const root = await makeApp(sdk)
      await prebuild(root)
      const delegate = await read(root, 'ios/HelloWorld/AppDelegate.swift')
      expect(delegate).toContain('import ReactNativeTorqLoader')
      expect(delegate).toContain('if let url = Torq.bundleURL() { return url }')
      expect(delegate).toContain('Bundle.main.url(forResource: "main", withExtension: "jsbundle")')
      expect(delegate.indexOf('Torq.bundleURL()')).toBeLessThan(delegate.indexOf('Bundle.main.url'))
      const application = await read(root, 'android/app/src/main/java/com/helloworld/MainApplication.kt')
      expect(application).toContain(
        'jsBundleFilePath = com.margelo.nitro.torq.reactnative.Torq.jsBundleFile(applicationContext),',
      )
    })
  }
})

describe('the notifications option', () => {
  const GRADLE_PROPERTIES = 'android/gradle.properties'
  const ENTITLEMENTS = 'ios/HelloWorld/HelloWorld.entitlements'
  const MAIN_ACTIVITY = 'android/app/src/main/java/com/helloworld/MainActivity.kt'
  const ENTITLEMENTS_XML =
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict/>\n</plist>\n'

  async function app(sdk: string, options: AppOptions = {}): Promise<string> {
    const root = await makeApp(sdk, options)
    await writeFile(join(root, GRADLE_PROPERTIES), 'org.gradle.jvmargs=-Xmx2048m\n')
    await writeFile(join(root, ENTITLEMENTS), ENTITLEMENTS_XML)
    return root
  }

  for (const sdk of SDKS) {
    test(`${sdk}: off by default, the files are the same as without the option`, async () => {
      const root = await app(sdk)
      await prebuild(root, 1, {})
      expect(await read(root, 'ios/HelloWorld/AppDelegate.swift')).not.toContain('registerNotifications')
      expect(await read(root, GRADLE_PROPERTIES)).not.toContain('torqNotifications')
      expect(await read(root, ENTITLEMENTS)).not.toContain('aps-environment')
      expect(await read(root, 'android/app/src/main/AndroidManifest.xml')).not.toContain('dev.torq.notify')
      expect(await read(root, MAIN_ACTIVITY)).not.toContain('setIntent')
    })

    test(`${sdk}: on, it writes the entitlement, the delegate calls, the Gradle property and the channels`, async () => {
      const root = await app(sdk)
      await prebuild(root, 1, { notifications: true })
      const delegate = await read(root, 'ios/HelloWorld/AppDelegate.swift')
      expect(delegate).toContain('Torq.registerNotifications()')
      // Before the factory is made, so a tap that launched the app is seen.
      expect(delegate.indexOf('Torq.registerNotifications()')).toBeLessThan(delegate.indexOf('ReactNativeDelegate()'))
      for (const call of [
        'Torq.didRegisterForRemoteNotifications(deviceToken: deviceToken)',
        'Torq.didFailToRegisterForRemoteNotifications(error: error)',
        'if Torq.didReceiveRemoteNotification(userInfo, fetchCompletionHandler: completionHandler) { return }',
      ]) {
        expect(delegate).toContain(call)
      }
      // The other subscribers of Expo's app delegate still hear everything.
      expect(delegate).toContain(
        'super.application(application, didRegisterForRemoteNotificationsWithDeviceToken: deviceToken)',
      )
      expect(await read(root, ENTITLEMENTS)).toContain('<key>aps-environment</key>')
      expect(await read(root, ENTITLEMENTS)).toContain('<string>development</string>')
      expect(await read(root, 'ios/HelloWorld/Info.plist')).not.toContain('remote-notification')
      expect(await read(root, GRADLE_PROPERTIES)).toContain('torqNotifications=true')
      const manifest = await read(root, 'android/app/src/main/AndroidManifest.xml')
      expect(manifest).toContain('<meta-data android:name="dev.torq.notify.channels" android:value="default"/>')
      expect(manifest).toContain(
        '<meta-data android:name="com.google.firebase.messaging.default_notification_channel_id" android:value="default"/>',
      )
    })

    test(`${sdk}: on, MainActivity keeps the intent of a tap, once, and off takes it out`, async () => {
      const root = await app(sdk)
      const plain = await read(root, MAIN_ACTIVITY)
      await prebuild(root, 3, { notifications: true })
      const activity = await read(root, MAIN_ACTIVITY)
      expect(activity.split('setIntent(intent)').length - 1).toBe(1)
      expect(activity).toContain('override fun onNewIntent(intent: android.content.Intent) {')
      await prebuild(root, 1, {})
      expect(await read(root, MAIN_ACTIVITY)).toBe(plain)
    })

    test(`${sdk}: an onNewIntent the app wrote gets one setIntent line, and loses it when push is off`, async () => {
      const root = await app(sdk)
      const path = join(root, MAIN_ACTIVITY)
      const mine =
        '  override fun onNewIntent(intent: Intent) {\n    super.onNewIntent(intent)\n    track(intent)\n  }\n'
      const original = (await readFile(path, 'utf8')).replace(
        '  override fun getMainComponentName',
        `${mine}\n  override fun getMainComponentName`,
      )
      await writeFile(path, original)
      await prebuild(root, 2, { notifications: true })
      const activity = await read(root, MAIN_ACTIVITY)
      expect(activity.split('setIntent(intent)').length - 1).toBe(1)
      expect(activity).toContain(
        'super.onNewIntent(intent)\n    setIntent(intent) // react-native-torq\n    track(intent)',
      )
      expect(activity).not.toContain('react-native-torq-main-activity')
      await prebuild(root, 1, {})
      expect(await read(root, MAIN_ACTIVITY)).toBe(original)
    })

    test(`${sdk}: a MainActivity that calls setIntent already is left alone`, async () => {
      const root = await app(sdk)
      const path = join(root, MAIN_ACTIVITY)
      const original = (await readFile(path, 'utf8')).replace(
        '  override fun getMainComponentName',
        '  override fun onNewIntent(intent: Intent) {\n    super.onNewIntent(intent)\n    setIntent(intent)\n  }\n\n  override fun getMainComponentName',
      )
      await writeFile(path, original)
      await prebuild(root, 2, { notifications: true })
      expect(await read(root, MAIN_ACTIVITY)).toBe(original)
    })

    test(`${sdk}: silent adds the background mode, channels set the list and the first is the default`, async () => {
      const root = await app(sdk)
      await prebuild(root, 1, { notifications: { silent: true, channels: ['alerts', 'news'] } })
      expect(await read(root, 'ios/HelloWorld/Info.plist')).toContain('<string>remote-notification</string>')
      const manifest = await read(root, 'android/app/src/main/AndroidManifest.xml')
      expect(manifest).toContain('android:name="dev.torq.notify.channels" android:value="alerts,news"')
      expect(manifest).toContain('default_notification_channel_id" android:value="alerts"')
    })

    test(`${sdk}: three prebuilds write each thing once`, async () => {
      const root = await app(sdk)
      await prebuild(root, 3, { notifications: { silent: true } })
      const delegate = await read(root, 'ios/HelloWorld/AppDelegate.swift')
      expect(delegate.split('Torq.registerNotifications()').length - 1).toBe(1)
      expect(delegate.split('didFailToRegisterForRemoteNotificationsWithError error').length - 1).toBe(1)
      expect((await read(root, GRADLE_PROPERTIES)).split('torqNotifications=true').length - 1).toBe(1)
      const manifest = await read(root, 'android/app/src/main/AndroidManifest.xml')
      expect(manifest.split('dev.torq.notify.channels').length - 1).toBe(1)
      expect((await read(root, 'ios/HelloWorld/Info.plist')).split('remote-notification').length - 1).toBe(1)
    })
  }

  test.each(['expo-notifications', '@react-native-firebase/messaging'])(
    'with %s installed Torq is in external mode and writes nothing for push',
    async (library) => {
      const root = await app('expo-59', { dependencies: { [library]: '*' } })
      await prebuild(root, 1, { notifications: true })
      expect(await read(root, 'ios/HelloWorld/AppDelegate.swift')).not.toContain('registerNotifications')
      expect(await read(root, GRADLE_PROPERTIES)).not.toContain('torqNotifications')
      expect(await read(root, ENTITLEMENTS)).not.toContain('aps-environment')
      expect(await read(root, 'android/app/src/main/AndroidManifest.xml')).not.toContain('dev.torq.notify')
    },
  )

  describe('turning push off, or adding another push library, takes out what an earlier prebuild wrote', () => {
    const MANIFEST = 'android/app/src/main/AndroidManifest.xml'

    async function expectNoPush(root: string) {
      const delegate = await read(root, 'ios/HelloWorld/AppDelegate.swift')
      expect(delegate).not.toContain('registerNotifications')
      expect(delegate).not.toContain('didRegisterForRemoteNotifications')
      expect(delegate).not.toContain('react-native-torq-notifications')
      expect(await read(root, GRADLE_PROPERTIES)).not.toContain('torqNotifications')
      const manifest = await read(root, MANIFEST)
      expect(manifest).not.toContain('dev.torq.notify')
      expect(manifest).not.toContain('default_notification_channel_id')
    }

    for (const sdk of SDKS) {
      test(`${sdk}: the option removed`, async () => {
        const root = await app(sdk)
        await prebuild(root, 1, { notifications: true })
        expect(await read(root, GRADLE_PROPERTIES)).toContain('torqNotifications=true')
        await prebuild(root, 1, {})
        await expectNoPush(root)
        // What is not push stays: the loader and its bundle URL.
        expect(await read(root, 'ios/HelloWorld/AppDelegate.swift')).toContain('Torq.bundleURL()')
        expect(await read(root, GRADLE_PROPERTIES)).toContain('org.gradle.jvmargs=-Xmx2048m')
      })

      test(`${sdk}: the files come out as if push had never been on`, async () => {
        const never = await app(sdk)
        await prebuild(never, 1, {})
        const root = await app(sdk)
        await prebuild(root, 1, { notifications: true })
        await prebuild(root, 1, {})
        for (const file of ['ios/HelloWorld/AppDelegate.swift', GRADLE_PROPERTIES, MANIFEST]) {
          expect(await read(root, file)).toBe(await read(never, file))
        }
      })
    }

    test('expo-notifications added after Torq made its edits', async () => {
      const root = await app('expo-59')
      await prebuild(root, 1, { notifications: true })
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'app', dependencies: { 'expo-notifications': '*' } }),
      )
      await prebuild(root, 1, { notifications: true })
      await expectNoPush(root)
    })

    test('a default channel the app set itself stays when Torq never wrote channels', async () => {
      const root = await app('expo-59')
      const path = join(root, MANIFEST)
      const mine =
        '<meta-data android:name="com.google.firebase.messaging.default_notification_channel_id" android:value="mine"/>'
      await writeFile(path, (await readFile(path, 'utf8')).replace('</application>', `${mine}</application>`))
      await prebuild(root, 1, {})
      expect(await read(root, MANIFEST)).toContain('android:value="mine"')
    })
  })

  test('a refused prebuild writes nothing for push either', async () => {
    const root = await app('expo-59', { torq: null })
    await prebuild(root, 1, { notifications: true })
    expect(await read(root, 'ios/HelloWorld/AppDelegate.swift')).not.toContain('registerNotifications')
    expect(await read(root, GRADLE_PROPERTIES)).not.toContain('torqNotifications')
    expect(await read(root, ENTITLEMENTS)).not.toContain('aps-environment')
    expect(await read(root, MAIN_ACTIVITY)).not.toContain('setIntent')
  })

  test('the two Android manifests differ in the messaging service only', async () => {
    const main = await readFile(join(PACKAGE, 'android/src/main/AndroidManifest.xml'), 'utf8')
    const own = await readFile(join(PACKAGE, 'android/src/notifications/AndroidManifest.xml'), 'utf8')
    const service = /\n    <!-- Torq's messaging service[\s\S]*?<\/service>/.exec(own)
    expect(service).not.toBeNull()
    expect(own.replace(service![0], '')).toBe(main)
    expect(service![0]).toContain('android:name="com.margelo.nitro.torq.TorqMessagingService"')
    expect(service![0]).toContain('com.google.firebase.MESSAGING_EVENT')
  })
})

describe('applying twice', () => {
  for (const sdk of SDKS) {
    test(`${sdk}: two plugins in one run equal one`, async () => {
      const once = await makeApp(sdk)
      const twice = await makeApp(sdk)
      await prebuild(once, 1)
      await prebuild(twice, 2)
      for (const file of FILES) expect(await read(twice, file)).toBe(await read(once, file))
    })

    test(`${sdk}: a second prebuild over the first one's files changes nothing`, async () => {
      const root = await makeApp(sdk)
      await prebuild(root)
      const first = await Promise.all(FILES.map((file) => read(root, file)))
      await prebuild(root)
      expect(await Promise.all(FILES.map((file) => read(root, file)))).toEqual(first)
    })
  }

  test('the check phase is in the app target once, last, with the same uuid each time', async () => {
    const a = await makeApp('expo-59')
    const b = await makeApp('expo-59')
    await prebuild(a, 2)
    await prebuild(b)
    const project = await read(a, 'ios/HelloWorld.xcodeproj/project.pbxproj')
    expect(project.match(/name = "Torq: check identity resource";/g)).toHaveLength(1)
    const phases = /buildPhases = \(([^)]*)\)/.exec(
      project.slice(project.indexOf('13B07F861A680F5B00A75B9A /* HelloWorld */')),
    )
    const lines = (phases?.[1] ?? '').trim().split('\n')
    expect(lines.at(-1)).toContain('Torq: check identity resource')
    expect(lines.at(-2)).toContain('[CP] Embed Pods Frameworks')
    expect(lines.at(-3)).toContain('[CP] Copy Pods Resources')
    expect(project).toBe(await read(b, 'ios/HelloWorld.xcodeproj/project.pbxproj'))
  })

  test('two prebuilds leave one embed phase, so CocoaPods updates it instead of appending its own', async () => {
    // `pod install` updates a phase named "[CP] Embed Pods Frameworks" where it stands and appends one it does not
    // find, which would put it after the check. With `use_frameworks!` the resource reaches the app only through it.
    const root = await makeApp('expo-59')
    await prebuild(root, 2)
    await prebuild(root)
    const project = await read(root, 'ios/HelloWorld.xcodeproj/project.pbxproj')
    expect(project.match(/name = "\[CP\] Embed Pods Frameworks";/g)).toHaveLength(1)
  })

  test('an embed phase that pod install appended after the check moves in front of it', async () => {
    // The state of an ios/ folder prebuilt before this fix and pod-installed: the check, then CocoaPods' own embed phase.
    const root = await makeApp('expo-59')
    await prebuild(root)
    const file = join(root, 'ios/HelloWorld.xcodeproj/project.pbxproj')
    const own = '943AE6686D0B7CEC39EC0B68'
    const appended = 'AAAAAAAAAAAAAAAAAAAAAAAA'
    let project = await readFile(file, 'utf8')
    project = project
      .replace(`\t\t\t\t${own} /* [CP] Embed Pods Frameworks */,\n`, '')
      .replace(
        '\t\t\t\tEED94732B3BD6EC982FAB8E9 /* Torq: check identity resource */,\n',
        `\t\t\t\tEED94732B3BD6EC982FAB8E9 /* Torq: check identity resource */,\n\t\t\t\t${appended} /* [CP] Embed Pods Frameworks */,\n`,
      )
      .replace(
        `\t\t${own} /* [CP] Embed Pods Frameworks */ = {`,
        `\t\t${appended} /* [CP] Embed Pods Frameworks */ = {`,
      )
    await writeFile(file, project)
    await prebuild(root)
    const result = await readFile(file, 'utf8')
    const lines = (
      /buildPhases = \(([^)]*)\)/.exec(
        result.slice(result.indexOf('13B07F861A680F5B00A75B9A /* HelloWorld */')),
      )?.[1] ?? ''
    )
      .trim()
      .split('\n')
    expect(lines.filter((line) => line.includes('[CP] Embed Pods Frameworks'))).toHaveLength(1)
    expect(lines.at(-2)).toContain(appended)
    expect(lines.at(-1)).toContain('Torq: check identity resource')
  })

  test('an extra embed phase in a hand-edited project is deleted, not left as an orphan', async () => {
    const root = await makeApp('expo-59')
    await prebuild(root)
    const file = join(root, 'ios/HelloWorld.xcodeproj/project.pbxproj')
    const own = '943AE6686D0B7CEC39EC0B68'
    const extra = 'BBBBBBBBBBBBBBBBBBBBBBBB'
    const project = (await readFile(file, 'utf8'))
      .replace(
        `\t\t\t\t${own} /* [CP] Embed Pods Frameworks */,\n`,
        `\t\t\t\t${own} /* [CP] Embed Pods Frameworks */,\n\t\t\t\t${extra} /* [CP] Embed Pods Frameworks */,\n`,
      )
      .replace(
        '/* Begin PBXShellScriptBuildPhase section */\n',
        `/* Begin PBXShellScriptBuildPhase section */\n\t\t${extra} /* [CP] Embed Pods Frameworks */ = {\n\t\t\tisa = PBXShellScriptBuildPhase;\n\t\t\tbuildActionMask = 2147483647;\n\t\t\tfiles = (\n\t\t\t);\n\t\t\tname = "[CP] Embed Pods Frameworks";\n\t\t\trunOnlyForDeploymentPostprocessing = 0;\n\t\t\tshellPath = /bin/sh;\n\t\t\tshellScript = "";\n\t\t};\n`,
      )
    await writeFile(file, project)
    await prebuild(root)
    const result = await readFile(file, 'utf8')
    expect(result).not.toContain(extra)
    expect(result.match(/name = "\[CP\] Embed Pods Frameworks";/g)).toHaveLength(1)
  })

  test('an embed phase the app target lists twice is listed once, and its phase is kept', async () => {
    const root = await makeApp('expo-59')
    await prebuild(root)
    const file = join(root, 'ios/HelloWorld.xcodeproj/project.pbxproj')
    const own = '943AE6686D0B7CEC39EC0B68'
    const project = (await readFile(file, 'utf8')).replace(
      `\t\t\t\t${own} /* [CP] Embed Pods Frameworks */,\n`,
      `\t\t\t\t${own} /* [CP] Embed Pods Frameworks */,\n\t\t\t\t${own} /* [CP] Embed Pods Frameworks */,\n`,
    )
    await writeFile(file, project)
    await prebuild(root)
    const result = await readFile(file, 'utf8')
    expect(result).toContain(`\t\t${own} /* [CP] Embed Pods Frameworks */ = {`)
    const target = result.slice(result.indexOf('13B07F861A680F5B00A75B9A /* HelloWorld */'))
    const lines = (/buildPhases = \(([^)]*)\)/.exec(target)?.[1] ?? '').trim().split('\n')
    expect(lines.filter((line) => line.includes(own))).toHaveLength(1)
    expect(lines.at(-1)).toContain('Torq: check identity resource')
  })

  test('an embed phase whose name only ends with the standard one is kept, as CocoaPods matches it', async () => {
    const root = await makeApp('expo-59')
    await prebuild(root)
    const file = join(root, 'ios/HelloWorld.xcodeproj/project.pbxproj')
    const project = (await readFile(file, 'utf8')).replaceAll(
      '[CP] Embed Pods Frameworks',
      'Pods [CP] Embed Pods Frameworks',
    )
    await writeFile(file, project)
    await prebuild(root)
    const result = await readFile(file, 'utf8')
    expect(result.match(/name = "Pods \[CP\] Embed Pods Frameworks";/g)).toHaveLength(1)
    expect(result.match(/name = "\[CP\] Embed Pods Frameworks";/g)).toBeNull()
  })

  test("another target's embed phase is not spliced into the app target", async () => {
    const root = await makeApp('expo-59')
    await prebuild(root)
    const file = join(root, 'ios/HelloWorld.xcodeproj/project.pbxproj')
    const foreign = '0000000000000000000000AA'
    const project = (await readFile(file, 'utf8')).replace(
      '/* Begin PBXShellScriptBuildPhase section */\n',
      `/* Begin PBXShellScriptBuildPhase section */\n\t\t${foreign} /* [CP] Embed Pods Frameworks */ = {\n\t\t\tisa = PBXShellScriptBuildPhase;\n\t\t\tbuildActionMask = 2147483647;\n\t\t\tfiles = (\n\t\t\t);\n\t\t\tname = "[CP] Embed Pods Frameworks";\n\t\t\trunOnlyForDeploymentPostprocessing = 0;\n\t\t\tshellPath = /bin/sh;\n\t\t\tshellScript = "";\n\t\t};\n`,
    )
    await writeFile(file, project)
    const before = await readFile(file, 'utf8')
    await prebuild(root)
    const after = await readFile(file, 'utf8')
    expect(after).toBe(before)
    const target = after.slice(after.indexOf('13B07F861A680F5B00A75B9A /* HelloWorld */'))
    expect(/buildPhases = \(([^)]*)\)/.exec(target)?.[1]).not.toContain(foreign)
  })
})

describe('the Gradle asset index', () => {
  test('the line goes in once, right after the react plugin, however many prebuilds run', async () => {
    const root = await makeApp('expo-59')
    await prebuild(root, 2)
    await prebuild(root)
    const gradle = await read(root, 'android/app/build.gradle')
    expect(gradle.match(/torq-assets\.gradle/g)).toHaveLength(1)
    expect(gradle.match(/react-native-torq: asset index/g)).toHaveLength(1)
    const lines = gradle.split('\n')
    const at = lines.findIndex((line) => line.includes('apply plugin: "com.facebook.react"'))
    expect(lines[at + 1]).toContain('@generated begin react-native-torq-assets')
    expect(gradle).toContain(rnGradleLine())
  })

  test('an app/build.gradle without the react plugin line is refused', async () => {
    const root = await makeApp('expo-59')
    const file = 'android/app/build.gradle'
    await writeFile(join(root, file), (await read(root, file)).replace('apply plugin: "com.facebook.react"', ''))
    await expect(prebuild(root)).rejects.toThrow('cannot find "apply plugin: "com.facebook.react"" in build.gradle')
  })
})

describe('the config blocks', () => {
  const variants: Array<{ label: string; torq: Record<string, unknown>; files?: Record<string, string> }> = [
    { label: 'keys from torq.json', torq: TORQ_JSON },
    {
      label: 'keys from torq.json, signed answers',
      torq: { ...TORQ_JSON, signedAnswers: true, minStatementSeq: 7 },
    },
    {
      label: 'keys from .torq/ without publicKeys',
      torq: { ...TORQ_JSON, publicKeys: undefined },
      files: { 'public-key.txt': `${KEY_A}\n`, 'backup-public-key.txt': `${KEY_B}\n` },
    },
  ]
  for (const variant of variants) {
    test(variant.label, async () => {
      const root = await makeApp('expo-59', { torq: variant.torq, torqFiles: variant.files })
      await prebuild(root)
      const config = { ...variant.torq, server: 'https://torq.example.com' } as unknown as TorqConfig
      const keys = [KEY_A, KEY_B]

      const printed = plist.parse(
        `<plist><dict>${infoPlistBlock(config, config.server as string, keys)}</dict></plist>`,
      )
      const info = plist.parse(await read(root, 'ios/HelloWorld/Info.plist'))
      expect(info.Torq).toEqual(printed.Torq as never)

      const wrapped = (await XML.parseXMLAsync(
        `<root>${androidManifestBlock(config, config.server as string, keys)}</root>`,
      )) as { root: { 'meta-data': unknown[] } }
      const manifest = (await XML.parseXMLAsync(await read(root, 'android/app/src/main/AndroidManifest.xml'))) as {
        manifest: { application: Array<{ 'meta-data'?: Array<{ $: { 'android:name': string } }> }> }
      }
      const torqItems = (manifest.manifest.application[0]?.['meta-data'] ?? []).filter((item) =>
        item.$['android:name'].startsWith('dev.torq.'),
      )
      // Expo sorts the manifest's meta-data by name, so the order is not compared.
      const byName = (a: { $: { 'android:name': string } }, b: { $: { 'android:name': string } }) =>
        a.$['android:name'].localeCompare(b.$['android:name'])
      expect([...torqItems].sort(byName)).toEqual([...(wrapped.root['meta-data'] as typeof torqItems)].sort(byName))
    })
  }
})

describe('refusals', () => {
  /** A refused prebuild does not throw: its reason goes in the Release guard of both platforms. */
  const refusal = async (options: AppOptions, sdk = 'expo-59') => {
    const root = await makeApp(sdk, options)
    await prebuild(root)
    const gradle = await read(root, 'android/app/build.gradle')
    const reason = /throw new GradleException\('((?:[^'\\]|\\.)*)'\)/.exec(gradle)?.[1]?.replace(/\\(.)/g, '$1')
    expect(await read(root, 'ios/HelloWorld.xcodeproj/project.pbxproj')).toContain('exit 1')
    return reason ?? ''
  }

  test('another update system (R16)', async () => {
    expect(await refusal({ dependencies: { 'expo-updates': '~1.0.0' } })).toStartWith(
      'react-native-torq: this project uses expo-updates. Remove it first: two update systems would both choose the bundle.',
    )
    expect(await refusal({ dependencies: { '@revopush/react-native-code-push': '1.0.0' } })).toStartWith(
      'react-native-torq: this project uses @revopush/react-native-code-push. Remove it first',
    )
  })

  test('no torq.json', async () => {
    expect(await refusal({ torq: null })).toStartWith('react-native-torq: torq.json not found. Run "torq init" first.')
  })

  test('no server', async () => {
    expect(await refusal({ torq: { ...TORQ_JSON, server: null } })).toStartWith(
      'react-native-torq: torq.json has no server yet. Run "torq deploy" first. Fix it, then run "npx expo prebuild" again',
    )
  })

  test('no public keys', async () => {
    expect(await refusal({ torq: { ...TORQ_JSON, publicKeys: undefined } })).toStartWith(
      'react-native-torq: no public keys. Commit torq.json with "publicKeys" (torq init writes it), or prebuild where .torq/public-key.txt exists.',
    )
  })

  test('an anchor that is not in the file', async () => {
    const supported = 'Supported: Expo SDK 58 and 59.'
    const cases: Array<[string, string, string, string]> = [
      [
        'ios/HelloWorld/AppDelegate.swift',
        'override func bundleURL() -> URL? {',
        'func other() {',
        'AppDelegate.swift',
      ],
      ['ios/HelloWorld/AppDelegate.swift', 'import React\n', '', 'AppDelegate.swift'],
      [
        'android/app/src/main/java/com/helloworld/MainApplication.kt',
        'getDefaultReactHost(',
        'start(',
        'MainApplication.kt',
      ],
    ]
    for (const [file, from, to, name] of cases) {
      const root = await makeApp('expo-59')
      await writeFile(join(root, file), (await read(root, file)).replace(from, to))
      const anchor = from.trim().replace(/^import React$/, 'import React')
      await expect(prebuild(root)).rejects.toThrow(
        `react-native-torq: cannot find "${anchor}" in ${name}. ${supported}`,
      )
    }
  })
})

describe('reading the app config', () => {
  test('a project with no server yet still resolves', async () => {
    const root = await makeApp('expo-59', { torq: { ...TORQ_JSON, server: null } })
    expect(() => withTorq(appConfig(root))).not.toThrow()
  })

  test('a project with no torq.json or another update system resolves too', async () => {
    const none = await makeApp('expo-59', { torq: null })
    expect(() => withTorq(appConfig(none))).not.toThrow()
    const other = await makeApp('expo-59', { dependencies: { 'expo-updates': '~1.0.0' } })
    expect(() => withTorq(appConfig(other))).not.toThrow()
  })

  test('an introspection of a project with no server yet resolves and writes nothing', async () => {
    const root = await makeApp('expo-59', { torq: { ...TORQ_JSON, server: null } })
    // Expo's own introspection adds an entitlements path to the pbxproj, so that file is checked for Torq's phase only.
    const files = FILES.filter((file) => !file.endsWith('project.pbxproj'))
    const before = await Promise.all(files.map((file) => read(root, file)))
    await compileModsAsync(withTorq(appConfig(root)), {
      projectRoot: root,
      platforms: ['ios', 'android'],
      assertMissingModProviders: false,
      introspect: true,
    })
    expect(await Promise.all(files.map((file) => read(root, file)))).toEqual(before)
    expect(await read(root, 'ios/HelloWorld.xcodeproj/project.pbxproj')).not.toContain('react-native-torq')
  })

  test.each([
    ['no server yet', { torq: { ...TORQ_JSON, server: null } }, 'torq.json has no server yet.'],
    ['expo-updates', { dependencies: { 'expo-updates': '~1.0.0' } }, 'this project uses expo-updates.'],
  ] as const)('a prebuild refused for %s leaves a guard that fails Release builds', async (_name, options, message) => {
    const root = await makeApp('expo-59', options as AppOptions)
    const untouched = [
      'ios/HelloWorld/AppDelegate.swift',
      'android/app/src/main/java/com/helloworld/MainApplication.kt',
    ]
    const before = await Promise.all(untouched.map((file) => read(root, file)))
    await prebuild(root)
    // No loader and no Torq settings: the app would take no updates.
    expect(await Promise.all(untouched.map((file) => read(root, file)))).toEqual(before)
    expect(plist.parse(await read(root, 'ios/HelloWorld/Info.plist')).Torq).toBeUndefined()
    expect(await read(root, 'android/app/src/main/AndroidManifest.xml')).not.toContain('dev.torq.')
    // In place of the identity check, a phase that fails a Release build with the reason, and lets Debug through.
    const pbx = await read(root, 'ios/HelloWorld.xcodeproj/project.pbxproj')
    expect(pbx).toContain('Torq: check identity resource')
    expect(pbx).toContain(`echo 'error: react-native-torq: ${message}`)
    expect(pbx).toContain('exit 1')
    expect(pbx).toContain('*\\" DEBUG \\"*')
    const gradle = await read(root, 'android/app/build.gradle')
    expect(gradle).toContain(`throw new GradleException('react-native-torq: ${message}`)
    expect(gradle).toContain('contains("release")')
    expect(gradle).not.toContain(rnGradleLine())
  })

  test('the next prebuild that passes replaces the guard', async () => {
    const root = await makeApp('expo-59', { torq: { ...TORQ_JSON, server: null } })
    await prebuild(root)
    await writeFile(join(root, 'torq.json'), JSON.stringify(TORQ_JSON))
    await prebuild(root)
    const ready = await makeApp('expo-59')
    await prebuild(ready)
    for (const file of FILES) expect(await read(root, file)).toEqual(await read(ready, file))
  })

  test('the iOS guard fails a Release build and lets Debug through', async () => {
    const root = await makeApp('expo-59', { torq: { ...TORQ_JSON, server: null } })
    await prebuild(root)
    const pbx = await read(root, 'ios/HelloWorld.xcodeproj/project.pbxproj')
    const quoted = /shellScript = "((?:[^"\\]|\\.)*)";\n[^\n]*\n?/g
    const scripts = [...pbx.matchAll(quoted)].map((m) => JSON.parse(`"${m[1]}"`) as string)
    const guard = scripts.find((s) => s.includes('react-native-torq:')) as string
    const release = Bun.spawnSync(['sh', '-c', guard], { env: { SWIFT_ACTIVE_COMPILATION_CONDITIONS: '' } })
    expect(release.exitCode).toBe(1)
    expect(release.stdout.toString()).toContain(
      'error: react-native-torq: torq.json has no server yet. Run "torq deploy"',
    )
    const debug = Bun.spawnSync(['sh', '-c', guard], { env: { SWIFT_ACTIVE_COMPILATION_CONDITIONS: 'DEBUG' } })
    expect(debug.exitCode).toBe(0)
  })
})

describe('Expo finds the plugin', () => {
  test('require.resolve("react-native-torq/app.plugin.js") works from an app', async () => {
    const app = await mkdtemp(join(tmpdir(), 'torq-plugin-app-'))
    made.push(app)
    await mkdir(join(app, 'node_modules'), { recursive: true })
    await symlink(PACKAGE, join(app, 'node_modules/react-native-torq'), 'dir')
    await writeFile(join(app, 'package.json'), '{"name":"app"}')
    const resolved = createRequire(join(app, 'package.json')).resolve('react-native-torq/app.plugin.js')
    expect(resolved.endsWith('app.plugin.js')).toBe(true)
  })
})
