import type { TorqConfig } from './config'

export function infoPlistBlock(config: TorqConfig, server: string, publicKeys: string[]): string {
  return [
    '<key>Torq</key>',
    '<dict>',
    '  <key>Server</key>',
    `  <string>${server}</string>`,
    '  <key>AppId</key>',
    `  <string>${config.appId}</string>`,
    '  <key>Channel</key>',
    `  <string>${config.channel}</string>`,
    '  <key>PublicKeys</key>',
    '  <array>',
    ...publicKeys.map((key) => `    <string>${key}</string>`),
    '  </array>',
    ...(config.signedAnswers
      ? [
          '  <key>SignedAnswers</key>',
          '  <true/>',
          '  <key>MinStatementSeq</key>',
          `  <integer>${config.minStatementSeq ?? 0}</integer>`,
        ]
      : []),
    '</dict>',
  ].join('\n')
}

export function androidManifestBlock(config: TorqConfig, server: string, publicKeys: string[]): string {
  return [
    `<meta-data android:name="dev.torq.SERVER" android:value="${server}" />`,
    `<meta-data android:name="dev.torq.APP_ID" android:value="${config.appId}" />`,
    `<meta-data android:name="dev.torq.CHANNEL" android:value="${config.channel}" />`,
    `<meta-data android:name="dev.torq.PUBLIC_KEYS" android:value="${publicKeys.join(',')}" />`,
    ...(config.signedAnswers
      ? [
          '<meta-data android:name="dev.torq.SIGNED_ANSWERS" android:value="true" />',
          `<meta-data android:name="dev.torq.MIN_STATEMENT_SEQ" android:value="${config.minStatementSeq ?? 0}" />`,
        ]
      : []),
  ].join('\n')
}

/**
 * The script of the app-target build phase "Torq: check identity resource" (React Native, iOS). It runs last, and
 * fails a Release build whose product has no `torq-binary.json`: the pod's own phase runs before the app copies the
 * pod's resources, so only the app target can look at the product. The first path is a build without `use_frameworks!`,
 * the second one with it.
 */
export function rnCheckPhaseScript(): string {
  return [
    'flags=" $SWIFT_ACTIVE_COMPILATION_CONDITIONS $GCC_PREPROCESSOR_DEFINITIONS "',
    'case "$flags" in *" DEBUG "*|*" DEBUG=1 "*) exit 0;; esac',
    'for f in "$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/ReactNativeTorq.bundle/torq-binary.json" \\',
    '  "$TARGET_BUILD_DIR/$FRAMEWORKS_FOLDER_PATH/ReactNativeTorq.framework/ReactNativeTorq.bundle/torq-binary.json"; do',
    '  [ -f "$f" ] && exit 0',
    'done',
    'echo "error: Torq: torq-binary.json is not in the app. See https://torq.dev/docs/react-native"; exit 1',
    '',
  ].join('\n')
}

/**
 * The edit of a bare React Native app's iOS entry (the Swift file that holds `override func bundleURL()`: `AppDelegate`
 * or `SceneDelegate`): an import and one line at the top of `bundleURL()`. `Torq` comes from the Swift-only pod
 * `ReactNativeTorqLoader`. The Expo plugin writes the same lines.
 */
export function rnSceneDelegateEdit(): string {
  return [
    'Add next to the other imports:',
    '',
    'import ReactNativeTorqLoader',
    '',
    'and as the first lines of `override func bundleURL() -> URL? {`:',
    '',
    '#if !DEBUG',
    '    if let url = Torq.bundleURL() { return url }',
    '#endif',
  ].join('\n')
}

/**
 * The edit of a bare React Native app's `MainApplication.kt`: the bundle file Torq chose, and the handler that rolls a
 * failed update back, both passed to `getDefaultReactHost`.
 */
export function rnMainApplicationEdit(): string {
  return [
    'Add this import:',
    '',
    'import com.margelo.nitro.torq.reactnative.Torq',
    '',
    'and these two arguments to the `getDefaultReactHost(` call:',
    '',
    'jsBundleFilePath = Torq.jsBundleFile(applicationContext),',
    'exceptionHandler = Torq::handleInstanceException,',
  ].join('\n')
}

/** The comment line that opens the Gradle block (React Native, Android). */
export const RN_GRADLE_COMMENT = '// react-native-torq: asset index (update-assets.md)'

/**
 * The line in `android/app/build.gradle`, after `apply plugin: "com.facebook.react"`, that adds the Gradle task which
 * writes the index of the files the binary holds (`torq-assets.json`).
 */
export function rnGradleLine(): string {
  return [
    RN_GRADLE_COMMENT,
    'apply from: new File(["node", "--print", "require.resolve(\'react-native-torq/package.json\')"].execute(null, rootDir).text.trim(), "../android/torq-assets.gradle")',
  ].join('\n')
}

// ---- Notifications (notifications.md, section 7) --------------------------------------------------------------------

