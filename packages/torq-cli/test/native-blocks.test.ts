import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rnCheckPhaseScript, rnMainApplicationEdit, rnSceneDelegateEdit } from '../src/native-blocks'

function run(env: Record<string, string>) {
  const proc = Bun.spawnSync(['sh', '-c', rnCheckPhaseScript()], {
    env: { PATH: process.env.PATH ?? '', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return { code: proc.exitCode, out: proc.stdout.toString() }
}

test('the check phase passes a Debug build, and a product with the file in either place', () => {
  const product = mkdtempSync(join(tmpdir(), 'torq-check-'))
  try {
    const base = {
      TARGET_BUILD_DIR: product,
      UNLOCALIZED_RESOURCES_FOLDER_PATH: 'App.app',
      FRAMEWORKS_FOLDER_PATH: 'App.app/Frameworks',
      SWIFT_ACTIVE_COMPILATION_CONDITIONS: '',
      GCC_PREPROCESSOR_DEFINITIONS: '',
    }
    expect(run({ ...base, SWIFT_ACTIVE_COMPILATION_CONDITIONS: 'DEBUG' }).code).toBe(0)
    expect(run({ ...base, GCC_PREPROCESSOR_DEFINITIONS: 'COCOAPODS=1 DEBUG=1' }).code).toBe(0)
    const missing = run(base)
    expect(missing.code).toBe(1)
    expect(missing.out).toContain('error: Torq: torq-binary.json is not in the app')

    const plain = join(product, 'App.app/ReactNativeTorq.bundle')
    mkdirSync(plain, { recursive: true })
    writeFileSync(join(plain, 'torq-binary.json'), '{}')
    expect(run(base).code).toBe(0)
    rmSync(join(product, 'App.app'), { recursive: true })

    const framework = join(product, 'App.app/Frameworks/ReactNativeTorq.framework/ReactNativeTorq.bundle')
    mkdirSync(framework, { recursive: true })
    writeFileSync(join(framework, 'torq-binary.json'), '{}')
    expect(run(base).code).toBe(0)
  } finally {
    rmSync(product, { recursive: true, force: true })
  }
})

test('the bare-app edits hold the lines the Expo plugin writes', async () => {
  const plugin = await Bun.file(join(import.meta.dir, '../../react-native-torq/plugin/src/withTorq.ts')).text()
  const scene = rnSceneDelegateEdit()
  expect(scene).toContain('import ReactNativeTorqLoader')
  expect(scene).toContain('override func bundleURL() -> URL? {')
  expect(scene).toContain('#if !DEBUG\n    if let url = Torq.bundleURL() { return url }\n#endif')
  expect(plugin).toContain("'    if let url = Torq.bundleURL() { return url }'")
  const application = rnMainApplicationEdit()
  expect(application).toContain('import com.margelo.nitro.torq.reactnative.Torq')
  expect(application).toContain('jsBundleFilePath = Torq.jsBundleFile(applicationContext),')
  expect(application).toContain('exceptionHandler = Torq::handleInstanceException,')
  expect(plugin).toContain('Torq.jsBundleFile(applicationContext),')
})

test('the notification blocks name what the SDKs ship', async () => {
  const {
    NOTIFICATIONS_GRADLE_PROPERTY,
    googleServicesGradle,
    googleServicesKotlin,
    messagingServiceBlock,
    nitroNotificationsAppDelegate,
    notificationChannelBlock,
    rnNotificationsAppDelegate,
  } = await import('../src/native-blocks')
  expect(NOTIFICATIONS_GRADLE_PROPERTY).toBe('torqNotifications=true')
  expect(messagingServiceBlock()).toContain('android:name="com.margelo.nitro.torq.TorqMessagingService"')
  expect(messagingServiceBlock()).toContain('com.google.firebase.MESSAGING_EVENT')
  expect(notificationChannelBlock(['alerts', 'news'])).toContain('android:value="alerts,news"')
  expect(notificationChannelBlock(['alerts', 'news'])).toContain(
    'default_notification_channel_id" android:value="alerts"',
  )
  expect(notificationChannelBlock()).toContain('android:value="default"')
  expect(googleServicesGradle().app).toBe('apply plugin: "com.google.gms.google-services"')
  expect(googleServicesGradle().root).toContain('com.google.gms:google-services:4.6.0')
  // NitroUI's Gradle files are Kotlin scripts: one line for the root `plugins { }` and one for the app's.
  expect(googleServicesKotlin().root).toBe('id("com.google.gms.google-services") version "4.6.0" apply false')
  expect(googleServicesKotlin().app).toBe('id("com.google.gms.google-services")')
  // NitroUI's calls are free functions of the `Torq` module; React Native's are on its loader's `Torq` type.
  const nitro = nitroNotificationsAppDelegate()
  expect(nitro).toContain('import Torq\n')
  expect(nitro).toContain('registerTorqNotifications()')
  expect(nitro).toContain('torqDidReceiveRemoteNotification(userInfo, fetchCompletionHandler: completionHandler)')
  const rn = rnNotificationsAppDelegate()
  expect(rn).toContain('import ReactNativeTorqLoader')
  expect(rn).toContain('Torq.registerNotifications()')
  // React Native 0.89's template `didFinishLaunching` body is the single expression `true`, which a call above it breaks.
  expect(rn).toContain('write `return true`')
  expect(nitro).not.toContain('return true')
  expect(rn).toContain('Torq.didRegisterForRemoteNotifications(deviceToken: deviceToken)')
  expect(rn).toContain('Torq.didFailToRegisterForRemoteNotifications(error: error)')
  expect(rn).toContain('if Torq.didReceiveRemoteNotification(')
  expect(rn).not.toContain('torqDid')
})

test('the printed app delegate methods fit a delegate that declares none of them', async () => {
  const { nitroNotificationsAppDelegate, rnNotificationsAppDelegate } = await import('../src/native-blocks')
  // NitroUIAppDelegate and React Native's template are `UIResponder, UIApplicationDelegate`: `override` or `super`
  // there is a compile error, and a push that is not Torq's still needs its completion handler called.
  for (const text of [nitroNotificationsAppDelegate(), rnNotificationsAppDelegate()]) {
    expect(text).not.toMatch(/override func/)
    expect(text).not.toContain('super.application')
    expect(text.split('\nfunc application(').length - 1).toBe(3)
    expect(text).toMatch(/\{ return \}\n\s+completionHandler\(\.noData\)/)
  }
})

test('the MainActivity block keeps the intent a tap arrives with', async () => {
  const { rnMainActivityNewIntent } = await import('../src/native-blocks')
  const block = rnMainActivityNewIntent()
  expect(block).toContain('override fun onNewIntent(intent: android.content.Intent) {')
  expect(block).toContain('super.onNewIntent(intent)\n  setIntent(intent)')
})
