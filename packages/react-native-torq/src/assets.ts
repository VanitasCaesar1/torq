/**
 * The asset resolver (docs/designs/update-assets.md, section 6). A running update's images are not next to its bundle
 * file, so React Native's own resolver would point at nothing. This installs one source transformer, through React
 * Native's public `Image.resolveAssetSource.addCustomSourceTransformer`, that answers from the loaded release's
 * placement (`getLoadedAssets()`): a placed key resolves to its file in the asset store, and every other key resolves
 * as if the embedded bundle were running. With the embedded bundle loaded it answers nothing, so React Native's default
 * stands.
 *
 * `expo-asset`'s `Asset.fx.ts` (MIT) uses the same hook.
 */

/** React Native's `ResolvedAssetSource`: what `Image` and `expo-image` read. */
export interface ResolvedSource {
  uri: string
  [field: string]: unknown
}

/** The part of React Native's `AssetSourceResolver` the transformer uses. */
export interface AssetResolver {
  asset: unknown
  constructor: new (serverUrl: string | null, jsbundleUrl: string | null, asset: unknown) => AssetResolver
  scaledAssetPath(): ResolvedSource
  drawableFolderInBundle(): ResolvedSource
  defaultAsset(): ResolvedSource
  fromSource(source: string): ResolvedSource
}

/** `Image.resolveAssetSource`. A number is an id of the asset registry; it answers null past the last id. */
export interface ResolveAssetSource {
  (source: number): ResolvedSource | null | undefined
  addCustomSourceTransformer(transformer: (resolver: AssetResolver) => ResolvedSource | null): void
}

/** `getLoadedAssets()`, parsed. */
export interface Placement {
  v: 1
  /** `file:///<app data>/torq/assets/`. */
  storeUrl: string
  /** The `.app` folder on iOS, null on Android. */
  binaryDir: string | null
  /** The keys the loaded release supplies, each with its file name in the asset store. */
  placed: Record<string, string>
}

export interface AssetsDeps {
  native: { getLoadedAssets(): string }
  resolveAssetSource: ResolveAssetSource
  /** `Platform.OS`. */
  platform: string
  /** `__DEV__`: the self-check warns in development builds. */
  dev: boolean
}

export interface Assets {
  /**
   * Checks that the transformer still answers, when the loaded release placed any file. Returns `assets:resolver` when
   * another library replaced the transformer chain after Torq installed its own, else null. It only reports.
   */
  selfCheck(): string | null
}

export const RESOLVER_REASON = 'assets:resolver'

/** The most asset ids the self-check tries. Ids start at 1 and the walk ends at the first one with no asset. */
const SELF_CHECK_LIMIT = 5000

const hasOwn = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key)

/** The placement in `text`, or null for `""` (the embedded bundle, or a release with no list) and for anything unreadable. */
export function parsePlacement(text: string): Placement | null {
  if (text === '') return null
  try {
    const value = JSON.parse(text) as Partial<Placement> | null
    if (value === null || typeof value !== 'object' || value.v !== 1) return null
    if (typeof value.storeUrl !== 'string' || !(value.binaryDir === null || typeof value.binaryDir === 'string')) {
      return null
    }
    const placed = value.placed
    if (placed === null || typeof placed !== 'object') return null
    for (const file of Object.values(placed)) if (typeof file !== 'string') return null
    return { v: 1, storeUrl: value.storeUrl, binaryDir: value.binaryDir, placed }
  } catch {
    return null
  }
}

/** Installs the transformer, and returns the self-check. */
export function installAssets(deps: AssetsDeps): Assets {
  const { native, resolveAssetSource, platform, dev } = deps
  let placement: Placement | null | undefined
  /** What the transformer decided on its last call, for the self-check; null when it has not run. */
  let last: { key: string; uri: string | null } | null = null

  const decision = () => last

  /** `getLoadedAssets()` parsed once per JavaScript runtime. A native module that cannot answer has no placement. */
  function current(): Placement | null {
    if (placement === undefined) {
      try {
        placement = parsePlacement(native.getLoadedAssets())
      } catch {
        placement = null
      }
    }
    return placement
  }

  resolveAssetSource.addCustomSourceTransformer((resolver) => {
    const loaded = current()
    if (loaded === null) return null
    // React Native's own class: no deep import, and the keys come from its own functions for the scale it picks.
    const Resolver = resolver.constructor
    const key =
      platform === 'ios'
        ? // The bundle command writes an asset outside the project root with each `../` turned into `_`.
          resolver.scaledAssetPath().uri.replace(/\.\.\//g, '_')
        : new Resolver(null, '', resolver.asset).drawableFolderInBundle().uri
    const file = hasOwn(loaded.placed, key) ? loaded.placed[key] : undefined
    if (file !== undefined) {
      const uri = loaded.storeUrl + file
      last = { key, uri }
      // `fromSource` keeps the asset's width, height and the scale React Native picks.
      return resolver.fromSource(uri)
    }
    last = { key, uri: null }
    // As if the embedded bundle were running: beside the `.app` on iOS, by resource name on Android.
    return new Resolver(null, loaded.binaryDir, resolver.asset).defaultAsset()
  })

  return {
    selfCheck() {
      const loaded = current()
      if (loaded === null || Object.keys(loaded.placed).length === 0) return null
      let registered = 0
      let ranOurs = false
      for (let id = 1; id <= SELF_CHECK_LIMIT; id++) {
        last = null
        let got: ResolvedSource | null | undefined
        try {
          got = resolveAssetSource(id)
        } catch {
          continue
        }
        // Past the last registered asset.
        if (got === null || got === undefined) break
        registered++
        const decided = decision()
        if (decided === null) continue
        ranOurs = true
        // Only an asset the release placed tells whether the answer is Torq's.
        if (decided.uri === null) continue
        if (got.uri === decided.uri) return null
        return report(dev)
      }
      // No asset resolved through this transformer at all: it is not in the chain, or something answers before it.
      if (registered > 0 && !ranOurs) return report(dev)
      return null
    },
  }
}

function report(dev: boolean): string {
  if (dev) {
    console.warn(
      'react-native-torq: another library replaced the image source transformer, so images from updates may not show. ' +
        'Import react-native-torq first, or remove the call to setCustomSourceTransformer.',
    )
  }
  return RESOLVER_REASON
}
