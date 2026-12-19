/**
 * This package's version, sent to the notification server as `sdkVersion`. It is a constant because a JSON import is not
 * something every bundler resolves; `test/version.test.ts` fails when it differs from `package.json`.
 */
export const SDK_VERSION = '0.5.1'
