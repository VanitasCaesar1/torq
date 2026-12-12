// Globals that NitroUI and Torq's published bundles define.
declare global {
  var __torqUpdateId: string | undefined
  /** Set to 1 by the shared core when it loads: this JavaScript can place and use an update's asset files. */
  var __torqAssets: number | undefined
  var __nitroUIFramework: { id: string } | undefined
}

export {}
