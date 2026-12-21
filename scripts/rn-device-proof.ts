/**
 * Builds the React Native device proof (react-native.md, section 12) and prints the steps to run it by hand.
 *
 *   bun scripts/rn-device-proof.ts --platform ios|android [--work <dir>] [--port <n>] [--rebuild] [--abi <abi>] [--assets]
 *
 * It builds the proof app: the React Native 0.89 community template with the packed `react-native-torq` and `torq-cli`,
 * a legacy native module of its own, `CrashNow` (it aborts the process; React Native 0.89 loads it through its interop
 * layer), and on Android a `HeadlessJsTaskService`, `TorqProofTaskService`, that starts a foreground service so a
 * headless launch can be started from `adb`. It starts the local server (`e2e/lib/server.ts`: `wrangler dev --local`),
 * certifies the app, registers the build, and publishes six releases, each one stopped, so the steps turn one on at a
 * time: `ok`, `throw-on-render`, `crash-on-load`, `throw-at-3s`, `reject-at-start` and `throw-in-task`. Then it prints
 * the steps and keeps the server running until you stop it with Ctrl-C. It boots no simulator or emulator and installs
 * nothing on one; the steps do.
 *
 * `--work` (default `<tmp>/torq-rn-proof-<platform>`) holds the app, the packed tarballs and the build. Run again with
 * the same `--work` to start the server again and publish the six releases again without building: the server's data
 * is made new each time, so the app is certified and registered again. `--rebuild` starts from the template.
 * The script writes `.torq-rn-device-proof` into `--work` and refuses a non-empty folder without it. A non-default
 * `--work` made by an earlier version has no marker, so delete it once; the default folder gets a one-time pass.
 * `proof.env` in the work folder holds the admin token of the local server; the steps `source` it, nothing prints it.
 *
 * With `--assets` (update-assets.md, UA PR 7) the proof app is a different one: it shows an image from its own
 * `assets/proof.png` and loads a font with `expo-font`'s `useFonts`, so it carries `expo` and `expo-font` (added with
 * `install-expo-modules`). The script builds it in Release, registers the build and publishes two stopped updates:
 * `assets-same`, which changes no file, and `assets-changed`, which changes the image and adds the `Display` font. It
 * prints the relaunch and screenshot steps and keeps the server running; it does not drive a device.
 *
 * The iOS path needs Xcode, CocoaPods and a Ruby with `bundle` (put a newer Ruby first on `PATH`). The Android path
 * needs JDK 17 and the Android SDK, and builds a Release APK for one ABI (`arm64-v8a`, which an emulator on an Apple
 * silicon Mac runs; pass `--abi x86_64` for an Intel one).
 */
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { deflateSync } from 'node:zlib'
import type { TorqConfig } from '../packages/torq-cli/src/config'
import { androidManifestBlock, infoPlistBlock, rnCheckPhaseScript } from '../packages/torq-cli/src/native-blocks'

const REPO = resolve(import.meta.dir, '..')
const { values } = parseArgs({
  options: {
    platform: { type: 'string' },
    work: { type: 'string' },
    port: { type: 'string', default: '8799' },
    abi: { type: 'string', default: 'arm64-v8a' },
    rebuild: { type: 'boolean' },
    assets: { type: 'boolean' },
    help: { type: 'boolean' },
  },
})
if (values.help) {
  console.log(
    'bun scripts/rn-device-proof.ts --platform ios|android [--work <dir>] [--port <n>] [--rebuild] [--abi <abi>] [--assets]\n' +
      '  --assets   (iOS) build the assets proof app and publish an update that changes no file and one that changes an image and adds a font',
  )
  process.exit(0)
}
const PLATFORM = values.platform
if (PLATFORM !== 'ios' && PLATFORM !== 'android') throw new Error('--platform must be ios or android')
const ASSETS = values.assets === true
if (ASSETS && PLATFORM !== 'ios') throw new Error('--assets is run on iOS: pass --platform ios')
const PORT = Number(values.port)
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) throw new Error('--port must be a port from 1024 to 65535')
const WORK = resolve(values.work ?? join(tmpdir(), `torq-rn-proof-${PLATFORM}`))
process.env.TORQ_E2E_WORK = join(WORK, 'server-work') // e2e/lib/paths.ts reads it when it is imported below.
const { startServer } = await import('../e2e/lib/server')

const LOGS = join(WORK, 'logs')
const PACKS = join(WORK, 'packs')
const APP = join(WORK, 'app')
const DERIVED = join(WORK, 'DerivedData')
const BUILT = join(WORK, 'built.json')
const ENV_FILE = join(WORK, 'proof.env')
const SERVER_URL = `http://127.0.0.1:${PORT}`
const APPLICATION_ID = 'com.helloworld'
const BUNDLE_ID = 'org.reactjs.native.example.HelloWorld'
const VARIANTS = ['ok', 'throw-on-render', 'crash-on-load', 'throw-at-3s', 'reject-at-start', 'throw-in-task'] as const
const ASSET_VARIANTS = ['assets-same', 'assets-changed'] as const
/** A font whose face nobody mistakes for the system one. It is copied into the proof app and never committed. */
const FONT_SOURCE = '/System/Library/Fonts/Supplemental/Chalkduster.ttf'
let step = 0