/** The line in `gradle.properties` that compiles Torq's messaging service and `firebase-messaging` in (Android). */
export const NOTIFICATIONS_GRADLE_PROPERTY = 'torqNotifications=true'

/** The Google services plugin that reads `google-services.json`. Expo's prebuild adds it when `googleServicesFile` is set. */
export const GOOGLE_SERVICES_VERSION = '4.6.0'

/** The service the app's manifest needs: Firebase hands each message to one service (NitroUI merges no module manifest). */
export function messagingServiceBlock(): string {
  return [
    '<service',
    '  android:name="com.margelo.nitro.torq.TorqMessagingService"',
    '  android:exported="false">',
    '  <intent-filter>',
    '    <action android:name="com.google.firebase.MESSAGING_EVENT" />',
    '  </intent-filter>',
    '</service>',
  ].join('\n')
}

/** The channel meta-data: `dev.torq.notify.channels` lists the channels Torq creates, the first is Firebase's default. */
export function notificationChannelBlock(channels: readonly string[] = ['default']): string {
  return [
    `<meta-data android:name="dev.torq.notify.channels" android:value="${channels.join(',')}" />`,
    `<meta-data android:name="com.google.firebase.messaging.default_notification_channel_id" android:value="${channels[0] ?? 'default'}" />`,
  ].join('\n')
}

/** The Gradle lines of the Google services plugin: the root `build.gradle` classpath and the app's `apply plugin`. */
export function googleServicesGradle(): { root: string; app: string } {
  return {
    root: `classpath("com.google.gms:google-services:${GOOGLE_SERVICES_VERSION}")`,
    app: 'apply plugin: "com.google.gms.google-services"',
  }
}

/**
 * The same plugin for a NitroUI app, whose Gradle files are Kotlin scripts (`android/build.gradle.kts`, where plugin
 * versions are declared, and `android/app/build.gradle.kts`, where it is applied): a line for each `plugins { }` block.
 */
export function googleServicesKotlin(): { root: string; app: string } {
  return {
    root: `id("com.google.gms.google-services") version "${GOOGLE_SERVICES_VERSION}" apply false`,
    app: 'id("com.google.gms.google-services")',
  }
}

/**
 * The calls a NitroUI app's `AppDelegate.swift` makes (`import Torq`). Not limited to Release builds. NitroUIAppDelegate
 * and React Native's template `AppDelegate` are plain `UIResponder, UIApplicationDelegate` classes: they declare none of
 * these methods, so they are written without `override` and without `super`.
 */
export function nitroNotificationsAppDelegate(): string {
  return [
    'import Torq',
    '',
    '// In application(_:didFinishLaunchingWithOptions:), before the rest of it (every build configuration):',
    'registerTorqNotifications()',
    '',
    '// New methods of the app delegate (if yours subclasses a delegate that already has one, add `override` and call super):',
    'func application(',
    '  _ application: UIApplication,',
    '  didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data',
    ') {',
    '  torqDidRegisterForRemoteNotifications(deviceToken: deviceToken)',
    '}',
    '',
    'func application(',
    '  _ application: UIApplication,',
    '  didFailToRegisterForRemoteNotificationsWithError error: Error',
    ') {',
    '  torqDidFailToRegisterForRemoteNotifications(error: error)',
    '}',
    '',
    'func application(',
    '  _ application: UIApplication,',
    '  didReceiveRemoteNotification userInfo: [AnyHashable: Any],',
    '  fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void',
    ') {',
    "  // Torq answers its own pushes; any other is the app's to answer.",
    '  if torqDidReceiveRemoteNotification(userInfo, fetchCompletionHandler: completionHandler) { return }',
    '  completionHandler(.noData)',
    '}',
  ].join('\n')
}

/** The same calls for a bare React Native app (`import ReactNativeTorqLoader`; the calls are on `Torq`). */
export function rnNotificationsAppDelegate(): string {
  return nitroNotificationsAppDelegate()
    .replace('import Torq', 'import ReactNativeTorqLoader')
    .replace(
      'registerTorqNotifications()',
      "Torq.registerNotifications()\n// React Native's template body is only `true`: with this call above it, write `return true`.",
    )
    .replace('torqDidRegisterForRemoteNotifications(', 'Torq.didRegisterForRemoteNotifications(')
    .replace('torqDidFailToRegisterForRemoteNotifications(', 'Torq.didFailToRegisterForRemoteNotifications(')
    .replace('if torqDidReceiveRemoteNotification(', 'if Torq.didReceiveRemoteNotification(')
}

/**
 * The `MainActivity` edit for push taps (React Native, Android). A tap that arrives while React Native starts reaches
 * `onNewIntent`, which React Native drops there; `setIntent` keeps it, and the SDK reads it when the host resumes.
 */
export function rnMainActivityNewIntent(): string {
  return [
    'override fun onNewIntent(intent: android.content.Intent) {',
    '  super.onNewIntent(intent)',
    '  setIntent(intent)',
    '}',
  ].join('\n')
}
