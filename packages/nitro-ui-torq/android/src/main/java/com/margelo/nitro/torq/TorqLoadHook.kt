package com.margelo.nitro.torq

/**
 * Decides when `TorqActivity` should swap in an update. No Android dependency, so the JVM can test it.
 *
 * `NitroActivity.startBundled()` reads `bundleAsset`, copies the asset to `filesDir/main.js`, creates a
 * `JSRuntime` (whose constructor calls `getApplicationContext()`), then evaluates the copy. The swap has to
 * happen after the copy and before the evaluation, which is the `getApplicationContext()` call made from
 * `JSRuntime.<init>`.
 */
class TorqLoadHook {
  /** True between a `bundleAsset` read and the install. Lets callers skip capturing a stack trace. */
  var armed = false
    private set

  /** Called when the `bundleAsset` getter runs. Only arms the hook, so reading it twice is harmless. */
  fun onBundleAssetRead() {
    armed = true
  }

  /** True once per armed read, and only when the caller is `JSRuntime.<init>`. */
  fun shouldInstall(stack: Array<StackTraceElement>): Boolean {
    if (!armed) return false
    val fromRuntime = stack.any { it.className == RUNTIME_CLASS && it.methodName == "<init>" }
    if (!fromRuntime) return false
    armed = false
    return true
  }

  companion object {
    const val RUNTIME_CLASS = "com.margelo.nitroui.runtime.JSRuntime"
  }
}