async function sh(
  label: string,
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
): Promise<string> {
  step += 1
  const log = join(LOGS, `${String(step).padStart(2, '0')}-${label.replace(/[^a-z0-9]+/gi, '-')}.log`)
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  const code = await proc.exited
  await writeFile(log, `$ ${cmd.join(' ')}\n${stdout}\n${stderr}\n[exit ${code}]\n`)
  if (code !== 0) {
    console.error(`FAIL ${label} (exit ${code}), log ${log}\n${(stdout + stderr).slice(-2000)}`)
    throw new Error(`${label} failed`)
  }
  console.log(`ok   ${label}`)
  return stdout + stderr
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`assertion failed: ${message}`)
}

async function edit(path: string, change: (text: string) => string): Promise<void> {
  const before = await readFile(path, 'utf8')
  const after = change(before)
  assert(after !== before, `the edit changed ${path}`)
  await writeFile(path, after)
}

async function find(glob: string, cwd = APP): Promise<string> {
  const hit = (await Array.fromAsync(new Bun.Glob(glob).scan(cwd)))[0]
  assert(hit, `${glob} exists in ${cwd}`)
  return hit
}

const torqBin = join(APP, 'node_modules/.bin/torq')
const behaviorFile = join(APP, 'proof-behavior.ts')
const writeBehavior = (name: string) =>
  writeFile(
    behaviorFile,
    `// Rewritten by scripts/rn-device-proof.ts before each build and publish.\nexport const behavior: string = '${name}'\n`,
  )

/** The proof app's JavaScript: it shows the running update and does what `proof-behavior.ts` names. */
const APP_TSX = `import React from 'react'
import { AppRegistry, Button, NativeModules, StyleSheet, Text, View } from 'react-native'
import { Torq, TorqProvider, useTorq } from 'react-native-torq'
import { behavior } from './proof-behavior'

// What each release does. Everything here runs when the bundle evaluates, or later, inside the health window.
if (behavior === 'crash-on-load') NativeModules.CrashNow?.crashNow()
if (behavior === 'reject-at-start') void Promise.reject(new Error('torq proof: unhandled rejection at start'))
if (behavior === 'throw-at-3s') {
  setTimeout(() => {
    throw new Error('torq proof: throw at 3 s')
  }, 3000)
}

// A headless task (Android: \`TorqProofTaskService\`). An error from a timer reaches the global handler, as an
// uncaught error in background code does; a rejected task would only reach \`console.error\`.
AppRegistry.registerHeadlessTask('TorqProofTask', () => async () => {
  if (behavior === 'throw-in-task') {
    setTimeout(() => {
      throw new Error('torq proof: throw in a headless task')
    }, 0)
  }
  await new Promise((resolve) => setTimeout(resolve, 3000))
})

function Screen() {
  if (behavior === 'throw-on-render') throw new Error('torq proof: throw on render')
  const torq = useTorq()
  return (
    <View style={styles.container}>
      <Text style={styles.title}>Torq proof: {behavior}</Text>
      <Text testID="update-id" style={styles.line}>
        __torqUpdateId: {String(globalThis.__torqUpdateId ?? 'embedded')}
      </Text>
      <Text style={styles.line}>status: {torq.status}</Text>
      <Text style={styles.line}>pending update: {torq.pendingUpdate === null ? 'none' : 'staged'}</Text>
      <Button title="Torq.checkForUpdate()" onPress={() => void Torq.checkForUpdate()} />
      <Button title="Torq.reload()" onPress={() => Torq.reload()} />
    </View>
  )
}

export default function App() {
  return (
    <TorqProvider>
      <Screen />
    </TorqProvider>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
  title: { fontSize: 22, fontWeight: '600' },
  line: { fontSize: 15 },
})
`

/**
 * The `--assets` proof app: an image from the app's own folder, a font from \`useFonts\`, the running update id and the
 * install report. \`proof-fonts.ts\` is rewritten per publish: it names no font in the build and the \`Display\` font in
 * \`assets-changed\`.
 */
