/**
 * Install smoke test: installs the packed tarballs into a fresh NitroUI app the way a user would,
 * then runs the type check, `torq init`, `torq doctor`, `torq publish --dry-run` and `nitro-ui prepare`, and
 * writes a Docker target's folder with `torq init --target docker` and `torq deploy`.
 * Nothing is published; a local `wrangler dev` server stands in for the user's Worker.
 *
 *   bun scripts/pack-smoke.ts [--packs <dir>] [--work <dir>] [--no-pack] [--native ios|android]
 *                             [--framework nitro-ui|react-native] [--expo 58|59] [--rn 0.88] [--assets]
 *                             [--abi x86_64|arm64-v8a]
 *
 * With `--framework react-native` it installs `react-native-torq` and `torq-cli` into a fresh React Native 0.89 app (the
 * community template) and bundles it with Metro, which checks that the package's TypeScript and its imports resolve.
 * Against the local server it then runs `torq init`, `torq keys certify`, `torq doctor` and `torq publish --dry-run` for
 * both platforms (react-native.md, "PR 7"). It runs none of the NitroUI steps below. With `--native android` it also makes the `MainApplication.kt` edit of the design
 * (react-native.md, section 5) and builds a Release APK, which must hold `assets/torq-binary.json`. With `--native ios`
 * it makes the client-setup changes, runs `bundle install` and `bundle exec pod install`, and builds the app for the
 * iphonesimulator SDK in Release twice (the plan's "PR 5b"): as the template has it, and with
 * `use_frameworks! :linkage => :static`. (A build with the app target's user-script sandboxing on is not run: React
 * Native's own bundle phase fails under it on the 0.89 template.) Each product must hold `torq-binary.json`. It boots
 * no simulator. It needs CocoaPods and a Ruby with `bundle`; put a newer Ruby first on `PATH` when the system one is
 * too old.
 *
 * With `--expo 58|59` (React Native only) the app is the Expo bare template of that SDK
 * (`expo-template-bare-minimum@58.0.38` or `@59.0.3`) instead of the community template. The plugin goes into
 * `app.json`, `torq init` writes `torq.json` with the public keys, and `npx expo prebuild --clean` runs twice: the
 * second run must leave the first run's files as they are (`git diff` is empty), and they must hold the plugin's edits.
 * `--native` then builds what prebuild wrote, with no client-setup edit of the script's own (react-native.md, "PR 6").
 * With `--native ios`, the identity resource of each Release build must hold the framework id that `torq doctor`
 * printed just before it.
 *
 * With `--rn 0.88` (React Native only, not with `--expo`) the app is the community template of React Native 0.88
 * (`@react-native-community/template@0.88.2`), the oldest version `react-native-torq` supports, instead of 0.89
 * (react-native.md, "PR 11"). Everything else is the same.
 *
 * With `--assets` (NitroUI, with `--native ios`) it goes on after the Release build to prove an update that ships a
 * font: it writes `console` into `torq.json` beside `server`, registers the simulator build, adds `Display.otf` (a font
 * the binary lacks) and a text set in it to the app code, runs `torq publish --platform ios` against the local server,
 * prints the steps to install the build on an iOS Simulator, relaunch it and take a screenshot, and keeps the server
 * running until Ctrl-C. It boots no simulator.
 *
 * With --native it then makes the client-setup changes (the config blocks, the iOS loader or the Android activity, and
 * TorqProvider) and compiles a Release build of the app for that platform. The Swift and Kotlin tests compile only the
 * store and verification files; the rest of the native module (HybridTorq, TorqLoader, TorqActivity, TorqScreenshot)
 * is compiled only inside an app, so this is the check that it still builds against NitroUI. iOS needs macOS and
 * Xcode; Android needs JDK 17 and the Android SDK.
 *
 * With `--notifications` (needs `--native`) the app also receives push (notifications.md, section 7): the Android build
 * sets `torqNotifications=true`, adds the Google services plugin and a stub `google-services.json` whose package name is
 * the app id, and the APK's dex files must hold Firebase Messaging and Torq's messaging service; without the flag they
 * must hold no `com.google.firebase.messaging` class. React Native only for now: NitroUI's push wiring comes with
 * NitroUI's OTA provider release. An Expo app gets the plugin option `notifications`. With
 * `--expo-notifications` (Expo only) the app also installs `expo-notifications`, so Torq is in `external` mode: its
 * messaging service must be in neither the manifest nor the APK, and the app delegate has no Torq push call.
 *
 * `--abi` (with `--native android`) is the one ABI every Android step builds, `arm64-v8a` unless given.
 *
 * With `--native android` (NitroUI, React Native and Expo), it also runs `torq build --platform
 * android` on the app, in addition to the Gradle calls above (ship.md, "PR 8"): a keystore made here with `keytool` is
 * imported with `torq credentials import-android`, and the build must be signed with it and registered on the local server.
 *
 * It then runs `torq sim build` (simulators.md, "PR 2"): the framework id must equal the one `torq doctor` prints, the
 * APK must hold the overlay's values, no tracked file may change, and a second run must build nothing. No emulator boots.
 *
 * Without --no-pack it first runs scripts/pack.ts into --packs (default dist/packs).
 * Needs bun 1.4 and network access to the npm registry (create-nitro-ui@0.3.0 and its dependencies).
 */
import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const REPO = resolve(import.meta.dir, '..')
/** The Expo bare template of each SDK the plugin supports (react-native.md, "PR 6"). */
const EXPO_TEMPLATES = { '58': '58.0.38', '59': '59.0.3' } as const
/** A 1x1 PNG the React Native smoke app requires, so its Android release build has an asset to index. */
const SMOKE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const { values } = parseArgs({
  options: {
    packs: { type: 'string' },
    work: { type: 'string' },
    'no-pack': { type: 'boolean' },
    native: { type: 'string' },
    framework: { type: 'string', default: 'nitro-ui' },
    expo: { type: 'string' },
    rn: { type: 'string' },
    assets: { type: 'boolean' },
    notifications: { type: 'boolean' },
    'expo-notifications': { type: 'boolean' },
    abi: { type: 'string' },
  },
})
const FRAMEWORK = values.framework
if (FRAMEWORK !== 'nitro-ui' && FRAMEWORK !== 'react-native')
  throw new Error('--framework must be nitro-ui or react-native')
const EXPO = values.expo
if (EXPO !== undefined && EXPO !== '58' && EXPO !== '59') throw new Error('--expo must be 58 or 59')
if (EXPO !== undefined && FRAMEWORK !== 'react-native') throw new Error('--expo needs --framework react-native')
const RN = values.rn
if (RN !== undefined && RN !== '0.88') throw new Error('--rn must be 0.88')
if (RN !== undefined && FRAMEWORK !== 'react-native') throw new Error('--rn needs --framework react-native')
if (RN !== undefined && EXPO !== undefined) throw new Error('--rn and --expo cannot be used together')
const NATIVE = values.native
if (NATIVE !== undefined && NATIVE !== 'ios' && NATIVE !== 'android') throw new Error('--native must be ios or android')
if (values.abi !== undefined && NATIVE !== 'android') throw new Error('--abi needs --native android')
/** The one ABI the Android steps build: it keeps them short, and the generated code compiles the same for each. */
const ABI = values.abi ?? 'arm64-v8a'
if (ABI !== 'x86_64' && ABI !== 'arm64-v8a') throw new Error('--abi must be x86_64 or arm64-v8a')
const ASSETS = values.assets === true
if (ASSETS && (NATIVE !== 'ios' || FRAMEWORK !== 'nitro-ui'))
  throw new Error('--assets needs --native ios, for a NitroUI app')
const NOTIFICATIONS = values.notifications === true
const EXPO_NOTIFICATIONS = values['expo-notifications'] === true
if (NOTIFICATIONS && NATIVE === undefined) throw new Error('--notifications needs --native')
// NitroUI's push wiring needs the OTA provider release of NitroUI (0.7.0); it comes with that change.
if (NOTIFICATIONS && FRAMEWORK !== 'react-native') throw new Error('--notifications needs --framework react-native')
if (EXPO_NOTIFICATIONS && EXPO === undefined) throw new Error('--expo-notifications needs --expo')
if (NOTIFICATIONS && EXPO_NOTIFICATIONS)
  throw new Error('--notifications and --expo-notifications cannot be used together')
/** A font the binary lacks, set in `Display.otf`: a system font with a face nobody mistakes for the system one. */
const DISPLAY_FONT_SOURCE = '/System/Library/Fonts/Supplemental/Chalkduster.ttf'
const PACKS = resolve(values.packs ?? join(REPO, 'dist/packs'))
const WORK = resolve(values.work ?? join(tmpdir(), 'torq-pack-smoke'))
process.env.TORQ_E2E_WORK = WORK // e2e/lib/paths.ts reads it when it is imported below.

const { startServer } = await import('../e2e/lib/server')

const LOGS = join(WORK, 'logs')
const APP = join(WORK, 'pack-app')
const DERIVED = join(WORK, 'DerivedData')
/** Xcode's compilation cache: outside DerivedData, which is deleted before and after every iOS build. */
const COMPILED = join(WORK, 'CompilationCache')
/** `TORQ_SMOKE_KEEP=1` keeps each iOS product under `<work>/kept/` and the app's `node_modules` and `Pods`, to inspect the build. */
const KEEP = process.env.TORQ_SMOKE_KEEP === '1'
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

