package com.margelo.nitro.torq

/**
 * Which update file a launch runs, and what happens when it fails to load. No Android or NitroUI classes, so the JVM
 * can test it. `TorqBundleProvider` hands NitroUI's callbacks to it.
 *
 * The files are the store's relative paths. A launch has one chain: the update `beginLaunch()` picked, then at most one
 * fallback after it fails, then the embedded bundle. NitroUI makes the same two attempts at most, so a second failure
 * only records the failure.
 *
 * @param begin the store's `beginLaunch()`.
 * @param loaded the id the store says it loaded, read right after [begin] and after each fallback.
 * @param failed the store's `loadFailed(id)`: records the failure and answers the next file.
 */
class TorqLaunchChain(
  private val begin: () -> String?,
  private val loaded: () -> String?,
  private val failed: (String) -> String?,
) {
  /** The file this launch is running now; null when it runs the embedded bundle. */
  var running: String? = null
    private set

  private var runningId: String? = null
  private var fallbacks = 0

  /** Starts a launch (cold start or reload): runs `beginLaunch()` and answers the file to run, or null for the embedded bundle. */
  @Synchronized
  fun resolve(): String? {
    fallbacks = 0
    running = begin()
    runningId = if (running == null) null else loaded()
    return running
  }

  /**
   * The running update failed to load. Records it and answers the file to try next, or null for the embedded bundle.
   * Null without recording anything when no update is running, so an error in the embedded bundle never fails an update.
   */
  @Synchronized
  fun failure(): String? {
    val id = runningId ?: return null
    val next = failed(id)
    fallbacks += 1
    if (fallbacks > 1 || next == null) {
      running = null
      runningId = null
      return null
    }
    running = next
    runningId = loaded()
    return next
  }
}