const ASSETS_APP_TSX = `import React from 'react'
import { Image, StyleSheet, Text, View } from 'react-native'
import { useFonts } from 'expo-font'
import { Torq, TorqProvider } from 'react-native-torq'
import { behavior } from './proof-behavior'
import { fonts } from './proof-fonts'

function Screen() {
  const [loaded] = useFonts(fonts)
  const report = Torq.getLastInstallReport()
  return (
    <View style={styles.container}>
      <Text style={styles.title}>Torq assets proof: {behavior}</Text>
      <Text testID="update-id" style={styles.line}>
        __torqUpdateId: {String(globalThis.__torqUpdateId ?? 'embedded')}
      </Text>
      <Image source={require('./assets/proof.png')} style={styles.image} />
      <Text style={[styles.display, loaded && 'Display' in fonts ? { fontFamily: 'Display' } : null]}>
        Set in Display
      </Text>
      <Text style={styles.line}>install: {JSON.stringify(report?.install ?? null)}</Text>
    </View>
  )
}

export default function App() {
  return (
    <TorqProvider>
      <Screen />
    </TorqProvider>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
  title: { fontSize: 20, fontWeight: '600' },
  line: { fontSize: 14 },
  image: { width: 160, height: 160 },
  display: { fontSize: 34 },
})
`

/** A solid PNG of one colour, for the proof's image: the update changes its bytes and so its colour. */
function png(width: number, height: number, [red, green, blue]: [number, number, number]): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff
    for (const byte of bytes) c = (crcTable[(c ^ byte) & 0xff] as number) ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 2, 0, 0, 0], 8)
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.from(Array.from({ length: width }, () => [red, green, blue]).flat()),
  ])
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const writeFonts = (named: boolean) =>
  writeFile(
    join(APP, 'proof-fonts.ts'),
    named
      ? `// Rewritten by scripts/rn-device-proof.ts before each build and publish.\nexport const fonts = { Display: require('./assets/Display.ttf') }\n`
      : `// Rewritten by scripts/rn-device-proof.ts before each build and publish.\nexport const fonts: Record<string, never> = {}\n`,
  )

const CRASH_NOW_M = `#import <React/RCTBridgeModule.h>

// A legacy native module with no TurboModule spec, which React Native 0.89 loads through its interop layer. It ends the
// process the way a native crash does, so the proof can see an update that kills the app while its bundle evaluates.
@interface CrashNow : NSObject <RCTBridgeModule>
@end

@implementation CrashNow
RCT_EXPORT_MODULE()
RCT_EXPORT_METHOD(crashNow)
{
  abort();
}
@end
`

const CRASH_NOW_KT = `package com.helloworld

import android.os.Process
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.uimanager.ViewManager

// A legacy native module with no TurboModule spec, which React Native 0.89 loads through its interop layer. It ends the
// process the way a native crash does.
class CrashNowModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName() = "CrashNow"

  @ReactMethod
  fun crashNow() {
    Process.killProcess(Process.myPid())
  }
}

class CrashNowPackage : ReactPackage {
  override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(CrashNowModule(context))

  override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
`

const PROOF_SERVICE_KT = `package com.helloworld

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Notification
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import com.facebook.react.HeadlessJsTaskService
import com.facebook.react.bridge.Arguments
import com.facebook.react.jstasks.HeadlessJsTaskConfig

// Starts the app headless, the way a push handler or a background library does: a foreground service that runs the
// JavaScript task \`TorqProofTask\` with no activity. Start it with
//   adb shell am start-foreground-service -n ${APPLICATION_ID}/.TorqProofTaskService
class TorqProofTaskService : HeadlessJsTaskService() {
  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val manager = getSystemService(NotificationManager::class.java)
    manager.createNotificationChannel(NotificationChannel("torq-proof", "Torq proof", NotificationManager.IMPORTANCE_LOW))
    val notification = Notification.Builder(this, "torq-proof").setContentTitle("Torq proof task").setSmallIcon(android.R.drawable.ic_dialog_info).build()
    if (Build.VERSION.SDK_INT >= 29) {
      startForeground(1, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
    } else {
      startForeground(1, notification)
    }
    return super.onStartCommand(intent, flags, startId)
  }

  override fun getTaskConfig(intent: Intent?): HeadlessJsTaskConfig? =
    HeadlessJsTaskConfig("TorqProofTask", Arguments.createMap(), 10000, true)
}
`

async function commitAll(message: string): Promise<void> {
  const git = (label: string, ...args: string[]) =>
    sh(`git ${label}`, ['git', '-c', 'user.name=torq', '-c', 'user.email=torq@example.com', ...args], { cwd: APP })
  if (!existsSync(join(APP, '.git'))) await git('init', 'init', '--quiet', '-b', 'main')
  await git('add', 'add', '-A')
  await git('commit', 'commit', '--quiet', '--allow-empty', '-m', message)
}

