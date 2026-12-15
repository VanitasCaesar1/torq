import { CliError } from '../errors'

export interface Requirements {
  classes: string[]
  images: string[]
  fonts: string[]
  /**
   * The app code can send error frames: it holds the text `js_error@`, which `errorFrames.ts` in `nitro-ui-torq` 0.5
   * contains. It is not part of the manifest. A server older than error groups would count such reasons as unknown ones.
   */
  reportsFrames: boolean
  /**
   * The app code holds the text `__torqAssets`, which the shared core of an SDK that places and downloads update files
   * sets when it loads (update-assets.md, section 7). It is not part of the manifest.
   */
  hasAssetsMarker: boolean
}

const FRAMEWORK_ID = /framework\?\.id !== "([0-9a-f]{64})"/g
const HYBRID_CLASS = /getHybridClass\(\s*["']([^"']+)["']\s*\)/g
const ASSET_NAME = /nitro_(image|webp|font)_[0-9a-f]{64}/g
const FRAMEWORK_KEYS = new Set(['HybridObject', 'NitroModulesProxy'])
const FRAMEWORK_PREFIXES = ['core.', 'renderer.', 'navigation.', 'networking.', 'dev.']

/** The framework id NitroUI writes at the top of the app code. Fails unless it matches exactly once. */
export function extractFrameworkId(code: string): string {
  const matches = [...code.matchAll(FRAMEWORK_ID)]
  if (matches.length !== 1 || !matches[0]?.[1]) {
    throw new CliError(`expected the app code to hold the framework id check exactly once, found ${matches.length}`)
  }
  return matches[0][1]
}

function isFrameworkClass(key: string): boolean {
  return FRAMEWORK_KEYS.has(key) || FRAMEWORK_PREFIXES.some((prefix) => key.startsWith(prefix))
}

const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort()

/** Native classes and bundled assets the app code needs. Framework classes are left out. */
export function scanRequirements(code: string): Requirements {
  const classes = [...code.matchAll(HYBRID_CLASS)].map((m) => m[1] as string).filter((key) => !isFrameworkClass(key))
  const images: string[] = []
  const fonts: string[] = []
  for (const match of code.matchAll(ASSET_NAME)) {
    ;(match[1] === 'font' ? fonts : images).push(match[0])
  }
  return {
    classes: sorted(classes),
    images: sorted(images),
    fonts: sorted(fonts),
    reportsFrames: code.includes('js_error@'),
    hasAssetsMarker: code.includes('__torqAssets'),
  }
}
