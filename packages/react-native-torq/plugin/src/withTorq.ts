// The Expo config plugin: what `expo prebuild` writes into the native projects so a Release build loads Torq's
// updates (design: react-native.md, sections 2, 4 and 5). The blocks come from the CLI's `native-blocks.ts`, so the
// plugin and `torq deploy` print the same config.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  AndroidConfig,
  CodeGenerator,
  IOSConfig,
  withAndroidManifest,
  withAppBuildGradle,
  withAppDelegate,
  withEntitlementsPlist,
  withGradleProperties,
  withInfoPlist,
  withMainActivity,
  withMainApplication,
  withXcodeProject,
  WarningAggregator,
  type ConfigPlugin,
} from 'expo/config-plugins'
import type { TorqConfig } from '../../../torq-cli/src/config'
import {
  androidManifestBlock,
  infoPlistBlock,
  rnCheckPhaseScript,
  rnGradleLine,
} from '../../../torq-cli/src/native-blocks'

const SUPPORTED = 'Supported: Expo SDK 58 and 59.'
const CHECK_PHASE = 'Torq: check identity resource'
const EMBED_PHASE = '[CP] Embed Pods Frameworks'
const AGAIN = 'Fix it, then run "npx expo prebuild" again: "expo run" skips prebuild when ios/ and android/ exist.'
const LOADER_IMPORT = 'import ReactNativeTorqLoader'
const BUNDLE_URL_ANCHOR = 'override func bundleURL() -> URL? {'
const BUNDLE_URL_SOURCE = ['#if !DEBUG', '    if let url = Torq.bundleURL() { return url }', '#endif'].join('\n')

/** Libraries that own the native push code. Installed (in any field), they put Torq in `external` mode. */
const EXTERNAL_PUSH_LIBRARIES = ['expo-notifications', '@react-native-firebase/messaging']
/**
 * The tap's intent reaches `onNewIntent` while React Native starts and React Native drops it there. `setIntent` keeps
 * it, and the SDK reads it when the host resumes.
 */
const MAIN_ACTIVITY_TAG = 'react-native-torq-main-activity-new-intent'
const MAIN_ACTIVITY_SOURCE = [
  '  override fun onNewIntent(intent: android.content.Intent) {',
  '    super.onNewIntent(intent)',
  '    setIntent(intent)',
  '  }',
].join('\n')
const MAIN_ACTIVITY_MARK = ' // react-native-torq'
const DELEGATE_CLASS_ANCHOR = 'var reactNativeFactory: RCTReactNativeFactory?'
const DELEGATE_LAUNCH_ANCHOR = 'let delegate = ReactNativeDelegate()'
const NOTIFICATIONS_LAUNCH_SOURCE = '    Torq.registerNotifications()'
const NOTIFICATIONS_DELEGATE_SOURCE = [
  '  public override func application(',
  '    _ application: UIApplication,',
  '    didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data',
  '  ) {',
  '    Torq.didRegisterForRemoteNotifications(deviceToken: deviceToken)',
  '    super.application(application, didRegisterForRemoteNotificationsWithDeviceToken: deviceToken)',
  '  }',
  '',
  '  public override func application(',
  '    _ application: UIApplication,',
  '    didFailToRegisterForRemoteNotificationsWithError error: Error',
  '  ) {',
  '    Torq.didFailToRegisterForRemoteNotifications(error: error)',
  '    super.application(application, didFailToRegisterForRemoteNotificationsWithError: error)',
  '  }',
  '',
  '  public override func application(',
  '    _ application: UIApplication,',
  '    didReceiveRemoteNotification userInfo: [AnyHashable: Any],',
  '    fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void',
  '  ) {',
  '    if Torq.didReceiveRemoteNotification(userInfo, fetchCompletionHandler: completionHandler) { return }',
  '    super.application(application, didReceiveRemoteNotification: userInfo, fetchCompletionHandler: completionHandler)',
  '  }',
].join('\n')
const CHANNELS_META = 'dev.torq.notify.channels'
const DEFAULT_CHANNEL_META = 'com.google.firebase.messaging.default_notification_channel_id'
const GRADLE_ANCHOR = 'apply plugin: "com.facebook.react"'
const HOST_ANCHOR = 'getDefaultReactHost('
const BUNDLE_FILE_SOURCE =
  'jsBundleFilePath = com.margelo.nitro.torq.reactnative.Torq.jsBundleFile(applicationContext),'