/** The app as the template has it, with the packed packages, the proof's JavaScript and `torq init` done. */
async function createApp(): Promise<void> {
  await rm(APP, { recursive: true, force: true })
  await sh('pack the packages', ['bun', join(REPO, 'scripts/pack.ts'), '--out', PACKS])
  const tarballs = await readdir(PACKS)
  const tarball = (prefix: string) => {
    const hit = tarballs.find((file) => file.startsWith(`${prefix}-`) && file.endsWith('.tgz'))
    assert(hit, `${prefix} tarball in ${PACKS}`)
    return join(PACKS, hit)
  }
  const templates = join(WORK, 'template')
  await rm(templates, { recursive: true, force: true })
  await mkdir(templates, { recursive: true })
  await sh('npm pack the template', [
    'npm',
    'pack',
    '@react-native-community/template@0.89.0',
    '--pack-destination',
    templates,
  ])
  const archive = (await readdir(templates)).find((file) => file.endsWith('.tgz'))
  assert(archive, 'the template tarball was downloaded')
  await sh('unpack the template', ['tar', '-xzf', join(templates, archive), '-C', templates])
  await mkdir(APP, { recursive: true })
  await sh('copy template/', ['cp', '-R', `${join(templates, 'package/template')}/.`, APP])
  // npm does not pack dot files; `react-native init` renames these.
  await rename(join(APP, '_gitignore'), join(APP, '.gitignore'))
  if (existsSync(join(APP, 'ios/_xcode.env'))) await rename(join(APP, 'ios/_xcode.env'), join(APP, 'ios/.xcode.env'))

  await sh('npm install', ['npm', 'install', '--no-audit', '--no-fund'], { cwd: APP })
  await sh(
    'npm install react-native-torq tarball',
    ['npm', 'install', '--no-audit', '--no-fund', tarball('react-native-torq'), 'react-native-nitro-modules@0.37.2'],
    { cwd: APP },
  )
  await sh(
    'npm install torq-cli tarball',
    ['npm', 'install', '--no-audit', '--no-fund', '--save-dev', tarball('torq-cli')],
    { cwd: APP },
  )

  // The proof's JavaScript. `react-native-torq` is first in \`index.js\`, so its error capture is in place before the app runs.
  if (ASSETS) {
    // `useFonts` is expo-font's, so the bare app gets the Expo modules (SDK 59 pairs with React Native 0.89).
    // install-expo-modules 0.18.3 refuses React Native 0.89 (it knows no SDK 59); 0.19.0 installs it.
    await sh(
      'npm install expo and expo-font',
      ['npm', 'install', '--no-audit', '--no-fund', 'expo@~59.0.0', 'expo-font@~59.0.0'],
      { cwd: APP },
    )
    await sh('install-expo-modules', ['npx', '--yes', 'install-expo-modules@0.19.0', '--non-interactive'], { cwd: APP })
    await mkdir(join(APP, 'assets'), { recursive: true })
    await writeFile(join(APP, 'assets/proof.png'), png(160, 160, [200, 40, 40]))
    await writeFonts(false)
  }
  await writeFile(join(APP, 'App.tsx'), ASSETS ? ASSETS_APP_TSX : APP_TSX)
  await writeBehavior('embedded')
  await edit(join(APP, 'index.js'), (text) => `import 'react-native-torq';\n${text}`)

  await sh('torq init', [torqBin, 'init', '--no-install'], { cwd: APP })
  const config = await readConfig()
  assert(config.framework === 'react-native', 'torq init wrote framework react-native')
  await writeConfig({ ...config, server: SERVER_URL, console: SERVER_URL })
}

const readConfig = async () => JSON.parse(await readFile(join(APP, 'torq.json'), 'utf8')) as TorqConfig
const writeConfig = (config: TorqConfig) => writeFile(join(APP, 'torq.json'), `${JSON.stringify(config, null, 2)}\n`)

/** The native config block `torq deploy` prints, then the client setup of react-native.md (sections 4 and 5), then the build. */
async function buildApp(local: { serverKey: string; token: string }): Promise<string> {
  // The block needs the minimum statement sequence `torq keys certify` writes, so certify first.
  const env = { TORQ_ADMIN_TOKEN: local.token }
  await writeFile(join(APP, '.torq/server-key.pub'), `${local.serverKey}\n`)
  await sh('torq keys certify', [torqBin, 'keys', 'certify'], { cwd: APP, env })
  const config = await readConfig()
  const keys = (await readFile(join(APP, '.torq/public-key.txt'), 'utf8'))
    .split('\n')
    .filter((line) => line.trim() !== '')
  return PLATFORM === 'ios' ? await buildIos(config, keys, env) : await buildAndroid(config, keys, env)
}