/** The text of every `classes*.dex` of an APK. Class descriptors are in each file's string table, as plain ASCII. */
async function dexText(apk: string): Promise<string> {
  return sh('read the dex files', ['unzip', '-p', apk, 'classes*.dex'])
}

/**
 * What the APK holds of push (notifications.md, section 7). `none`: no Firebase Messaging class at all. `torq`: Firebase
 * Messaging, Torq's service and its bridge. `external`: Firebase Messaging (from the other library) and no Torq service.
 */
async function checkPushClasses(apk: string, expected: 'none' | 'torq' | 'external'): Promise<void> {
  const dex = await dexText(apk)
  const firebase = dex.includes('Lcom/google/firebase/messaging/FirebaseMessagingService;')
  const service = dex.includes('Lcom/margelo/nitro/torq/TorqMessagingService;')
  const bridge = dex.includes('Lcom/margelo/nitro/torq/TorqFirebaseBridge;')
  if (expected === 'none') {
    assert(!dex.includes('Lcom/google/firebase/messaging/'), 'the APK holds no Firebase Messaging class')
    assert(!service && !bridge, 'the APK holds no Torq messaging class')
  } else if (expected === 'torq') {
    assert(
      firebase && service && bridge,
      'the APK holds Firebase Messaging, TorqMessagingService and TorqFirebaseBridge',
    )
  } else {
    assert(firebase, 'the APK holds Firebase Messaging (from the other push library)')
    assert(!service && !bridge, "the APK holds none of Torq's own messaging classes (external mode)")
  }
}

/** A `google-services.json` for the Google services plugin, with no real project behind it. */
function stubGoogleServices(packageName: string): string {
  return `${JSON.stringify(
    {
      project_info: {
        project_number: '1234567890',
        project_id: 'torq-smoke',
        storage_bucket: 'torq-smoke.appspot.com',
      },
      client: [
        {
          client_info: {
            mobilesdk_app_id: '1:1234567890:android:0123456789abcdef',
            android_client_info: { package_name: packageName },
          },
          oauth_client: [],
          api_key: [{ current_key: 'AIzaSyStubStubStubStubStubStubStubStub00' }],
          services: { appinvite_service: { other_platform_oauth_client: [] } },
        },
      ],
      configuration_version: '1',
    },
    null,
    2,
  )}\n`
}

/** The app's `applicationId`, from its `android/app/build.gradle`. */
async function applicationIdOf(): Promise<string> {
  const text = await readFile(join(APP, 'android/app/build.gradle'), 'utf8')
  const id = /applicationId\s*=?\s*["']([^"']+)["']/.exec(text)?.[1]
  assert(id, 'android/app/build.gradle has an applicationId')
  return id
}

/**
 * What an app does to receive push on Android, after `torq notify setup` (Groovy build files): the Gradle property, the
 * Google services plugin and a stub `google-services.json`. `plugin` is false for an Expo app, where prebuild adds it.
 */