/** Other update systems. Two of them would both choose the bundle (R16). */
const OTHER_UPDATE_SYSTEMS = [
  'expo-updates',
  'react-native-code-push',
  '@revopush/react-native-code-push',
  '@code-push-next/react-native-code-push',
  '@hot-updater/react-native',
  'react-native-update',
  'react-native-ota-hot-update',
]

/**
 * What the app passes in `plugins`: `["react-native-torq", { "notifications": true }]`. `notifications` is off unless
 * set. `silent` adds the `remote-notification` background mode, which a silent push needs on iOS (an app that sends
 * visible pushes only should leave it off). `channels` lists the Android notification channels to create; the first is
 * the default one.
 */
export interface TorqPluginProps {
  notifications?: boolean | { silent?: boolean; channels?: string[] }
}

interface NotificationOptions {
  silent: boolean
  channels: string[]
}

/** Null when the app did not turn notifications on, or when another library owns the native push code. */
/**
 * The tagged block that `merge` wrote earlier, taken out again. When the option is turned off (or `expo-notifications`
 * is added) a later prebuild must not leave Torq as the notification center's delegate, which would take it from the
 * other library. A file with no such block is returned as it is.
 */
function unmerge(src: string, tag: string): string {
  return CodeGenerator.removeContents({ src, tag }).contents
}

function notificationOptions(root: string, props: TorqPluginProps | void): NotificationOptions | null {
  const given = props?.notifications
  if (given === undefined || given === false) return null
  const pkg = readJson(join(root, 'package.json'))
  const external = EXTERNAL_PUSH_LIBRARIES.some((name) =>
    ['dependencies', 'devDependencies', 'peerDependencies'].some((field) => {
      const group = pkg?.[field]
      return group !== null && typeof group === 'object' && name in (group as Record<string, unknown>)
    }),
  )
  if (external) return null
  const object = typeof given === 'object' ? given : {}
  const channels = (object.channels ?? ['default']).filter((id) => typeof id === 'string' && /^[\w.-]+$/.test(id))
  return { silent: object.silent === true, channels: channels.length > 0 ? channels : ['default'] }
}

const PUBLIC_KEY_LINE = /^[0-9a-f]{8}:[A-Za-z0-9+/]+={0,2}$/