async function buildIos(config: TorqConfig, keys: string[], env: Record<string, string>): Promise<string> {
  const ios = join(APP, 'ios')
  const gems = { BUNDLE_PATH: join(WORK, 'gems'), BUNDLE_GEMFILE: join(APP, 'Gemfile') }
  const block = infoPlistBlock(config, SERVER_URL, keys)
  await edit(join(ios, 'HelloWorld/Info.plist'), (text) => {
    const end = text.lastIndexOf('</dict>')
    return `${text.slice(0, end)}${block}\n${text.slice(end)}`
  })
  // install-expo-modules (`--assets`) moves `bundleURL()` from the scene delegate to the app delegate's
  // `ReactNativeDelegate`, with the same Release line.
  const delegate = ASSETS ? 'AppDelegate.swift' : 'SceneDelegate.swift'
  await edit(join(ios, 'HelloWorld', delegate), (text) =>
    text
      .replace('import React\n', 'import React\nimport ReactNativeTorqLoader\n')
      .replace(
        '    Bundle.main.url(forResource: "main", withExtension: "jsbundle")\n',
        '    Torq.bundleURL() ?? Bundle.main.url(forResource: "main", withExtension: "jsbundle")\n',
      ),
  )
  await writeFile(join(ios, 'HelloWorld/CrashNow.m'), CRASH_NOW_M)
  const checkScript = join(WORK, 'torq-check-phase.sh')
  await writeFile(checkScript, rnCheckPhaseScript())
  await sh('bundle install', ['bundle', 'install'], { cwd: APP, env: gems })
  await sh('bundle exec pod install', ['bundle', 'exec', 'pod', 'install'], { cwd: ios, env: gems })
  // The check phase goes in after `pod install`, so it is the last phase of the app target; CrashNow.m joins its sources.
  await sh(
    'xcodeproj edit',
    [
      'bundle',
      'exec',
      'ruby',
      '-e',
      `
      require 'xcodeproj'
      project = Xcodeproj::Project.open(File.join(ARGV[0], 'HelloWorld.xcodeproj'))
      target = project.targets.find { |t| t.name == 'HelloWorld' }
      target.add_file_references([project.main_group.new_file('HelloWorld/CrashNow.m')])
      phase = target.new_shell_script_build_phase('Torq: check identity resource')
      phase.shell_script = File.read(ARGV[1])
      project.save
    `,
      ios,
      checkScript,
    ],
    { cwd: APP, env: gems },
  )
  await commitAll('the proof app, as built')
  await rm(DERIVED, { recursive: true, force: true })
  await sh(
    'xcodebuild Release iphonesimulator',
    [
      'xcodebuild',
      '-workspace',
      'ios/HelloWorld.xcworkspace',
      '-scheme',
      'HelloWorld',
      '-configuration',
      'Release',
      '-sdk',
      'iphonesimulator',
      '-derivedDataPath',
      DERIVED,
      'ARCHS=arm64',
      'ONLY_ACTIVE_ARCH=YES',
    ],
    { cwd: APP, env: { ...gems, ...env } },
  )
  const product = join(DERIVED, 'Build/Products/Release-iphonesimulator/HelloWorld.app')
  assert(existsSync(product), `the build made ${product}`)
  return product
}

async function buildAndroid(config: TorqConfig, keys: string[], env: Record<string, string>): Promise<string> {
  const block = androidManifestBlock(config, SERVER_URL, keys)
  const manifest = join(APP, 'android/app/src/main/AndroidManifest.xml')
  await edit(manifest, (text) =>
    text
      // The local server speaks plain HTTP, over `adb reverse`.
      .replace('android:usesCleartextTraffic="${usesCleartextTraffic}"', 'android:usesCleartextTraffic="true"')
      .replace(
        '<uses-permission android:name="android.permission.INTERNET" />',
        [
          '<uses-permission android:name="android.permission.INTERNET" />',
          '    <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />',
          '    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_DATA_SYNC" />',
          // HeadlessJsTaskService holds a wake lock while the task runs.
          '    <uses-permission android:name="android.permission.WAKE_LOCK" />',
        ].join('\n'),
      )
      .replace(
        /(<application[^>]*>)/,
        `$1\n${block
          .split('\n')
          .map((line) => `      ${line}`)
          .join(
            '\n',
          )}\n      <service android:name=".TorqProofTaskService" android:exported="true" android:foregroundServiceType="dataSync" />`,
      ),
  )
  const application = await find('android/app/src/main/java/**/MainApplication.kt')
  const folder = join(APP, application, '..')
  await writeFile(join(folder, 'CrashNow.kt'), CRASH_NOW_KT)
  await writeFile(join(folder, 'TorqProofTaskService.kt'), PROOF_SERVICE_KT)
  await edit(join(APP, application), (text) =>
    text
      .replace(
        'import android.app.Application\n',
        'import android.app.Application\nimport com.margelo.nitro.torq.reactnative.Torq\n',
      )
      .replace(
        /( *)context = applicationContext,\n/,
        '$1context = applicationContext,\n$1jsBundleFilePath = Torq.jsBundleFile(applicationContext),\n$1exceptionHandler = Torq::handleInstanceException,\n',
      )
      .replace('// add(MyReactNativePackage())', 'add(CrashNowPackage())'),
  )
  await commitAll('the proof app, as built')
  await sh('gradlew assembleRelease', ['./gradlew', 'assembleRelease', `-PreactNativeArchitectures=${values.abi}`], {
    cwd: join(APP, 'android'),
    env,
  })
  const apk = join(APP, 'android/app/build/outputs/apk/release/app-release.apk')
  assert(existsSync(apk), 'the release APK exists')
  const listing = await sh('list the APK', ['unzip', '-Z1', apk])
  assert(listing.split('\n').includes('assets/torq-binary.json'), 'the APK holds assets/torq-binary.json')
  return apk
}