async function androidPushSetup(options: { plugin: boolean; property: boolean }): Promise<void> {
  const { NOTIFICATIONS_GRADLE_PROPERTY, googleServicesGradle } = await import('../packages/torq-cli/src/native-blocks')
  if (options.property) {
    const properties = join(APP, 'android/gradle.properties')
    const before = existsSync(properties) ? await readFile(properties, 'utf8') : ''
    await writeFile(
      properties,
      `${before.endsWith('\n') || before === '' ? before : `${before}\n`}${NOTIFICATIONS_GRADLE_PROPERTY}\n`,
    )
  }
  await writeFile(join(APP, 'android/app/google-services.json'), stubGoogleServices(await applicationIdOf()))
  if (!options.plugin) return
  const google = googleServicesGradle()
  const root = join(APP, 'android/build.gradle')
  const rootText = await readFile(root, 'utf8')
  const withClasspath = rootText.replace(/^( *)(classpath[ (]["'][^\n]*)$/m, `$1$2\n$1${google.root}`)
  assert(
    withClasspath !== rootText,
    'android/build.gradle has a classpath line to put the Google services plugin after',
  )
  await writeFile(root, withClasspath)
  const app = join(APP, 'android/app/build.gradle')
  await writeFile(app, `${(await readFile(app, 'utf8')).trimEnd()}\n\n${google.app}\n`)
}

// --work is wiped before each run, so refuse a folder that is not empty and does not hold this script's marker file.
// The default folder made by an earlier version has no marker, so it is accepted once when it has a `logs/` folder.
const MARKER = join(WORK, '.torq-pack-smoke')
const isDefaultWork = values.work === undefined
if (existsSync(WORK) && (await readdir(WORK)).length > 0 && !existsSync(MARKER)) {
  if (!(isDefaultWork && existsSync(LOGS)))
    throw new Error(
      `${WORK} is not empty and has no .torq-pack-smoke marker, so it is not a pack-smoke folder. Delete it or pass an empty or new --work`,
    )
}
await rm(WORK, { recursive: true, force: true })
await mkdir(LOGS, { recursive: true })
await writeFile(MARKER, 'Made by scripts/pack-smoke.ts. The script deletes this folder at the start of each run.\n')

if (!values['no-pack']) await sh('pack the packages', ['bun', join(REPO, 'scripts/pack.ts'), '--out', PACKS])
const tarballs = (await readdir(PACKS)).filter((f) => f.endsWith('.tgz'))
const find = (prefix: string): string => {
  const hit = tarballs.find((f) => f.startsWith(`${prefix}-`))
  assert(hit, `${prefix} tarball in ${PACKS}`)
  return join(PACKS, hit)
}

if (FRAMEWORK === 'react-native') {
  await reactNativeSmoke(find('react-native-torq'), find('torq-cli'), NATIVE, EXPO)
  console.log('\npack smoke test passed')
  process.exit(0)
}

const uiTarball = find('nitro-ui-torq')
const cliTarball = find('torq-cli')

let server: { url: string; consoleUrl: string; token: string; serverKey: string; stop(): void } | undefined
try {
  // A fresh app. create-nitro-ui wants an alphanumeric name, so scaffold "app" and move it.
  await mkdir(join(WORK, 'scaffold'), { recursive: true })
  await sh('scaffold create-nitro-ui@0.3.0', ['bunx', 'create-nitro-ui@0.3.0', 'app'], { cwd: join(WORK, 'scaffold') })
  await rename(join(WORK, 'scaffold/app'), APP)

  // Install the tarballs like a user would, `bun add ./file.tgz`.
  await sh('bun add nitro-ui-torq tarball', ['bun', 'add', uiTarball], { cwd: APP })
  await sh('bun add -d torq-cli tarball', ['bun', 'add', '-d', cliTarball], { cwd: APP })

  const pkg = JSON.parse(await readFile(join(APP, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>
    devDependencies: Record<string, string>
  }
  assert(!JSON.stringify(pkg).includes('workspace:'), 'app package.json has no workspace: link')
  assert(
    !existsSync(join(APP, 'node_modules/torq-protocol')),
    'torq-protocol is not installed (it is bundled into torq-cli)',
  )
  for (const path of [
    'nitro.json',
    'Package.swift',
    'ios/HybridTorq.swift',
    'nitrogen/generated/hybrid-classes.json',
    'android/src/main/java/com/margelo/nitro/torq/TorqActivity.kt',
  ]) {
    assert(existsSync(join(APP, 'node_modules/nitro-ui-torq', path)), `installed nitro-ui-torq has ${path}`)
  }

  // The app imports the package, so the type check covers its exported types.
  await writeFile(
    join(APP, 'src/torq-smoke.tsx'),
    `import { Torq, TorqProvider, useTorq, type TorqInfo } from "nitro-ui-torq";

export function Probe(): TorqInfo {
  return useTorq();
}
export const reportError: (error: unknown) => void = Torq.reportError;
export const Wrapped = TorqProvider;
`,
  )
  await sh('typecheck', ['bun', 'run', 'typecheck'], { cwd: APP })

  // Native module linking: the postinstall already ran it, run it again as documented.
  const prepare = await sh('nitro-ui prepare', ['bun', 'run', 'nitro-ui', 'prepare'], { cwd: APP })
  const native = join(APP, '.nitro/native')
  const wrappers = existsSync(native) ? await readdir(native) : []
  assert(
    wrappers.includes('app-torq'),
    `.nitro/native has the app-torq wrapper (found ${wrappers.join(', ') || 'nothing'})\n${prepare}`,
  )
  assert(existsSync(join(native, 'app-torq/Package.swift')), 'app-torq/Package.swift is linked')
  const modulesCmake = await readFile(join(APP, '.nitro/android/modules.cmake'), 'utf8')
  assert(/torq/i.test(modulesCmake), '.nitro/android/modules.cmake lists the Torq native library')

  server = await startServer()
  const torq = join(APP, 'node_modules/.bin/torq')
  const env = { TORQ_ADMIN_TOKEN: server.token }
  await sh('torq init', [torq, 'init', '--no-install'], { cwd: APP, env })
  const config = JSON.parse(await readFile(join(APP, 'torq.json'), 'utf8')) as Record<string, unknown>
  // The publish gate of `--assets` needs `console`: files go to the console Worker's routes.
  const withServer = { ...config, server: server.url, ...(ASSETS ? { console: server.consoleUrl } : {}) }
  await writeFile(join(APP, 'torq.json'), `${JSON.stringify(withServer, null, 2)}\n`)
  assert(
    existsSync(join(APP, '.torq/private-key.pem')) && existsSync(join(APP, '.torq/public-key.txt')),
    'torq init wrote the signing keys',
  )
  // What `torq deploy` does for a real server: the local server holds a key, so copy its public half and certify the
  // app. `doctor` refuses an app with signed answers until the server holds a statement for it.
  await writeFile(join(APP, '.torq/server-key.pub'), `${server.serverKey}\n`)
  const certifyOutput = await sh('torq keys certify', [torq, 'keys', 'certify'], { cwd: APP, env })
  const certified = JSON.parse(await readFile(join(APP, 'torq.json'), 'utf8')) as Record<string, unknown>
  assert(
    certified.signedAnswers === true && typeof certified.minStatementSeq === 'number' && certified.minStatementSeq > 0,
    'torq keys certify wrote minStatementSeq',
  )

  for (const platform of ['ios', 'android']) {
    const doctor = await sh(`torq doctor ${platform}`, [torq, 'doctor', '--platform', platform], { cwd: APP, env })
    assert(doctor.includes('framework id'), `doctor ${platform} prints the framework id`)
    const dryRun = await sh(
      `torq publish --dry-run ${platform}`,
      [torq, 'publish', '--platform', platform, '--dry-run'],
      { cwd: APP, env },
    )
    // The packed CLI builds a source map: its split child (with the capture wrapper) and hermesc's map both worked.
    assert(
      /Source map: built, /.test(dryRun),
      `publish --dry-run ${platform} prints a "Source map: built" line\n${dryRun}`,
    )
  }
  // The Docker target's templates are inside the packed CLI: init and deploy write the folder without a build or a login.
  const dockerApp = join(WORK, 'docker-app')
  await mkdir(dockerApp, { recursive: true })
  await writeFile(join(dockerApp, 'app.json'), JSON.stringify({ name: 'DockerApp' }))
  await sh(
    'torq init --target docker',
    [torq, 'init', '--no-pin', '--no-install', '--target', 'docker', '--server-url', 'https://torq.example.com'],
    { cwd: dockerApp },
  )
  await sh('torq deploy (docker)', [torq, 'deploy'], { cwd: dockerApp })
  const folder = join(dockerApp, '.torq/docker')
  for (const file of ['compose.yaml', 'Caddyfile', '.env'])
    assert(existsSync(join(folder, file)), `torq deploy wrote .torq/docker/${file}`)
  const envText = await readFile(join(folder, '.env'), 'utf8')
  assert(/^TORQ_PUBLIC_URL=https:\/\/torq\.example\.com$/m.test(envText), '.env has the public URL')
  assert(!envText.includes('TORQ_VERSION=dev'), 'the packed CLI writes its own version as TORQ_VERSION, not dev')
  // `deploy` writes a server key to slot A and stops: the container is not running, so it signs nothing.
  assert(/^TORQ_SERVER_KEY_A=[A-Za-z0-9+/]+=*$/m.test(envText), '.env has a key in slot A')
  assert(/^TORQ_SERVER_KEY_CURRENT=A$/m.test(envText), '.env names slot A current')
  assert(existsSync(join(dockerApp, '.torq/server-key.pub')), 'torq deploy wrote .torq/server-key.pub')
  const dockerConfig = JSON.parse(await readFile(join(dockerApp, 'torq.json'), 'utf8')) as Record<string, unknown>
  assert(
    dockerConfig.target === 'docker' && dockerConfig.console === 'https://torq.example.com',
    'torq.json keeps target and console',
  )

  if (NATIVE) await nativeBuild(NATIVE, certifyOutput)

  console.log('\npack smoke test passed')
} finally {
  server?.stop()
  await rm(join(APP, 'node_modules'), { recursive: true, force: true }).catch(() => {})
}

/**
 * A fresh React Native app from the community template, or with `expo` the Expo bare template, with the packed
 * `react-native-torq` installed and imported first in `index.js` (with the root in `<TorqProvider>`), bundled by Metro
 * the way a Release build does.
 * Nothing here needs Xcode or the Android SDK. With `expo` the plugin's `expo prebuild` run comes first (below).
 */
async function reactNativeSmoke(
  torqTarball: string,
  cliTarball: string,
  native: 'ios' | 'android' | undefined,
  expo: '58' | '59' | undefined,
): Promise<void> {
  const templates = join(WORK, 'template')
  await mkdir(templates, { recursive: true })
  await sh('npm pack the template', [
    'npm',
    'pack',
    expo
      ? `expo-template-bare-minimum@${EXPO_TEMPLATES[expo]}`
      : `@react-native-community/template@${RN === '0.88' ? '0.88.2' : '0.89.0'}`,
    '--pack-destination',
    templates,
  ])
  const archive = (await readdir(templates)).find((file) => file.endsWith('.tgz'))
  assert(archive, 'the template tarball was downloaded')
  await sh('unpack the template', ['tar', '-xzf', join(templates, archive), '-C', templates])
  await mkdir(APP, { recursive: true })
  await sh('copy template/', ['cp', '-R', `${join(templates, expo ? 'package' : 'package/template')}/.`, APP])
  // npm does not pack a `.gitignore`; the tools that make an app rename this file.
  await rename(join(APP, expo ? 'gitignore' : '_gitignore'), join(APP, '.gitignore'))

  await sh('npm install', ['npm', 'install', '--no-audit', '--no-fund'], { cwd: APP })
  await sh(
    'npm install react-native-torq tarball',
    ['npm', 'install', '--no-audit', '--no-fund', torqTarball, 'react-native-nitro-modules@0.37.2'],
    { cwd: APP },
  )
  if (EXPO_NOTIFICATIONS) {
    // Another push library owns the native side: Torq is in `external` mode.
    await sh('expo install expo-notifications', ['npx', 'expo', 'install', 'expo-notifications'], {
      cwd: APP,
      env: { CI: '1' },
    })
  }
  await sh('npm install torq-cli tarball', ['npm', 'install', '--no-audit', '--no-fund', '--save-dev', cliTarball], {
    cwd: APP,
  })
  const pkg = JSON.parse(await readFile(join(APP, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
  assert(!JSON.stringify(pkg).includes('workspace:'), 'app package.json has no workspace: link')
  for (const path of [
    'package.json',
    'nitro.json',
    'src/index.ts',
    'src/core/launch.ts',
    'scripts/torq-binary.mjs',
    'nitrogen/generated/shared/c++/HybridTorqSpec.hpp',
    'android/src/notifications/AndroidManifest.xml',
    'android/src/notifications/java/com/margelo/nitro/torq/reactnative/TorqMessagingService.kt',
  ]) {
    assert(existsSync(join(APP, 'node_modules/react-native-torq', path)), `installed react-native-torq has ${path}`)
  }

  // First in `index.js`, so Torq's error capture is in place before the app's own code runs.
  // The template's root component wrapped in TorqProvider, which a Release build needs to check for updates.
  const entry = join(APP, 'index.js')
  const template = await readFile(entry, 'utf8')
  const appImport = /^import App from '\.\/App';?$/m
  assert(appImport.test(template), `the template's index.js imports App\n${template}`)
  await writeFile(
    entry,
    `import 'react-native-torq';\n${template.replace(
      appImport,
      "import { TorqProvider } from 'react-native-torq';\nimport Root from './App';\n\nconst App = () => (\n  <TorqProvider>\n    <Root />\n  </TorqProvider>\n);",
    )}`,
  )
  // One image, so the Android release build's asset index (torq-assets.gradle) hashes a file: the templates have none.
  await writeFile(join(APP, 'torq-smoke.png'), Buffer.from(SMOKE_PNG, 'base64'))
  await writeFile(entry, `${await readFile(entry, 'utf8')}\nrequire('./torq-smoke.png');\n`)
  // The package's `types` is its TypeScript source, so an app's `tsc` checks it against React Native's own globals, which
  // declare `ErrorUtils` and `HermesInternal` as `const`. Importing `react-native` first, as app code does, loads those
  // before the package's files. The community template has a tsconfig; Expo's bare one is JavaScript.
  if (!expo) {
    await writeFile(
      join(APP, 'torq-types.ts'),
      "import 'react-native'\nimport { Torq, TorqProvider, useTorq } from 'react-native-torq'\n\nexport const torq = { Torq, TorqProvider, useTorq }\n",
    )
    await sh('tsc --noEmit (the app type-checks react-native-torq)', [join(APP, 'node_modules/.bin/tsc'), '--noEmit'], {
      cwd: APP,
    })
  }
  const bundle = join(WORK, 'main.js')
  const local = await startServer()
  try {
    await reactNativeApp(local, bundle, native, expo)
  } finally {
    await local.stop()
    if (!KEEP) {
      await rm(join(APP, 'node_modules'), { recursive: true, force: true }).catch(() => {})
      await rm(join(APP, 'ios/Pods'), { recursive: true, force: true }).catch(() => {})
      await rm(DERIVED, { recursive: true, force: true }).catch(() => {})
    }
  }
}

/**
 * Everything after the installs (react-native.md, "PR 7"): `torq init`, the Expo prebuilds, `torq keys certify`, `torq
 * doctor` and `torq publish --dry-run` for both platforms against the local server, then the native builds.
 */
async function reactNativeApp(
  local: { url: string; token: string; serverKey: string },
  bundle: string,
  native: 'ios' | 'android' | undefined,
  expo: '58' | '59' | undefined,
): Promise<void> {
  const torq = join(APP, 'node_modules/.bin/torq')
  const env = { TORQ_ADMIN_TOKEN: local.token }
  await sh('torq init', [torq, 'init', '--no-install'], { cwd: APP, env })
  const read = async () => JSON.parse(await readFile(join(APP, 'torq.json'), 'utf8')) as Record<string, unknown>
  const initial = await read()
  assert(initial.framework === 'react-native', 'torq init wrote framework react-native')
  assert(!existsSync(join(APP, 'src/torq-framework-pin.ts')), 'torq init pinned nothing')
  assert(
    existsSync(join(APP, '.torq/private-key.pem')) && existsSync(join(APP, '.torq/public-key.txt')),
    'torq init wrote the signing keys',
  )
  // Public keys are in torq.json for an Expo app, whose prebuild may run where `.torq/` does not exist, and only there.
  assert(
    expo ? Array.isArray(initial.publicKeys) : initial.publicKeys === undefined,
    'publicKeys are written for Expo only',
  )
  await writeFile(
    join(APP, 'torq.json'),
    `${JSON.stringify({ ...initial, server: local.url, console: local.url }, null, 2)}\n`,
  )
  const pin = await sh('torq pin is refused', [torq, 'pin'], { cwd: APP, env }).then(
    () => null,
    (error: Error) => error,
  )
  assert(pin !== null, 'torq pin exits 1 for a React Native project')

  if (expo) {
    await expoPrebuilds(expo, local.url)
  } else {
    await sh(
      'react-native bundle',
      [
        'npx',
        'react-native',
        'bundle',
        '--platform',
        'ios',
        '--dev',
        'false',
        '--entry-file',
        'index.js',
        '--bundle-output',
        bundle,
      ],
      { cwd: APP },
    )
    const text = await readFile(bundle, 'utf8')
    assert(text.includes('react-native-torq'), 'the bundle holds react-native-torq')
    assert(text.includes('__torqClient'), 'the bundle sets __torqClient')
  }

  // The fingerprint counts the native folders by the files git tracks, as it does in a store build's checkout.
  await commitAll('the app, set up')

  // What `torq deploy` does for a real server: the local server holds a key, so copy its public half and certify the app.
  await writeFile(join(APP, '.torq/server-key.pub'), `${local.serverKey}\n`)
  await sh('torq keys certify', [torq, 'keys', 'certify'], { cwd: APP, env })
  const certified = await read()
  assert(
    certified.signedAnswers === true && typeof certified.minStatementSeq === 'number' && certified.minStatementSeq > 0,
    'torq keys certify wrote minStatementSeq',
  )
  assert(certified.framework === 'react-native', 'torq keys certify kept the framework')
  if (expo) {
    const keys = (await readFile(join(APP, '.torq/public-key.txt'), 'utf8')).trim()
    assert(
      Array.isArray(certified.publicKeys) && certified.publicKeys[0] === keys,
      'publicKeys in torq.json is the key of .torq/public-key.txt',
    )
  }

  for (const platform of ['ios', 'android'] as const) {
    const doctor = await sh(`torq doctor ${platform}`, [torq, 'doctor', '--platform', platform], { cwd: APP, env })
    assert(
      new RegExp(`^${platform}: fingerprint [0-9a-f]{64}$`, 'm').test(doctor),
      `doctor ${platform} prints the fingerprint`,
    )
    assert(
      /hermesc .*\(Hermes bytecode version \d+\)/.test(doctor),
      `doctor ${platform} prints hermesc and its version`,
    )
    assert(doctor.includes(`${platform}: __torqClient: found`), `doctor ${platform} found __torqClient\n${doctor}`)
    assert(doctor.includes(`${platform}: TorqProvider: rendered`), `doctor ${platform} found TorqProvider\n${doctor}`)
    assert(doctor.includes(`${platform}: engine check: ok`), `doctor ${platform}'s engine check passes\n${doctor}`)
    const dryRun = await sh(
      `torq publish --dry-run ${platform}`,
      [torq, 'publish', '--platform', platform, '--dry-run'],
      { cwd: APP, env },
    )
    // The packed CLI bundles with Metro, compiles with hermesc and composes the two maps.
    assert(
      /Source map: built, /.test(dryRun),
      `publish --dry-run ${platform} prints a "Source map: built" line\n${dryRun}`,
    )
  }

  if (native === 'android') {
    await reactNativeAndroidBuild(expo !== undefined)
    await shipAndroidBuild(local.url, local.token)
    await simAndroidBuild(async () => {
      const doctor = await sh('torq doctor android before the sim build', [torq, 'doctor', '--platform', 'android'], {
        cwd: APP,
        env,
      })
      const id = /^android: fingerprint ([0-9a-f]{64})$/m.exec(doctor)?.[1]
      assert(id, 'doctor printed the Android fingerprint')
      return id
    })
  }
  if (native === 'ios') await reactNativeIosBuilds(expo !== undefined, local.token)
}

/** `git init` and one commit of everything but what `.gitignore` names, for the fingerprint's tracked-files rule. */
async function commitAll(message: string): Promise<void> {
  const git = (label: string, ...args: string[]) =>
    sh(`git ${label}`, ['git', '-c', 'user.name=torq', '-c', 'user.email=torq@example.com', ...args], { cwd: APP })
  await git('init', 'init', '--quiet')
  await git('add', 'add', '-A')
  await git('commit', 'commit', '--quiet', '--allow-empty', '-m', message)
}

/**
 * The Expo half of the smoke run (react-native.md, "PR 6"): the plugin in `app.json`, which reads the `torq.json` that
 * `torq init` wrote (with the local server's address), then `expo prebuild --clean` twice. The second run has to leave the first
 * run's files as they are. Then the native files must hold what the plugin makes. Neither run installs pods.
 */
async function expoPrebuilds(expo: '58' | '59', serverUrl: string): Promise<void> {
  const appJsonPath = join(APP, 'app.json')
  const appJson = JSON.parse(await readFile(appJsonPath, 'utf8')) as { expo: Record<string, unknown> }
  const pushOn = NOTIFICATIONS || EXPO_NOTIFICATIONS
  appJson.expo.plugins = [pushOn ? ['react-native-torq', { notifications: true }] : 'react-native-torq']
  appJson.expo.ios = { bundleIdentifier: 'dev.torq.smoke' }
  appJson.expo.android = {
    package: 'dev.torq.smoke',
    ...(pushOn ? { googleServicesFile: './google-services.json' } : {}),
  }
  // The Google services plugin that prebuild adds reads this file. No project is behind it.
  if (pushOn) await writeFile(join(APP, 'google-services.json'), stubGoogleServices('dev.torq.smoke'))
  await writeFile(appJsonPath, `${JSON.stringify(appJson, null, 2)}\n`)
  // `--no-install` skips `pod install`: CocoaPods gives some of the project's objects new ids on every run, which is
  // not the plugin's doing. `--native ios` runs `pod install` after the comparison.
  const prebuild = (label: string) =>
    sh(`expo prebuild ${label}`, ['npx', 'expo', 'prebuild', '--clean', '--no-install'], {
      cwd: APP,
      env: { CI: '1' },
    })
  const git = (label: string, ...args: string[]) =>
    sh(`git ${label}`, ['git', '-c', 'user.name=torq', '-c', 'user.email=torq@example.com', ...args], { cwd: APP })

  await prebuild('(first)')
  await checkExpoFiles(expo, serverUrl)
  await git('init', 'init', '--quiet')
  await git('add', 'add', '-A')
  await git('commit', 'commit', '--quiet', '-m', 'first prebuild')
  await prebuild('(second)')
  await git('add', 'add', '-A')
  // `--cached` also catches a file the second run made new.
  await git('diff', 'diff', '--cached', '--exit-code', '--stat')
  console.log(`     expo ${expo}: the second prebuild changed nothing`)
}

/** What the plugin must have written into the native projects `expo prebuild` made. */
async function checkExpoFiles(expo: '58' | '59', serverUrl: string): Promise<void> {
  const read = (path: string) => readFile(join(APP, path), 'utf8')
  const delegate = await read('ios/HelloWorld/AppDelegate.swift')
  assert(delegate.includes('import ReactNativeTorqLoader'), `Expo ${expo}: AppDelegate.swift imports the loader`)
  assert(
    delegate.includes('if let url = Torq.bundleURL() { return url }') &&
      delegate.includes('Bundle.main.url(forResource: "main", withExtension: "jsbundle")'),
    `Expo ${expo}: AppDelegate.swift asks Torq first and keeps the embedded bundle`,
  )
  const plist = await read('ios/HelloWorld/Info.plist')
  assert(plist.includes('<key>Torq</key>') && plist.includes(serverUrl), `Expo ${expo}: Info.plist has the Torq dict`)
  assert(
    (await read('ios/HelloWorld.xcodeproj/project.pbxproj')).includes('Torq: check identity resource'),
    `Expo ${expo}: the app target has the check phase`,
  )
  const application = (
    await Array.fromAsync(new Bun.Glob('android/app/src/main/java/**/MainApplication.kt').scan(APP))
  )[0]
  assert(application, 'prebuild made a MainApplication.kt')
  assert(
    (await read(application)).includes('com.margelo.nitro.torq.reactnative.Torq.jsBundleFile(applicationContext)'),
    `Expo ${expo}: MainApplication.kt passes Torq's bundle file`,
  )
  const manifest = await read('android/app/src/main/AndroidManifest.xml')
  assert(
    manifest.includes('dev.torq.SERVER') && manifest.includes('dev.torq.PUBLIC_KEYS'),
    `Expo ${expo}: AndroidManifest.xml has the dev.torq meta-data`,
  )
  const torqPush = NOTIFICATIONS
  assert(
    delegate.includes('Torq.registerNotifications()') === torqPush &&
      delegate.includes('Torq.didReceiveRemoteNotification(') === torqPush,
    `Expo ${expo}: AppDelegate.swift calls Torq for push only without another push library`,
  )
  assert(
    manifest.includes('dev.torq.notify.channels') === torqPush,
    `Expo ${expo}: AndroidManifest.xml has the notification channels only in torq mode`,
  )
  assert(
    (await read('android/gradle.properties')).includes('torqNotifications=true') === torqPush,
    `Expo ${expo}: gradle.properties has torqNotifications only in torq mode`,
  )
  const activity = (await Array.fromAsync(new Bun.Glob('android/app/src/main/java/**/MainActivity.kt').scan(APP)))[0]
  assert(activity, 'prebuild made a MainActivity.kt')
  assert(
    (await read(activity)).includes('setIntent(intent)') === torqPush,
    `Expo ${expo}: MainActivity.kt keeps the tap's intent only in torq mode`,
  )
  // Torq's plugin adds `aps-environment` only in torq mode. expo-notifications' own plugin adds it too, so an app
  // that keeps expo-notifications has it from that plugin; a plain app has none.
  assert(
    (await read('ios/HelloWorld/HelloWorld.entitlements').catch(() => '')).includes('aps-environment') ===
      (torqPush || EXPO_NOTIFICATIONS),
    `Expo ${expo}: the entitlements have aps-environment only with a push library (Torq's or expo-notifications)`,
  )
  if (NOTIFICATIONS || EXPO_NOTIFICATIONS) {
    assert(
      (await read('android/app/build.gradle')).includes('com.google.gms.google-services'),
      `Expo ${expo}: prebuild added the Google services plugin`,
    )
  }
}

/**
 * Stops the Gradle daemons a build left running. One CI job makes several Android builds, each app with its own Gradle
 * daemon and heap; with the earlier ones still alive, the Expo 59 build's R8 step failed or stalled (most likely out of
 * memory), while the same build passes in a job of its own.
 */
async function stopGradle(androidDir: string): Promise<void> {
  await sh('gradlew --stop', ['./gradlew', '--stop'], { cwd: androidDir })
}

/**
 * The app's `MainApplication.kt` as react-native.md section 5 shows it, then a Release build. The app imports `Torq`
 * and calls it with no C++ or JNI type in sight; the build proves the generated Nitro binding compiles (R4) and that
 * the identity resource lands in the APK.
 */
async function reactNativeAndroidBuild(expo: boolean): Promise<void> {
  const application = (
    await Array.fromAsync(new Bun.Glob('android/app/src/main/java/**/MainApplication.kt').scan(APP))
  )[0]
  assert(application, 'the app has a MainApplication.kt')
  if (!expo) {
    const path = join(APP, application)
    const before = await readFile(path, 'utf8')
    const after = before
      .replace(
        'import android.app.Application\n',
        'import android.app.Application\nimport com.margelo.nitro.torq.reactnative.Torq\n',
      )
      .replace(
        /( *)context = applicationContext,\n/,
        '$1context = applicationContext,\n$1jsBundleFilePath = Torq.jsBundleFile(applicationContext),\n$1exceptionHandler = Torq::handleInstanceException,\n',
      )
    assert(
      after.includes('Torq.jsBundleFile(applicationContext)') &&
        after.includes('import com.margelo.nitro.torq.reactnative.Torq'),
      'the MainApplication.kt edit applied',
    )
    await writeFile(path, after)
    // The asset index, as the React Native docs ("Assets") tell a bare app to add it; the Expo plugin adds it itself.
    const gradlePath = join(APP, 'android/app/build.gradle')
    const gradle = await readFile(gradlePath, 'utf8')
    const applied = gradle.replace(
      'apply plugin: "com.facebook.react"\n',
      'apply plugin: "com.facebook.react"\n' +
        'apply from: new File(["node", "--print", "require.resolve(\'react-native-torq/package.json\')"].execute(null, rootDir).text.trim(), "../android/torq-assets.gradle")\n',
    )
    assert(applied !== gradle, 'android/app/build.gradle applies torq-assets.gradle')
    await writeFile(gradlePath, applied)

    // The config block `torq deploy` prints, as the client setup adds it. `torq build` registers the build, which
    // needs it; nothing here contacts the server, so the key is a placeholder, and the app id is the one `torq init` wrote.
    const { androidManifestBlock } = await import('../packages/torq-cli/src/native-blocks')
    const { appId } = JSON.parse(await readFile(join(APP, 'torq.json'), 'utf8')) as { appId: string }
    const block = androidManifestBlock(
      { appId, channel: 'production' } as Parameters<typeof androidManifestBlock>[0],
      'https://torq.example.com',
      ['00000000:AAAA'],
    )
    const manifestPath = join(APP, 'android/app/src/main/AndroidManifest.xml')
    const manifestText = await readFile(manifestPath, 'utf8')
    const end = manifestText.lastIndexOf('</application>')
    assert(end > 0, 'AndroidManifest.xml has an application element')
    await writeFile(manifestPath, `${manifestText.slice(0, end)}${block}\n${manifestText.slice(end)}`)
  }

  // Push (notifications.md, section 7): a bare app makes the edits `torq notify setup` prints; an Expo app has them from prebuild.
  if (NOTIFICATIONS && !expo) await androidPushSetup({ plugin: true, property: true })
  const out = await sh(
    'gradlew assembleRelease',
    ['./gradlew', 'assembleRelease', `-PreactNativeArchitectures=${ABI}`],
    {
      cwd: join(APP, 'android'),
    },
  )
  assert(out.includes('BUILD SUCCESSFUL'), 'Gradle reported BUILD SUCCESSFUL')
  // The library's minSdk is 24: lint fails the run on a call that needs a newer API (NewApi is an error in its build.gradle).
  const lint = await sh(
    'gradlew :react-native-torq:lintRelease',
    ['./gradlew', ':react-native-torq:lintRelease', `-PreactNativeArchitectures=${ABI}`],
    {
      cwd: join(APP, 'android'),
    },
  )
  assert(lint.includes('BUILD SUCCESSFUL'), 'lint found no API 26 call in react-native-torq (minSdk 24)')
  await stopGradle(join(APP, 'android'))
  const apk = join(APP, 'android/app/build/outputs/apk/release/app-release.apk')
  assert(existsSync(apk), 'the release APK exists')
  const listing = await sh('list the APK', ['unzip', '-Z1', apk])
  assert(listing.split('\n').includes('assets/torq-binary.json'), 'the APK holds assets/torq-binary.json')
  assert(listing.split('\n').includes(`lib/${ABI}/libReactNativeTorq.so`), 'the APK holds libReactNativeTorq.so')
  const assetIndex = JSON.parse(await sh('read torq-assets.json', ['unzip', '-p', apk, 'assets/torq-assets.json'])) as {
    files: Record<string, string>
  }
  assert(
    Object.entries(assetIndex.files).some(
      ([key, hash]) => key.endsWith('torqsmoke.png') && /^[0-9a-f]{64}$/.test(hash),
    ),
    'torq-assets.json lists the app image with its SHA-256',
  )
  await checkPushClasses(apk, NOTIFICATIONS ? 'torq' : EXPO_NOTIFICATIONS ? 'external' : 'none')
  const binary = JSON.parse(await sh('read torq-binary.json', ['unzip', '-p', apk, 'assets/torq-binary.json'])) as {
    framework: string
    platform: string
    frameworkId: string
  }
  assert(
    binary.framework === 'react-native' && binary.platform === 'android' && /^[0-9a-f]{64}$/.test(binary.frameworkId),
    'torq-binary.json names a react-native android build with a framework id',
  )
  // The merged manifest keeps the launch gate's provider, and the restart activity and its provider in their process.
  const manifest = (
    await Array.fromAsync(
      new Bun.Glob('android/app/build/intermediates/merged_manifests/release/**/AndroidManifest.xml').scan(APP),
    )
  )[0]
  assert(manifest, 'the merged release manifest exists')
  const merged = await readFile(join(APP, manifest), 'utf8')
  assert(
    ['TorqInitProvider', 'TorqRestartActivity', 'TorqRestartProvider', ':torq_restart'].every((name) =>
      merged.includes(name),
    ),
    'the merged manifest has both providers and the restart process',
  )
  assert(
    merged.includes('com.margelo.nitro.torq.TorqMessagingService') === NOTIFICATIONS,
    "the merged manifest has Torq's messaging service only with --notifications",
  )
}

/**
 * The iOS half of the React Native smoke run (react-native.md, "PR 5b"): the client setup of section 4 and section 2's
 * check phase, then two Release builds for the iphonesimulator SDK, each of which must put `torq-binary.json` in
 * the product. With `expo`, `expo prebuild` and the plugin made the client setup, the check phase and the pods, so
 * the first build is the project as prebuild made it, and a second one runs with `ios.useFrameworks` set to
 * `dynamic`, where the embed phase has to stand before the check after `pod install`. On Expo 59 that build did not
 * build ReactNativeTorq as a dynamic framework (Expo's precompiled modules linked it as a static library); Expo 58 was
 * not looked at. It checks the phase order and that the Release build passes, not the framework path of the check.
 */
async function reactNativeIosBuilds(expo: boolean, adminToken: string): Promise<void> {
  const ios = join(APP, 'ios')
  const env = { BUNDLE_PATH: join(WORK, 'gems'), BUNDLE_GEMFILE: join(APP, 'Gemfile') }
  const edit = async (path: string, change: (text: string) => string) => {
    const before = await readFile(path, 'utf8')
    const after = change(before)
    assert(after !== before, `client setup changed ${path}`)
    await writeFile(path, after)
  }

  const checkScript = join(WORK, 'torq-check-phase.sh')
  const { infoPlistBlock, rnCheckPhaseScript } = await import('../packages/torq-cli/src/native-blocks')
  if (!expo) {
    // `react-native init` renames this file; the template folder still has its package name.
    if (existsSync(join(ios, '_xcode.env'))) await rename(join(ios, '_xcode.env'), join(ios, '.xcode.env'))
    assert(existsSync(join(ios, '.xcode.env')), 'ios/.xcode.env exists')

    // The config block `torq deploy` prints. Nothing here contacts the server, so the key is a placeholder.
    // The app id is the one `torq init` wrote, so `torq binaries register` accepts the build against this torq.json.
    const { appId } = JSON.parse(await readFile(join(APP, 'torq.json'), 'utf8')) as { appId: string }
    const block = infoPlistBlock(
      { appId, channel: 'production' } as Parameters<typeof infoPlistBlock>[0],
      'https://torq.example.com',
      ['00000000:AAAA'],
    )
    await edit(join(ios, 'HelloWorld/Info.plist'), (text) => {
      const end = text.lastIndexOf('</dict>')
      return `${text.slice(0, end)}${block}\n${text.slice(end)}`
    })
    // Section 4, bare: `Torq.bundleURL()` first in Release, from the Swift-only loader pod.
    await edit(join(ios, 'HelloWorld/SceneDelegate.swift'), (text) =>
      text
        .replace('import React\n', 'import React\nimport ReactNativeTorqLoader\n')
        .replace(
          '    Bundle.main.url(forResource: "main", withExtension: "jsbundle")\n',
          '    Torq.bundleURL() ?? Bundle.main.url(forResource: "main", withExtension: "jsbundle")\n',
        ),
    )

    await sh('bundle install', ['bundle', 'install'], { cwd: APP, env })
    await writeFile(checkScript, rnCheckPhaseScript())
  }
  const xcodeproj = (code: string) =>
    sh('xcodeproj edit', ['bundle', 'exec', 'ruby', '-e', code, ios, checkScript], { cwd: APP, env })
  // The phase goes in after `pod install`, so it is the last phase of the app target, behind CocoaPods' resource copy.
  const addCheckPhase = () =>
    xcodeproj(`
      require 'xcodeproj'
      project = Xcodeproj::Project.open(File.join(ARGV[0], 'HelloWorld.xcodeproj'))
      target = project.targets.find { |t| t.name == 'HelloWorld' }
      target.build_phases.select { |p| p.respond_to?(:name) && p.name == 'Torq: check identity resource' }
        .each { |p| target.build_phases.delete(p) }
      phase = target.new_shell_script_build_phase('Torq: check identity resource')
      phase.shell_script = File.read(ARGV[1])
      project.save
    `)
  const podInstall = async () => {
    await rm(join(ios, 'Podfile.lock'), { force: true })
    await sh('bundle exec pod install', ['bundle', 'exec', 'pod', 'install'], { cwd: ios, env })
    await addCheckPhase()
  }
  const build = async (label: string): Promise<string> => {
    // The fingerprint `torq doctor` prints for the project as it stands is the one the build writes into the product.
    await commitAll(`before the build (${label})`)
    const doctor = await sh(
      `torq doctor ios (${label})`,
      [join(APP, 'node_modules/.bin/torq'), 'doctor', '--platform', 'ios'],
      { cwd: APP, env: { TORQ_ADMIN_TOKEN: adminToken } },
    )
    const doctorId = /^ios: fingerprint ([0-9a-f]{64})$/m.exec(doctor)?.[1]
    assert(doctorId, `doctor printed the iOS fingerprint (${label})`)
    await rm(DERIVED, { recursive: true, force: true })
    const started = Date.now()
    const out = await sh(
      `xcodebuild Release iphonesimulator (${label})`,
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
        // Every build starts from an empty DerivedData. The compiler still reuses what an earlier build here compiled
        // from the same input.
        'COMPILATION_CACHE_ENABLE_CACHING=YES',
        `COMPILATION_CACHE_CAS_PATH=${COMPILED}`,
      ],
      { cwd: APP, env },
    )
    console.log(`     ${label}: built in ${Math.round((Date.now() - started) / 1000)} s`)
    assert(out.includes('BUILD SUCCEEDED'), `xcodebuild reported BUILD SUCCEEDED (${label})`)
    const product = join(DERIVED, 'Build/Products/Release-iphonesimulator/HelloWorld.app')
    const plain = join(product, 'ReactNativeTorq.bundle/torq-binary.json')
    const framework = join(product, 'Frameworks/ReactNativeTorq.framework/ReactNativeTorq.bundle/torq-binary.json')
    const found = [plain, framework].find((path) => existsSync(path))
    assert(found, `torq-binary.json is in the product (${label})`)
    const resource = JSON.parse(await readFile(found, 'utf8')) as Record<string, unknown>
    assert(
      resource.v === 1 &&
        resource.framework === 'react-native' &&
        resource.platform === 'ios' &&
        /^[0-9a-f]{64}$/.test(String(resource.frameworkId)),
      `torq-binary.json is a valid iOS resource (${label})`,
    )
    assert(
      resource.frameworkId === doctorId,
      `the identity resource's frameworkId equals doctor's (${label}): ${String(resource.frameworkId)} against ${doctorId}`,
    )
    console.log(`     ${label}: frameworkId ${doctorId} equals doctor's`)
    console.log(`     ${label}: torq-binary.json at ${found.slice(product.length + 1)}`)
    if (KEEP) {
      const kept = join(WORK, 'kept', label.replace(/[^a-z0-9]+/gi, '-'))
      await mkdir(kept, { recursive: true })
      await sh(`keep the product (${label})`, ['cp', '-R', product, kept])
    }
    await rm(DERIVED, { recursive: true, force: true })
    return found
  }

  if (expo) {
    // The app target's phase names, in order. CocoaPods has to fill the plugin's embed phase where it stands, so it
    // is one phase and it comes before the check.
    const checkOrder = async (label: string, embedExpected: boolean) => {
      const project = await readFile(join(ios, 'HelloWorld.xcodeproj/project.pbxproj'), 'utf8')
      const target = project.slice(project.indexOf('/* HelloWorld */ = {\n\t\t\tisa = PBXNativeTarget;'))
      const list = /buildPhases = \(([^)]*)\)/.exec(target)?.[1] ?? ''
      const names = [...list.matchAll(/\/\* (.*?) \*\//g)].map((match) => match[1])
      const embeds = names.flatMap((name, at) => (name.endsWith('[CP] Embed Pods Frameworks') ? [at] : []))
      const check = names.indexOf('Torq: check identity resource')
      assert(check !== -1, `the app target has the check phase (${label})`)
      assert(
        embeds.length === (embedExpected ? 1 : 0),
        `the app target has ${embedExpected ? 'one' : 'no'} embed phase (${label}): ${names.join(', ')}`,
      )
      if (embedExpected)
        assert(embeds[0] < check, `the embed phase comes before the check (${label}): ${names.join(', ')}`)
    }
    await sh('pod install', ['pod', 'install'], { cwd: ios })
    await build('as expo prebuild made it')
    // `ios.useFrameworks` in Podfile.properties.json is what Expo's Podfile reads.
    const propsPath = join(ios, 'Podfile.properties.json')
    const props = JSON.parse(await readFile(propsPath, 'utf8')) as Record<string, string>
    props['ios.useFrameworks'] = 'dynamic'
    await writeFile(propsPath, `${JSON.stringify(props, null, 2)}\n`)
    await rm(join(ios, 'Pods'), { recursive: true, force: true })
    await rm(join(ios, 'Podfile.lock'), { force: true })
    await sh('pod install (useFrameworks dynamic)', ['pod', 'install'], { cwd: ios })
    await checkOrder('expo, useFrameworks dynamic', true)
    await build('expo, useFrameworks dynamic')
    return
  }
  await podInstall()
  await build('as the template has it')
  await edit(join(ios, 'Podfile'), (text) =>
    text.replace(
      'prepare_react_native_project!\n',
      'prepare_react_native_project!\nuse_frameworks! :linkage => :static\n',
    ),
  )
  await rm(join(ios, 'Pods'), { recursive: true, force: true })
  await podInstall()
  await build('use_frameworks! static')
}

/** Client setup as `client-setup.mdx` describes it, then a Release build of the app for one platform. */
async function nativeBuild(platform: 'ios' | 'android', certifyOutput: string): Promise<void> {
  const edit = async (path: string, change: (text: string) => string) => {
    const before = await readFile(path, 'utf8')
    const after = change(before)
    assert(after !== before, `client setup changed ${path}`)
    await writeFile(path, after)
  }
  // The root component wrapped in TorqProvider, so the embedded bundle has Torq's JavaScript too.
  await edit(join(APP, 'src/index.tsx'), (text) =>
    text
      .replace(/registerApp\(App\)/, 'registerApp(Root)')
      .replace(
        /(import \{ App \} from '\.\/App'\n)/,
        `$1import { TorqProvider } from 'nitro-ui-torq'\n\nfunction Root() {\n  return (\n    <TorqProvider>\n      <App />\n    </TorqProvider>\n  )\n}\n`,
      ),
  )
  if (platform === 'ios') {
    const block = /(<key>Torq<\/key>\n<dict>[\s\S]*?\n<\/dict>)/.exec(certifyOutput)?.[1]
    assert(block, 'torq keys certify printed the Info.plist block')
    await edit(join(APP, 'ios/NitroUI/Info.plist'), (text) => {
      const end = text.lastIndexOf('</dict>')
      return `${text.slice(0, end)}${block}\n${text.slice(end)}`
    })
    await edit(join(APP, 'ios/NitroUI/AppDelegate.swift'), (text) =>
      text
        .replace('import UIKit\n', 'import Torq\nimport UIKit\n')
        .replace(/( *)registerDevLoader\(\)\n/, '$1registerDevLoader()\n$1registerTorqLoader()\n'),
    )
    const out = await sh(
      'nitro-ui ios --build-only --release',
      ['bun', 'run', 'nitro-ui', 'ios', '--build-only', '--release'],
      {
        cwd: APP,
      },
    )
    assert(out.includes('BUILD SUCCEEDED'), 'xcodebuild reported BUILD SUCCEEDED')

    // Parity (binary-registration.md, item 8): `register` proves each artifact kind against this checkout's own build.
    const doctorId = await frameworkIdOf('ios')
    const simulator = join(APP, '.nitro/build/Build/Products/Release-iphonesimulator/NitroUI.app')
    assert(existsSync(simulator), 'the simulator .app exists')
    await registerDryRun('simulator .app', simulator, 'ios', doctorId)
    // An unsigned device archive: the command measured for the design, run in the app root.
    const archive = join(WORK, 'NitroUI.xcarchive')
    await sh(
      'xcodebuild archive (unsigned device)',
      [
        'xcodebuild',
        '-project',
        'ios/NitroUI.xcodeproj',
        '-scheme',
        'NitroUI',
        '-configuration',
        'Release',
        '-destination',
        'generic/platform=iOS',
        '-derivedDataPath',
        '.nitro/build-device',
        '-archivePath',
        archive,
        'CODE_SIGNING_ALLOWED=NO',
        'archive',
      ],
      { cwd: APP },
    )
    const deviceApp = join(archive, 'Products/Applications/NitroUI.app')
    assert(existsSync(deviceApp), 'the archive holds Products/Applications/NitroUI.app')
    await registerDryRun('device archive .app', deviceApp, 'ios', doctorId)
    // An .ipa zipped from that .app under Payload/.
    const ipaDir = join(WORK, 'ipa')
    await mkdir(join(ipaDir, 'Payload'), { recursive: true })
    await sh('copy the archive .app', ['cp', '-R', deviceApp, join(ipaDir, 'Payload')])
    await sh('zip the .ipa', ['zip', '-qry', join(WORK, 'NitroUI.ipa'), 'Payload'], { cwd: ipaDir })
    await registerDryRun('.ipa', join(WORK, 'NitroUI.ipa'), 'ios', doctorId)
    if (ASSETS) await assetsProof(simulator)
  } else {
    const lines = certifyOutput.match(/^<meta-data android:name="dev\.torq\.[^\n]*\/>$/gm) ?? []
    assert(lines.length >= 5, 'torq keys certify printed the AndroidManifest.xml entries')
    await edit(join(APP, 'android/app/src/main/AndroidManifest.xml'), (text) =>
      text.replace(/(<application[^>]*>)/, `$1\n${lines.map((line) => `        ${line}`).join('\n')}`),
    )
    const activity = (await Array.fromAsync(new Bun.Glob('android/app/src/main/java/**/MainActivity.kt').scan(APP)))[0]
    assert(activity, 'the app has a MainActivity.kt')
    await edit(join(APP, activity), (text) =>
      text
        .replace('import com.margelo.nitroui.runtime.NitroActivity', 'import com.margelo.nitro.torq.TorqActivity')
        .replace(': NitroActivity()', ': TorqActivity()'),
    )
    const out = await sh(
      'nitro-ui android --build-only --release',
      ['bun', 'run', 'nitro-ui', 'android', '--build-only', '--release', '--abi', ABI],
      { cwd: APP },
    )
    assert(out.includes('BUILD SUCCESSFUL'), 'Gradle reported BUILD SUCCESSFUL')
    const apk = join(APP, 'android/app/build/outputs/apk/release/app-release.apk')
    assert(existsSync(apk), 'the release APK exists')
    await checkPushClasses(apk, 'none')

    // Parity (binary-registration.md, item 8): `register` proves the .apk and the .aab against this checkout's build.
    const doctorId = await frameworkIdOf('android')
    await registerDryRun('.apk', apk, 'android', doctorId)
    await sh('gradlew :app:bundleRelease', ['./gradlew', ':app:bundleRelease', `-PnitroUIAbis=${ABI}`], {
      cwd: join(APP, 'android'),
    })
    const aab = join(APP, 'android/app/build/outputs/bundle/release/app-release.aab')
    await stopGradle(join(APP, 'android'))
    assert(existsSync(aab), 'the release AAB exists')
    await registerDryRun('.aab', aab, 'android', doctorId)
    assert(server, 'the local server is running')
    await shipAndroidBuild(server.consoleUrl, server.token)
    await simAndroidBuild(() => frameworkIdOf('android'))
  }
}

/**
 * `torq build --platform android` (ship.md, "PR 8") on the smoke app, against the local server: a keystore made here is
 * imported, the build must be signed with it (never the debug key) and registered, and its versionCode must be the number
 * the server handed out. It builds one ABI, as the other Android steps do.
 */
async function shipAndroidBuild(consoleAddress: string, token: string): Promise<void> {
  const torq = join(APP, 'node_modules/.bin/torq')
  const keystore = join(WORK, 'upload.jks')
  // Made for this run only; the password reaches keytool and torq through a variable, as in a real setup.
  const env = {
    TORQ_ADMIN_TOKEN: token,
    SMOKE_KEYSTORE_PASSWORD: 'torq-smoke-keystore',
    ORG_GRADLE_PROJECT_reactNativeArchitectures: ABI,
  }
  // `torq build` registers on the console, which a NitroUI app's torq.json names only when a step needs it.
  const configPath = join(APP, 'torq.json')
  const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>
  await writeFile(configPath, `${JSON.stringify({ ...config, console: config.console ?? consoleAddress }, null, 2)}\n`)
  await sh(
    'keytool -genkeypair',
    [
      'keytool',
      '-genkeypair',
      '-keystore',
      keystore,
      '-storetype',
      'PKCS12',
      '-alias',
      'upload',
      '-keyalg',
      'RSA',
      '-keysize',
      '2048',
      '-validity',
      '10000',
      '-dname',
      'CN=Torq Smoke',
      '-storepass:env',
      'SMOKE_KEYSTORE_PASSWORD',
    ],
    { env },
  )
  await sh(
    'torq credentials import-android',
    [
      torq,
      'credentials',
      'import-android',
      '--keystore',
      keystore,
      '--alias',
      'upload',
      '--store-password-env',
      'SMOKE_KEYSTORE_PASSWORD',
    ],
    { cwd: APP, env },
  )
  const out = await sh('torq build --platform android', [torq, 'build', '--platform', 'android', '--json'], {
    cwd: APP,
    env,
  })
  const line = out.split('\n').find((text) => text.startsWith('{"platform"'))
  assert(line, `torq build printed its JSON report\n${out.slice(-1500)}`)
  const report = JSON.parse(line) as {
    artifact: string
    buildNumber: number
    version: string
    frameworkId: string
    registered: boolean
    upload: unknown
  }
  assert(existsSync(report.artifact) && report.artifact.endsWith('.aab'), 'torq build made the .aab')
  assert(report.registered === true && report.upload === null, 'torq build registered the build and uploaded nothing')
  assert(Number.isInteger(report.buildNumber) && report.buildNumber >= 1, 'torq build took a build number')

  // The signer is the imported key, and its SHA-256 is the one `import-android` recorded.
  const stored = JSON.parse(await readFile(join(APP, '.torq/store/android/upload.json'), 'utf8')) as { sha256: string }
  const cert = await sh('keytool -printcert', ['keytool', '-printcert', '-jarfile', report.artifact])
  const signers = [...cert.matchAll(/SHA-?256:\s*([0-9A-F:]{95})/gi)].map((match) =>
    (match[1] as string).replaceAll(':', '').toLowerCase(),
  )
  assert(signers.includes(stored.sha256), 'the .aab is signed with the imported upload key')
  assert(!cert.includes('CN=Android Debug'), 'the .aab is not signed with the debug key')

  // The server has it: registering the same file again finds the row, with the framework id torq build reported.
  const again = await sh(
    'torq binaries register (the build)',
    [torq, 'binaries', 'register', report.artifact, '--json'],
    {
      cwd: APP,
      env,
    },
  )
  const answer = JSON.parse(again.split('\n').find((text) => text.startsWith('{"result"')) ?? '{}') as {
    result?: string
    binary?: { frameworkId: string; binaryVersion: string }
  }
  assert(answer.result === 'already_registered', `torq build registered the build (${answer.result})`)
  assert(
    answer.binary?.frameworkId === report.frameworkId &&
      answer.binary.binaryVersion === `${report.version}/${report.buildNumber}`,
    'the registered row is the one torq build reported',
  )
}

/**
 * `torq sim build` (simulators.md, "PR 2") on the smoke app, after the other Android builds. The framework id must be the
 * one `torq doctor` prints for the same checkout, the APK must hold the overlay's values, Torq must change no tracked
 * file, and a second run must build nothing. No emulator runs here.
 */
async function simAndroidBuild(doctorFrameworkId: () => Promise<string>): Promise<void> {
  const torq = join(APP, 'node_modules/.bin/torq')
  const simBuild = (label: string, ...args: string[]) =>
    sh(label, [torq, 'sim', 'build', '--abi', ABI, ...args], { cwd: APP, env: { TORQ_EXPERIMENTAL_SIM: '1' } })
  // Committed first, so `git diff` after the build shows only what the build changed.
  await commitAll('before the sim build')
  const id = await doctorFrameworkId()
  const key = await simBuild('torq sim build --key-only', '--key-only')
  assert(new RegExp(`^${id}-${ABI}$`, 'm').test(key), `--key-only prints doctor's framework id and the ABI\n${key}`)

  const out = await simBuild('torq sim build')
  assert(out.includes('Built the sim build in '), `torq sim build built one\n${out.slice(-1500)}`)
  await sh('git diff (torq sim build changed no tracked file)', ['git', 'diff', 'HEAD', '--exit-code', '--stat'], {
    cwd: APP,
  })
  const dir = join(APP, '.torq/sim/builds', `${id.slice(0, 12)}-${ABI}`)
  const sim = JSON.parse(await readFile(join(dir, 'sim.json'), 'utf8')) as {
    frameworkId: string
    abi: string
    publicKey: string
    privateKey: string
  }
  assert(sim.frameworkId === id && sim.abi === ABI, 'sim.json names the framework id and the ABI')
  // In GitHub Actions the CLI also tells the runner what to hide, one `::add-mask::` line for each line of the key.
  const printed = out.replace(/^::add-mask::.*$/gm, '')
  const secretLine = sim.privateKey.split('\n')[1]
  assert(secretLine && !printed.includes(secretLine), 'the private key is not in the output')

  // Read from the APK itself, not from what the command says about it.
  const { readArtifact } = await import('../packages/torq-cli/src/artifact/read')
  const apk = join(dir, 'app.apk')
  const info = await readArtifact(apk)
  const { appId } = JSON.parse(await readFile(join(APP, 'torq.json'), 'utf8')) as { appId: string }
  const config = info.config
  assert(
    config.sim &&
      config.appId === appId &&
      config.channel === 'torq-sim' &&
      config.server === 'http://127.0.0.1:47187' &&
      !config.signedAnswers &&
      config.publicKeys.length === 1 &&
      config.publicKeys[0] === sim.publicKey,
    `the sim APK holds the overlay's values: ${JSON.stringify(config)}`,
  )
  if (FRAMEWORK === 'react-native') assert(info.frameworkId === id, "the sim APK's framework id is doctor's")
  const listing = await sh('list the sim APK', ['unzip', '-Z1', apk])
  assert(
    listing.split('\n').some((name) => name.startsWith(`lib/${ABI}/`)),
    `the sim APK has native libraries for ${ABI}`,
  )

  const again = await simBuild('torq sim build (again)')
  assert(again.includes('already exists, so nothing was built'), `the second torq sim build reused it\n${again}`)
}

/**
 * `--assets` (update-assets.md, UA PR 7): publishes an update that ships a font the Release build does not hold, prints
 * the steps that apply it on an iOS Simulator, and waits for Ctrl-C. The server stops in `finally`, as in any run.
 */
async function assetsProof(simulator: string): Promise<void> {
  assert(server, 'the local server is running')
  assert(existsSync(DISPLAY_FONT_SOURCE), `${DISPLAY_FONT_SOURCE} exists (the proof sets a text in a system font)`)
  const torq = join(APP, 'node_modules/.bin/torq')
  const env = { TORQ_ADMIN_TOKEN: server.token }
  // The server learns the build before any device launches it, so the release below is offered to its first launch.
  await sh('torq binaries register (simulator .app)', [torq, 'binaries', 'register', simulator], { cwd: APP, env })
  // The font and the text set in it, added after the build: the binary has neither.
  await cp(DISPLAY_FONT_SOURCE, join(APP, 'src/Display.otf'))
  const appFile = join(APP, 'src/App.tsx')
  const before = await readFile(appFile, 'utf8')
  const withFont = before
    .replace(
      "import { Linking, Platform } from 'nitro-ui-core'\n",
      "import { Linking, Platform } from 'nitro-ui-core'\nimport { Torq } from 'nitro-ui-torq'\n",
    )
    .replace(
      "import logo from './assets/logo.svg'\n",
      "import displayFont from './Display.otf'\nimport logo from './assets/logo.svg'\n",
    )
    .replace(
      /( *)<Text color=\{0x666666ff\} layout=\{\{ marginTop: 8 \}\}>Edit src\/App\.tsx to get started\.<\/Text>\n/,
      (line, indent: string) =>
        line +
        `${indent}<Text font={displayFont} fontSize={34} color={colorScheme === 'dark' ? 'white' : 'black'} layout={{ marginTop: 16 }}>Set in Display.otf</Text>\n` +
        indent +
        '<Text fontSize={12} color={0x666666ff} layout={{ marginTop: 8 }}>{"install: " + JSON.stringify(Torq.getLastInstallReport()?.install ?? null)}</Text>\n',
    )
  assert(
    withFont !== before && withFont.includes('displayFont') && withFont.includes('getLastInstallReport'),
    'App.tsx names the font',
  )
  await writeFile(appFile, withFont)
  const out = await sh('torq publish --platform ios (with Display.otf)', [torq, 'publish', '--platform', 'ios'], {
    cwd: APP,
    env,
  })
  assert(/Assets: 1 files?/.test(out) && /Published ios release/.test(out), `publish shipped the font\n${out}`)
  const release = /Published \w+ release (?:v\d+ \()?([0-9a-f-]{36})/.exec(out)?.[1]
  const bundleId = (
    await sh('read the bundle id', [
      '/usr/libexec/PlistBuddy',
      '-c',
      'Print :CFBundleIdentifier',
      join(simulator, 'Info.plist'),
    ])
  ).trim()
  console.log(`\nThe local server is ${server.url} (wrangler dev --local). The Release build is ${simulator}.`)
  console.log(`The update ${release ?? ''} ships fonts/nitro_font_<sha256>.otf. Steps, on one iOS Simulator you own:`)
  console.log(`  1. xcrun simctl install <udid> ${simulator}`)
  console.log(
    `  2. xcrun simctl launch <udid> ${bundleId}      # the embedded bundle: no "Set in Display.otf" text; this launch stages the update`,
  )
  console.log(
    `  3. xcrun simctl terminate <udid> ${bundleId}; xcrun simctl launch <udid> ${bundleId}      # relaunch: the update runs`,
  )
  console.log('  4. xcrun simctl io <udid> screenshot /tmp/torq-nitro-assets.png')
  console.log('     The screenshot shows "Set in Display.otf" in that face (Chalkduster), and the last line reads')
  console.log('     install: {"outcome":"staged"} (Torq.getLastInstallReport()).')
  console.log('\nServer running. Ctrl-C to stop it.')
  await new Promise<void>((done) => {
    process.once('SIGINT', done)
    process.once('SIGTERM', done)
  })
}

/** The framework id `torq doctor` prints now. The client setup changed `src/index.tsx`, so an earlier id no longer applies. */
async function frameworkIdOf(platform: 'ios' | 'android'): Promise<string> {
  assert(server, 'the local server is running')
  const torq = join(APP, 'node_modules/.bin/torq')
  const out = await sh(`torq doctor ${platform} after the client setup`, [torq, 'doctor', '--platform', platform], {
    cwd: APP,
    env: { TORQ_ADMIN_TOKEN: server.token },
  })
  const id = /framework id: ([0-9a-f]{64})/.exec(out)?.[1]
  assert(id, `doctor ${platform} printed a framework id`)
  return id
}

/** `torq binaries register --dry-run --json` on one artifact: it must be `checked`, with the id `doctor` prints. */
async function registerDryRun(
  label: string,
  artifact: string,
  platform: 'ios' | 'android',
  doctorId: string,
): Promise<void> {
  const torq = join(APP, 'node_modules/.bin/torq')
  const out = await sh(
    `torq binaries register --dry-run ${label}`,
    [torq, 'binaries', 'register', artifact, '--dry-run', '--json'],
    {
      cwd: APP,
    },
  )
  const line = out.split('\n').find((text) => text.startsWith('{'))
  assert(line, `register printed JSON for the ${label}`)
  const report = JSON.parse(line) as { result: string; binary: { platform: string; frameworkId: string } | null }
  assert(report.result === 'checked', `register checked the ${label} (${line.slice(0, 600)})`)
  assert(report.binary?.platform === platform, `the ${label} is ${platform}`)
  assert(report.binary.frameworkId === doctorId, `the ${label} proves the framework id that doctor prints`)
}
