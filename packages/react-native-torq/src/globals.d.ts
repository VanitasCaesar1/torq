// Globals that React Native, Hermes and Torq's published bundles define. The base config's `types: ["bun-types"]`
// keeps React Native's own declarations out.
declare global {
  var __torqUpdateId: string | undefined
  /** Set to 1 by the shared core when it loads: this JavaScript can place and use an update's asset files. */
  var __torqAssets: number | undefined
  var __torqClient: string | undefined
  var __DEV__: boolean
  var ErrorUtils:
    | {
        getGlobalHandler(): (error: unknown, isFatal?: boolean) => void
        setGlobalHandler(handler: (error: unknown, isFatal?: boolean) => void): void
      }
    | undefined
  var HermesInternal:
    | {
        enablePromiseRejectionTracker?(options: {
          allRejections?: boolean
          onUnhandled?: (id: number, rejection: unknown) => void
          onHandled?: (id: number) => void
        }): void
      }
    | undefined
}

export {}