interface Published {
  name: string
  id: string
  label: string
}

/** Registers the build, then publishes each variant stopped. The first run's embedded bundle is what `register` compares. */
async function publishVariants(env: Record<string, string>, product: string): Promise<Published[]> {
  await writeBehavior('embedded')
  if (ASSETS) await assetState('embedded')
  const register = async (extra: string[]) =>
    sh(
      `torq binaries register${extra.length > 0 ? ' (parity skipped)' : ''}`,
      [torqBin, 'binaries', 'register', product, ...extra],
      {
        cwd: APP,
        env,
      },
    )
  await register([]).catch(async () => {
    console.error('NOTE: register refused the build; registering again with --skip-bundle-parity to go on')
    await register(['--skip-bundle-parity'])
  })
  const published: Published[] = []
  for (const name of ASSETS ? ASSET_VARIANTS : VARIANTS) {
    await writeBehavior(name)
    if (ASSETS) await assetState(name === 'assets-changed' ? 'changed' : 'embedded')
    const out = await sh(
      `torq publish ${name}`,
      [torqBin, 'publish', '--platform', PLATFORM as string, '--stopped', '--message', `proof: ${name}`],
      { cwd: APP, env },
    )
    const found = /Published \w+ release (?:v(\d+) \()?([0-9a-f-]{36})/.exec(out)
    assert(found?.[2], `torq publish printed a release id for ${name}:\n${out}`)
    published.push({ name, id: found[2], label: found[1] ? `v${found[1]}` : found[2] })
  }
  await writeBehavior('embedded')
  if (ASSETS) await assetState('embedded')
  return published
}

/** The proof app's files: the build's (a red image, no font) or `assets-changed` (a blue image and the Display font). */
async function assetState(which: 'embedded' | 'changed'): Promise<void> {
  await writeFile(join(APP, 'assets/proof.png'), png(160, 160, which === 'changed' ? [40, 60, 200] : [200, 40, 40]))
  if (which === 'changed') {
    assert(existsSync(FONT_SOURCE), `${FONT_SOURCE} exists (the proof loads a system font)`)
    await copyFile(FONT_SOURCE, join(APP, 'assets/Display.ttf'))
  } else {
    await rm(join(APP, 'assets/Display.ttf'), { force: true })
  }
  await writeFonts(which === 'changed')
}

function steps(published: Published[], product: string): string[] {
  const rel = (name: string) => published.find((p) => p.name === name) as Published
  const torq = `cd ${APP} && source ${ENV_FILE} && ./node_modules/.bin/torq`
  // A release published `--stopped` keeps the 1% it was stored with, so turning it on also raises it to every device.
  const enable = (name: string) =>
    `${torq} rollout ${rel(name).label} --platform ${PLATFORM} --resume && ./node_modules/.bin/torq rollout ${rel(name).label} --platform ${PLATFORM} --percent 100`
  const disable = (name: string) => `${torq} rollout ${rel(name).label} --platform ${PLATFORM} --stop`
  const errors = (name: string) => `${torq} insights --platform ${PLATFORM} --release ${rel(name).label} --errors`
  const events = (name: string) => `${torq} insights --platform ${PLATFORM} --release ${rel(name).label}`
  const out: string[] = []
  const say = (...lines: string[]) => out.push(...lines)
  if (ASSETS) {
    say(
      'Releases (both stopped; each step turns one on):',
      ...published.map((p) => `  ${p.label.padEnd(5)} ${p.id}  ${p.name}`),
      '',
      'Every command below is run in a shell of your own. `source proof.env` sets TORQ_ADMIN_TOKEN; nothing prints it.',
      '',
      `iOS Simulator, one Release run. Product: ${product}`,
      '  Setup: pick one simulator you own, then',
      `    xcrun simctl install <udid> ${product}`,
      `    xcrun simctl launch <udid> ${BUNDLE_ID}`,
      `    xcrun simctl terminate <udid> ${BUNDLE_ID}    # to end a launch`,
      '    xcrun simctl io <udid> screenshot <file>.png    # a screenshot, for each check below',
      '',
      '  1. The embedded bundle\'s image shows. Launch the app: a red square, "__torqUpdateId: embedded", "install: null".',
      '',
      '  2. An update that changes no asset still shows the same image (the resolver).',
      `       ${enable('assets-same')}`,
      '     Launch the app (it stages the update), terminate it, launch it again: "__torqUpdateId" is the update id of',
      `     ${rel('assets-same').id}, the red square still shows, and the last line reads install: {"outcome":"staged"}.`,
      `       ${disable('assets-same')}`,
      '',
      '  3. An update with a changed image and a new `useFonts` font shows both, read from torq/assets/.',
      `       ${enable('assets-changed')}`,
      '     Launch, terminate, launch: the update id is that of ' +
        rel('assets-changed').id +
        ', the square is blue and',
      '     "Set in Display" is set in Chalkduster. The files are in the app\'s data folder:',
      `       find "$(xcrun simctl get_app_container <udid> ${BUNDLE_ID} data)" -path '*torq/assets/*'`,
      '     The last line reads install: {"outcome":"staged"} (Torq.getLastInstallReport()).',
      `       ${events('assets-changed')}`,
      `       ${disable('assets-changed')}`,
      '',
      `Left for the record: \`${torq} releases --platform ${PLATFORM}\` lists the releases; Ctrl-C in this terminal stops the local server.`,
      'This run is "simulator, not a phone"; Android is not run on a device.',
    )
    return out
  }
  say(
    `Releases (all stopped; each step turns one on and, when it is done, stops it again):`,
    ...published.map((p) => `  ${p.label.padEnd(5)} ${p.id}  ${p.name}`),
    '',
    'Every command below is run in a shell of your own. `source proof.env` sets TORQ_ADMIN_TOKEN; nothing prints it.',
    '',
  )
  if (PLATFORM === 'ios') {
    say(
      `iOS Simulator, one Release run. Product: ${product}`,
      '  Setup: pick one simulator you own, then',
      `    xcrun simctl install <udid> ${product}`,
      `    xcrun simctl spawn <udid> log stream --level info --predicate 'subsystem == "dev.torq"'    # keep it open`,
      `    xcrun simctl launch <udid> ${BUNDLE_ID}`,
      '    xcrun simctl terminate <udid> ' + BUNDLE_ID + '    # to end a launch',
      '',
      '  1. Cold start. Launch the app. The log shows',
      '       counted=<bool> scenes=<n> foregroundScenes=<n> sceneConnecting=<bool> applicationState=<state>',
      '     and, when that says counted=false, then `counted=true at willEnterForeground` (or `at didActivate`).',
      '     Write down the values at the load. The launch must end counted, once.',
      '     The screen shows "__torqUpdateId: embedded".',
      '',
      '  2. An update applies on the next launch, and Torq.reload() applies a staged one in place.',
      `       ${enable('ok')}`,
      '     Launch the app (it stages the update), terminate it, launch it again: the screen shows the update id of',
      `     ${rel('ok').id}. Wait 5 seconds so its window passes.`,
      `       ${events('ok')}      # applied, active`,
      '',
      '  3. An update that throws on render is rolled back in place and never offered again (JavaScript crash).',
      `       ${enable('throw-on-render')}`,
      '     Launch the app (it stages the update, the screen still shows the `ok` id), then tap "Torq.reload()". The update',
      '     runs, throws on render and the app returns to the `ok` bundle in the same process (no relaunch). Launch again:',
      '     the update is not offered again.',
      `       ${errors('throw-on-render')}`,
      '     The js_error event carries frames of the form `address at <file>:1:<offset>`, from bytecode version 99 (R15).',
      `       ${disable('throw-on-render')}`,
      '',
      '  4. An update that calls crashNow() while its bundle evaluates is rolled back after one launch with not_marked (native crash).',
      `       ${enable('crash-on-load')}`,
      '     Launch the app (stages), terminate it, launch it (the process aborts while the bundle evaluates), launch again:',
      '     the app runs the `ok` bundle.',
      `       ${events('crash-on-load')}      # failed with reason not_marked, once`,
      `       ${disable('crash-on-load')}`,
      '',
      '  5. An unhandled rejection arrives as a js_error event, and the update is confirmed (R19).',
      `       ${enable('reject-at-start')}`,
      '     Launch the app (stages), terminate it, launch it, wait 6 seconds. The update stays.',
      `       ${errors('reject-at-start')}      # a js_error event`,
      `       ${events('reject-at-start')}      # applied, and no failed event`,
      `       ${disable('reject-at-start')}`,
    )
  } else {
    say(
      `Android emulator, one run on its own, a Release APK. Product: ${product}`,
      '  Setup: pick one emulator you own (adb -s <serial> for each command), then',
      `    adb reverse tcp:${PORT} tcp:${PORT}`,
      `    adb install -r ${product}`,
      `    adb logcat -s Torq:I Torq:W Torq:E ReactNativeJS:V    # keep it open`,
      `    adb shell am start -n ${APPLICATION_ID}/.MainActivity`,
      `    adb shell am force-stop ${APPLICATION_ID}    # to end a launch`,
      '',
      '  1. A headless launch that throws, then a UI launch.',
      `       ${enable('throw-in-task')}`,
      '     Launch the app once (it stages the update) and stop it. Then start the headless service:',
      `       adb shell am start-foreground-service -n ${APPLICATION_ID}/.TorqProofTaskService`,
      "     The log shows `counted=false activity=none`, then the error, which React Native's own handler turns into the",
      '     end of the process (Android may restart the service once). Stop it, then launch the app (the UI launch counts),',
      '     wait 6 seconds and launch it again. The queued js_error events arrive, and the update is kept and confirmed:',
      `       adb shell am stopservice -n ${APPLICATION_ID}/.TorqProofTaskService; adb shell am force-stop ${APPLICATION_ID}`,
      `       ${errors('throw-in-task')}      # js_error events with frames, from the headless launch`,
      `       ${events('throw-in-task')}      # applied, and no failed event`,
      `       ${disable('throw-in-task')}`,
      '',
      '  2. The background-rollback case: the app goes home at 2 s and the update throws at 3 s.',
      `       ${enable('throw-at-3s')}`,
      '     Launch the app (stages) and stop it. Then, in one line:',
      `       adb shell am start -n ${APPLICATION_ID}/.MainActivity && sleep 2 && adb shell input keyevent KEYCODE_HOME`,
      `     Wait 5 seconds. Where Android freezes a background process (Android 16 does), the timer has not run and`,
      `     \`adb shell pidof ${APPLICATION_ID}\` still prints a pid; elsewhere the process is gone and was not relaunched.`,
      '     Launch the app: where it was frozen, the update throws now and the app restarts once; either way it ends on',
      '     the previous bundle (the screen shows "Torq proof: embedded" or the `ok` id).',
      `       ${events('throw-at-3s')}      # failed with reason js_error, once`,
      `       ${disable('throw-at-3s')}`,
    )
  }
  say(
    '',
    `Left for the record: \`${torq} releases --platform ${PLATFORM}\` lists the releases; Ctrl-C in this terminal stops the local server.`,
    'To start the server again and publish the six releases again without building, run this script again with the same --work.',
    '',
    'PR 11 labels this run "simulator, not a phone" (iOS) or "emulator, not a phone" (Android). Not run on a device: Expo apps,',
    'iOS headless launches, phones.',
  )
  return out
}

// This script deletes folders inside --work (app, template, DerivedData, logs), so refuse a folder that is not empty and
// holds no marker file. The default folder made by an earlier version has no marker, so it is accepted once when it has
// a `logs/` folder.
const MARKER = join(WORK, '.torq-rn-device-proof')
if (existsSync(WORK) && (await readdir(WORK)).length > 0 && !existsSync(MARKER)) {
  if (!(values.work === undefined && existsSync(LOGS)))
    throw new Error(
      `${WORK} is not empty and has no .torq-rn-device-proof marker, so it is not a proof folder. Delete it or pass an empty or new --work`,
    )
}
await mkdir(WORK, { recursive: true })
await writeFile(
  MARKER,
  'Made by scripts/rn-device-proof.ts. The script deletes app, template, DerivedData and logs here.\n',
)
await rm(LOGS, { recursive: true, force: true })
await mkdir(LOGS, { recursive: true })

// The app's `torq.json` names this port, so the server has to come up on it.
const local = await startServer({ port: PORT })
let product: string
try {
  const built = existsSync(BUILT) && !values.rebuild
  if (built) {
    const record = JSON.parse(await readFile(BUILT, 'utf8')) as { product: string; assets?: boolean }
    assert(
      (record.assets === true) === ASSETS,
      `the build in ${WORK} is the ${record.assets === true ? 'assets' : 'plain'} app; run with --rebuild, or give --work another folder`,
    )
    product = record.product
    assert(existsSync(product), `the build ${product} is still there; run with --rebuild to make it again`)
    // The server is new, so it needs the app's statement again (the build's own floor is lower, which is fine).
    await writeFile(join(APP, '.torq/server-key.pub'), `${local.serverKey}\n`)
    await sh('torq keys certify', [torqBin, 'keys', 'certify'], { cwd: APP, env: { TORQ_ADMIN_TOKEN: local.token } })
  } else {
    await createApp()
    product = await buildApp(local)
    await writeFile(BUILT, `${JSON.stringify({ platform: PLATFORM, product, assets: ASSETS }, null, 2)}\n`)
  }
  await writeFile(ENV_FILE, `export TORQ_ADMIN_TOKEN=${local.token}\n`)
  await chmod(ENV_FILE, 0o600)
  const published = await publishVariants({ TORQ_ADMIN_TOKEN: local.token }, product)
  console.log(`\nThe local server is ${SERVER_URL} (wrangler dev --local). The proof app is ${product}.\n`)
  console.log(steps(published, product).join('\n'))
  console.log('\nServer running. Ctrl-C to stop it.')
  await new Promise<void>((done) => {
    process.once('SIGINT', done)
    process.once('SIGTERM', done)
  })
} finally {
  await local.stop()
}
process.exit(0)
