// Globals that Torq's published bundles and React Native define. The base config's `types: ["bun-types"]` keeps React
// Native's own declarations out. `ErrorUtils` and `HermesInternal` are not here: React Native declares them as `const`,
// so `index.ts` reads them through a typed view of `globalThis` instead.
declare global {
  var __torqUpdateId: string | undefined
  /** Set to 1 by the shared core when it loads: this JavaScript can place and use an update's asset files. */
  var __torqAssets: number | undefined
  var __torqClient: string | undefined
  var __DEV__: boolean
}

export {}
