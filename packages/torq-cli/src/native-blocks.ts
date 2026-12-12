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
