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
