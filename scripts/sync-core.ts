/**
 * Copies the shared device code from `packages/torq-native-core` into each published package.
 *
 *   bun scripts/sync-core.ts            write every copy
 *   bun scripts/sync-core.ts --check    write nothing; list each copy that differs and exit 1 if any does
 *
 * Xcode, Gradle, nitrogen and Metro read the files inside each package, so the packages hold copies rather than
 * links. Each copy is its source with one line in front of it, and `--check` (CI and `scripts/pack.ts` run it) fails
 * when a copy was edited by hand or its source changed without a sync. Edit the core, then run this.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

const REPO = resolve(import.meta.dir, '..')
const CORE = 'packages/torq-native-core'
const NITRO = 'packages/nitro-ui-torq'
const NITRO_IOS = `${NITRO}/ios`
const NITRO_KOTLIN = `${NITRO}/android/src/main/java/com/margelo/nitro/torq`
const NITRO_JS = `${NITRO}/src`
const RN_KOTLIN = 'packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative'
// The Firebase half of notifications lives outside `src/main`, so a build without `torqNotifications=true` never sees it.
const NITRO_NOTIFICATIONS = `${NITRO}/android/src/notifications/java/com/margelo/nitro/torq`
const RN_NOTIFICATIONS = 'packages/react-native-torq/android/src/notifications/java/com/margelo/nitro/torq/reactnative'
const RN_IOS = 'packages/react-native-torq/ios/loader/core'
const RN_JS = 'packages/react-native-torq/src/core'

interface Row {
  /** The file under `packages/torq-native-core/`. */
  source: string
  /** Where each SDK keeps its copy, as a folder; the file keeps its name. */
  into: string[]
}

const IOS = ['TorqStore.swift', 'TorqAssets.swift', 'TorqVerify.swift', 'TorqConfig.swift']
const KOTLIN = [
  'TorqStore.kt',
  'TorqAssets.kt',
  'TorqVerify.kt',
  'TorqBase64.kt',
  'TorqConfig.kt',
  'TorqPushPayload.kt',
  'TorqNotifications.kt',
]
const KOTLIN_NOTIFICATIONS = ['TorqMessagingService.kt', 'TorqFirebaseBridge.kt']
const JS = [
  'launch.ts',
  'updateStore.ts',
  'installReport.ts',
  'launchWait.ts',
  'reload.ts',
  'errors.ts',
  'report.ts',
  'types.ts',
  'errorFrames.ts',
  'runtime.ts',
  'core.ts',
  'notifications.ts',
  'provider.tsx',
  'useTorq.ts',
]

/** The table of `docs/designs/react-native.md` ("The sync-core table"). */
export const ROWS: Row[] = [
  ...IOS.map((name) => ({ source: `ios/${name}`, into: [NITRO_IOS, RN_IOS] })),
  ...KOTLIN.map((name) => ({ source: `android/${name}`, into: [NITRO_KOTLIN, RN_KOTLIN] })),
  ...KOTLIN_NOTIFICATIONS.map((name) => ({
    source: `android/notifications/${name}`,
    into: [NITRO_NOTIFICATIONS, RN_NOTIFICATIONS],
  })),
  // Feedback screenshots are NitroUI's; the identity resource and the counting rule are React Native's.
  { source: 'ios/TorqScreenshotMath.swift', into: [NITRO_IOS] },
  { source: 'android/TorqScreenshotMath.kt', into: [NITRO_KOTLIN] },
  // NitroUI builds its Swift with C++ interop, which imports `UNNotificationPresentationOptions` and
  // `PropertyListSerialization.ReadOptions` as `Int` there, so this code does not compile in a NitroUI app. Nothing in
  // nitro-ui-torq uses it until its notifications ship, so only React Native gets it for now.
  ...['TorqBinary.swift', 'TorqLaunchRule.swift', 'TorqPushPayload.swift', 'TorqNotifications.swift'].map((name) => ({
    source: `ios/${name}`,
    into: [RN_IOS],
  })),
  ...['TorqBinary.kt', 'TorqLaunchRule.kt'].map((name) => ({ source: `android/${name}`, into: [RN_KOTLIN] })),
  ...JS.map((name) => ({ source: `js/${name}`, into: [NITRO_JS, RN_JS] })),
]

export function header(source: string): string {
  return `// Generated from ${CORE}/${source}. Edit it there.\n`
}

async function main() {
  const check = process.argv.includes('--check')
  const differing: string[] = []
  for (const row of ROWS) {
    const text = await readFile(join(REPO, CORE, row.source), 'utf8')
    const wanted = header(row.source) + text
    const name = row.source.slice(row.source.lastIndexOf('/') + 1)
    for (const folder of row.into) {
      const path = join(REPO, folder, name)
      const have = await readFile(path, 'utf8').catch(() => null)
      if (have === wanted) continue
      differing.push(`${folder}/${name}`)
      if (!check) {
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, wanted)
      }
    }
  }
  if (check) {
    if (differing.length === 0) {
      console.log(`sync-core: ${ROWS.reduce((n, row) => n + row.into.length, 0)} copies match their sources.`)
      return
    }
    console.error('sync-core: these copies differ from their source plus header. Run `bun run sync-core`:')
    for (const path of differing) console.error(`  ${path}`)
    process.exit(1)
  }
  console.log(
    differing.length === 0
      ? 'sync-core: every copy was already current.'
      : `sync-core: wrote ${differing.length} copies.`,
  )
}

if (import.meta.main) await main()