function fail(message: string): never {
  throw new Error(`react-native-torq: ${message}`)
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function keyLines(path: string): string[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

/** `torq.json` `publicKeys` first; else the primary and backup key files of a local prebuild. */
function readPublicKeys(root: string, raw: Record<string, unknown>): string[] {
  const declared = raw.publicKeys
  if (Array.isArray(declared) && declared.length > 0) {
    for (const line of declared) {
      if (typeof line !== 'string' || !PUBLIC_KEY_LINE.test(line)) {
        fail(`torq.json: publicKeys line ${JSON.stringify(line)} is not "<keyId>:<base64 SPKI DER>".`)
      }
    }
    return declared as string[]
  }
  const keys = [...keyLines(join(root, '.torq/public-key.txt'))]
  for (const line of keyLines(join(root, '.torq/backup-public-key.txt'))) if (!keys.includes(line)) keys.push(line)
  if (keys.length === 0) {
    fail(
      'no public keys. Commit torq.json with "publicKeys" (torq init writes it), or prebuild where .torq/public-key.txt exists.',
    )
  }
  return keys
}

interface Blocks {
  info: Record<string, unknown>
  /** `[name, value]` of each `dev.torq.*` meta-data, in the order the CLI prints them. */
  meta: Array<[string, string]>
}

/** Checks the project and builds what goes into `Info.plist` and `AndroidManifest.xml`. */
function readBlocks(root: string): Blocks {
  const pkg = readJson(join(root, 'package.json'))
  for (const name of OTHER_UPDATE_SYSTEMS) {
    const found = ['dependencies', 'devDependencies', 'peerDependencies'].some((field) => {
      const group = pkg?.[field]
      return group !== null && typeof group === 'object' && name in (group as Record<string, unknown>)
    })
    if (found) fail(`this project uses ${name}. Remove it first: two update systems would both choose the bundle.`)
  }
  if (!existsSync(join(root, 'torq.json'))) fail('torq.json not found. Run "torq init" first.')
  const raw = readJson(join(root, 'torq.json'))
  if (raw === null) fail('torq.json is not a JSON object. Run "torq init" first.')
  if (typeof raw.server !== 'string' || raw.server === '') fail('torq.json has no server yet. Run "torq deploy" first.')
  if (typeof raw.appId !== 'string' || typeof raw.channel !== 'string') {
    fail('torq.json has no appId or channel. Run "torq init" first.')
  }
  const server = raw.server.replace(/\/+$/, '')
  const keys = readPublicKeys(root, raw)
  const config = {
    appId: raw.appId,
    channel: raw.channel,
    ...(typeof raw.signedAnswers === 'boolean' ? { signedAnswers: raw.signedAnswers } : {}),
    ...(typeof raw.minStatementSeq === 'number' ? { minStatementSeq: raw.minStatementSeq } : {}),
  } as TorqConfig
  return {
    info: parsePlistDict(infoPlistBlock(config, server, keys)).Torq as Record<string, unknown>,
    meta: androidManifestBlock(config, server, keys)
      .split('\n')
      .map((line): [string, string] => {
        const match = /android:name="([^"]*)" android:value="([^"]*)"/.exec(line)
        if (match === null) fail(`cannot read the manifest line ${line}`)
        return [match[1] as string, match[2] as string]
      }),
  }
}

/** Reads the plist fragment `infoPlistBlock` prints (`<key>`, `<string>`, `<integer>`, `<true/>`, `<array>`, `<dict>`). */
function parsePlistDict(block: string): Record<string, unknown> {
  const lines = block.split('\n').map((line) => line.trim())
  let at = 0
  const value = (): unknown => {
    const line = lines[at++] as string
    if (line === '<true/>') return true
    if (line === '<false/>') return false
    if (line === '<dict>') {
      const out: Record<string, unknown> = {}
      while (lines[at] !== '</dict>') out[/^<key>(.*)<\/key>$/.exec(lines[at++] as string)?.[1] as string] = value()
      at++
      return out
    }
    if (line === '<array>') {
      const out: unknown[] = []
      while (lines[at] !== '</array>') out.push(value())
      at++
      return out
    }
    const text = /^<(string|integer)>(.*)<\/\1>$/.exec(line)
    if (text === null) fail(`cannot read the Info.plist line ${line}`)
    return text[1] === 'integer' ? Number(text[2]) : (text[2] as string)
  }
  const out: Record<string, unknown> = {}
  while (at < lines.length) out[/^<key>(.*)<\/key>$/.exec(lines[at++] as string)?.[1] as string] = value()
  return out
}

function escapeRegExp(text: string): RegExp {
  return new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
}

/** `mergeContents` with the plugin's own refusal when the anchor is not in the file. */
function merge(
  src: string,
  file: string,
  options: { tag: string; newSrc: string; anchor: string; offset: number; comment: string; pattern?: RegExp },
): string {
  try {
    return CodeGenerator.mergeContents({
      src,
      newSrc: options.newSrc,
      tag: options.tag,
      anchor: options.pattern ?? escapeRegExp(options.anchor),
      offset: options.offset,
      comment: options.comment,
    }).contents
  } catch (error) {
    if ((error as { code?: string }).code === 'ERR_NO_MATCH') {
      fail(`cannot find "${options.anchor}" in ${basename(file)}. ${SUPPORTED}`)
    }
    throw error
  }
}

/** The pbxproj spelling of a shell script: quoted, with the quote, the backslash and the line break escaped. */
function pbxString(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`
}

/** Single-quoted for sh and Groovy alike: a quote inside becomes `'\''` (sh) or `\'` (Groovy). */
function shQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

function groovyQuote(text: string): string {
  return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

/**
 * What a refused prebuild leaves in place of the identity check: a phase that fails every Release build with the
 * refusal. Debug builds go on, as the check itself lets them.
 */
function refusedPhaseScript(error: Error): string {
  return [
    'flags=" $SWIFT_ACTIVE_COMPILATION_CONDITIONS $GCC_PREPROCESSOR_DEFINITIONS "',
    'case "$flags" in *" DEBUG "*|*" DEBUG=1 "*) exit 0;; esac',
    `echo ${shQuote(`error: ${error.message} ${AGAIN}`)}`,
    'exit 1',
    '',
  ].join('\n')
}

/** Expo's plugin warning for a refused prebuild. Expo prints the plugin's name before it. */
function warning(error: Error): string {
  return `${error.message.replace(/^react-native-torq: /, '')} Release builds fail until then. ${AGAIN}`
}

/** The Android counterpart: any release task stops with the refusal; debug builds go on. */
function refusedGradleLine(error: Error): string {
  return (
    'gradle.taskGraph.whenReady { graph -> if (graph.allTasks.any { it.name.toLowerCase().contains("release") }) ' +
    `throw new GradleException(${groovyQuote(`${error.message} ${AGAIN}`)}) }`
  )
}

/** The same uuid every prebuild, so two prebuilds of one project give one `project.pbxproj`. */
function phaseUuid(targetUuid: string, name: string): string {
  return createHash('sha1').update(`react-native-torq:${name}:${targetUuid}`).digest('hex').slice(0, 24).toUpperCase()
}

/** Adds the empty "[CP] Embed Pods Frameworks" phase to the project and returns its uuid. */
function embedPhase(phases: Record<string, unknown>, targetUuid: string): string {
  const uuid = phaseUuid(targetUuid, EMBED_PHASE)
  phases[uuid] = {
    isa: 'PBXShellScriptBuildPhase',
    buildActionMask: 2147483647,
    files: [],
    inputPaths: [],
    name: `"${EMBED_PHASE}"`,
    outputPaths: [],
    runOnlyForDeploymentPostprocessing: 0,
    shellPath: '/bin/sh',
    shellScript: '""',
    showEnvVarsInLog: 0,
  }
  phases[`${uuid}_comment`] = EMBED_PHASE
  return uuid
}

/**
 * With notifications on, `MainActivity` keeps the intent `onNewIntent` gets. An activity that already overrides
 * `onNewIntent` gets one `setIntent` line after its `super` call; one that calls `setIntent` is left as it is. With
 * notifications off, what an earlier prebuild wrote is taken out again.
 */
function mainActivityContents(src: string, file: string, on: boolean): string {
  const lineMark = new RegExp(`\\n[ \\t]*setIntent\\(\\w+\\)${MAIN_ACTIVITY_MARK}(?=\\n)`, 'g')
  let contents = unmerge(src, MAIN_ACTIVITY_TAG).replace(lineMark, '')
  if (!on) return contents
  if (/\bsetIntent\(/.test(contents)) return contents
  const own = /^([ \t]*)super\.onNewIntent\((\w+)\)[ \t]*$/m
  if (own.test(contents)) {
    return contents.replace(
      own,
      (line, indent: string, name: string) => `${line}\n${indent}setIntent(${name})${MAIN_ACTIVITY_MARK}`,
    )
  }
  if (/\bonNewIntent\(/.test(contents)) {
    WarningAggregator.addWarningAndroid(
      'react-native-torq',
      `${basename(file)} overrides onNewIntent without a plain "super.onNewIntent(intent)" line. Add "setIntent(intent)" to it so a notification tap that arrives while React Native starts is not lost.`,
    )
    return contents
  }
  return merge(contents, file, {
    tag: MAIN_ACTIVITY_TAG,
    newSrc: MAIN_ACTIVITY_SOURCE,
    anchor: 'class MainActivity',
    pattern: /^class MainActivity\b.*\{\s*$/,
    offset: 1,
    comment: '//',
  })
}

const withTorq: ConfigPlugin<TorqPluginProps | void> = (config, props) => {
  const root = config._internal?.projectRoot ?? process.cwd()
  // Expo calls a plugin whenever it reads the app config (`expo start`, `expo config`), and the project may not be
  // ready then, so nothing here throws. The checks run in the mods. Expo makes ios/ and android/ from its template
  // before any mod runs, and `expo run` skips prebuild once they exist, so a refusal must not leave them as the
  // template made them: that project would build a Release binary with no Torq in it. A refused prebuild writes no Torq
  // settings and no loader, and in place of the identity check a guard that fails every Release build with the
  // reason; Debug builds go on. It ends with Expo's plugin warning rather than an error, because a throw in one
  // platform's mods would stop the other platform's before its guard is written. The next prebuild that passes
  // replaces the guard.
  let outcome: { blocks: Blocks; refusal?: undefined } | { refusal: Error } | undefined
  const notifications = notificationOptions(root, props)
  const check = () => {
    if (outcome === undefined) {
      try {
        outcome = { blocks: readBlocks(root) }
      } catch (error) {
        outcome = { refusal: error instanceof Error ? error : new Error(String(error)) }
      }
    }
    return outcome
  }

  // An introspection (`expo config --type introspect`, EAS reading entitlements) writes no file, so it skips the checks.
  config = withInfoPlist(config, (c) => {
    if (c.modRequest.introspect) return c
    const result = check()
    if (result.refusal) delete c.modResults.Torq
    else c.modResults.Torq = result.blocks.info as never
    if (!result.refusal && notifications?.silent) {
      const modes = new Set((c.modResults.UIBackgroundModes as string[] | undefined) ?? [])
      modes.add('remote-notification')
      c.modResults.UIBackgroundModes = [...modes]
    }
    return c
  })

  if (notifications !== null) {
    // Xcode switches `aps-environment` to production when it archives for the App Store.
    config = withEntitlementsPlist(config, (c) => {
      if (c.modRequest.introspect || check().refusal) return c
      c.modResults['aps-environment'] = 'development'
      return c
    })

    config = withGradleProperties(config, (c) => {
      if (c.modRequest.introspect || check().refusal) return c
      const items = c.modResults.filter((item) => !(item.type === 'property' && item.key === 'torqNotifications'))
      items.push({ type: 'property', key: 'torqNotifications', value: 'true' })
      c.modResults = items
      return c
    })
  } else if (existsSync(join(root, 'android', 'gradle.properties'))) {
    // The option is off (or another push library took over): an earlier prebuild's property must not keep compiling
    // Torq's messaging service in beside the other library's. A project with no `android/` yet has nothing to remove.
    config = withGradleProperties(config, (c) => {
      if (c.modRequest.introspect) return c
      c.modResults = c.modResults.filter((item) => !(item.type === 'property' && item.key === 'torqNotifications'))
      return c
    })
  }

  config = withAndroidManifest(config, (c) => {
    if (c.modRequest.introspect) return c
    const result = check()
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(c.modResults)
    // Firebase's default channel is Torq's to remove only when Torq wrote it, which its own channel list shows.
    const wroteChannels = (app['meta-data'] ?? []).some((item) => item.$['android:name'] === CHANNELS_META)
    const own = (item: { $: { 'android:name': string } }) =>
      item.$['android:name'].startsWith('dev.torq.') ||
      (item.$['android:name'] === DEFAULT_CHANNEL_META && (notifications !== null || wroteChannels))
    const channels: Array<[string, string]> =
      result.refusal || notifications === null
        ? []
        : [
            [CHANNELS_META, notifications.channels.join(',')],
            [DEFAULT_CHANNEL_META, notifications.channels[0] as string],
          ]
    app['meta-data'] = [
      ...(app['meta-data'] ?? []).filter((item) => !own(item)),
      ...[...(result.refusal ? [] : result.blocks.meta), ...channels].map(([name, value]) => ({
        $: { 'android:name': name, 'android:value': value },
      })),
    ]
    return c
  })

  config = withAppDelegate(config, (c) => {
    if (check().refusal) return c
    const { path, language } = c.modResults
    if (language !== 'swift') fail(`${basename(path)} is not Swift. ${SUPPORTED}`)
    let contents = merge(c.modResults.contents, path, {
      tag: 'react-native-torq-import',
      newSrc: LOADER_IMPORT,
      anchor: 'import React',
      pattern: /^import React$/,
      offset: 1,
      comment: '//',
    })
    contents = merge(contents, path, {
      tag: 'react-native-torq-bundle-url',
      newSrc: BUNDLE_URL_SOURCE,
      anchor: BUNDLE_URL_ANCHOR,
      offset: 1,
      comment: '//',
    })
    if (notifications !== null) {
      contents = merge(contents, path, {
        tag: 'react-native-torq-notifications-launch',
        newSrc: NOTIFICATIONS_LAUNCH_SOURCE,
        anchor: DELEGATE_LAUNCH_ANCHOR,
        offset: 0,
        comment: '//',
      })
      contents = merge(contents, path, {
        tag: 'react-native-torq-notifications-delegate',
        newSrc: NOTIFICATIONS_DELEGATE_SOURCE,
        anchor: DELEGATE_CLASS_ANCHOR,
        offset: 1,
        comment: '//',
      })
    } else {
      contents = unmerge(contents, 'react-native-torq-notifications-launch')
      contents = unmerge(contents, 'react-native-torq-notifications-delegate')
    }
    c.modResults.contents = contents
    return c
  })

  config = withMainActivity(config, (c) => {
    if (c.modRequest.introspect || check().refusal) return c
    const { path, language } = c.modResults
    if (language !== 'kt') fail(`${basename(path)} is not Kotlin. ${SUPPORTED}`)
    c.modResults.contents = mainActivityContents(c.modResults.contents, path, notifications !== null)
    return c
  })

  config = withMainApplication(config, (c) => {
    if (check().refusal) return c
    const { path, language } = c.modResults
    if (language !== 'kt') fail(`${basename(path)} is not Kotlin. ${SUPPORTED}`)
    c.modResults.contents = merge(c.modResults.contents, path, {
      tag: 'react-native-torq-bundle-file',
      newSrc: BUNDLE_FILE_SOURCE,
      anchor: HOST_ANCHOR,
      offset: 1,
      comment: '//',
    })
    return c
  })

  config = withAppBuildGradle(config, (c) => {
    const { path, language } = c.modResults
    if (language !== 'groovy') fail(`${basename(path)} is not Groovy. ${SUPPORTED}`)
    const { refusal } = check()
    if (refusal) {
      WarningAggregator.addWarningAndroid('react-native-torq', warning(refusal))
    }
    c.modResults.contents = merge(c.modResults.contents, path, {
      tag: 'react-native-torq-assets',
      newSrc: refusal ? refusedGradleLine(refusal) : rnGradleLine(),
      anchor: GRADLE_ANCHOR,
      offset: 1,
      comment: '//',
    })
    return c
  })

  config = withXcodeProject(config, (c) => {
    const project = c.modResults
    const target = IOSConfig.XcodeUtils.getApplicationNativeTarget({
      project,
      projectName: c.modRequest.projectName as string,
    })
    const objects = project.hash.project.objects
    const phases = (objects.PBXShellScriptBuildPhase ??= {})
    const { refusal } = check()
    if (refusal) WarningAggregator.addWarningIOS('react-native-torq', warning(refusal))
    const script = pbxString(refusal ? refusedPhaseScript(refusal) : rnCheckPhaseScript())
    const name = `"${CHECK_PHASE}"`
    const list = target.target.buildPhases as { value: string; comment: string }[]
    // Only the app target's own phases: an App Clip or a second app target has its own embed phase.
    const phaseName = (item: { value: string }) =>
      ((phases[item.value] as { name?: string } | undefined)?.name ?? '').replace(/"/g, '')
    const named = (match: (name: string) => boolean) => list.filter((item) => match(phaseName(item)))
    // CocoaPods updates a phase called "[CP] Embed Pods Frameworks" where it stands and appends one it cannot find.
    // When ReactNativeTorq is built as a dynamic framework, the resource reaches the app only through that phase, so
    // the check has to come after it. One embed phase stands before the check: an empty one is added, and one
    // that `pod install` appended after the check moves in front of it. Where the app embeds no dynamic framework,
    // `pod install` removes the empty one again.
    const existing = named((n) => n === CHECK_PHASE)[0]
    // CocoaPods matches the phase with end_with?, so a prefixed name is its phase too.
    const embeds = named((n) => n.endsWith(EMBED_PHASE))
    const checkAt = existing === undefined ? list.length : list.indexOf(existing)
    const before = embeds.find((item) => list.indexOf(item) < checkAt)
    const embed = before ?? embeds[0] ?? { value: embedPhase(phases, target.uuid), comment: EMBED_PHASE }
    for (const item of embeds) {
      if (item === embed) continue
      list.splice(list.indexOf(item), 1)
      // A second entry for the kept phase (a merge can list one twice) only leaves the list: its phase stays.
      if (item.value === embed.value) continue
      // Take the orphaned phase out of the project too, unless another target (of any kind) still lists it.
      const used = Object.entries(objects).some(
        ([section, entries]) =>
          section.endsWith('Target') &&
          Object.values((entries ?? {}) as Record<string, unknown>).some(
            (other) =>
              typeof other === 'object' &&
              other !== null &&
              other !== target.target &&
              ((other as { buildPhases?: { value: string }[] }).buildPhases ?? []).some(
                (entry) => entry.value === item.value,
              ),
          ),
      )
      if (!used) {
        delete phases[item.value]
        delete phases[`${item.value}_comment`]
      }
    }
    if (before === undefined) {
      const at = list.indexOf(embed)
      if (at !== -1) list.splice(at, 1)
      list.splice(existing === undefined ? list.length : list.indexOf(existing), 0, embed)
    }
    if (existing !== undefined) {
      ;(phases[existing.value] as { shellScript: string }).shellScript = script
      return c
    }
    const uuid = phaseUuid(target.uuid, CHECK_PHASE)
    phases[uuid] = {
      isa: 'PBXShellScriptBuildPhase',
      buildActionMask: 2147483647,
      files: [],
      inputPaths: [],
      name,
      outputPaths: [],
      runOnlyForDeploymentPostprocessing: 0,
      shellPath: '/bin/sh',
      shellScript: script,
    }
    phases[`${uuid}_comment`] = CHECK_PHASE
    list.push({ value: uuid, comment: CHECK_PHASE })
    return c
  })

  return config
}

export default withTorq
