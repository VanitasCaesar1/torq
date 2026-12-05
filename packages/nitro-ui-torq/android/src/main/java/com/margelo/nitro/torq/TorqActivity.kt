package com.margelo.nitro.torq

import android.content.Context
import android.os.Bundle
import com.margelo.nitroui.runtime.NitroActivity
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/**
 * Extend this instead of `NitroActivity` to run Torq updates.
 *
 * `NitroActivity.startBundled()` reads `bundleAsset`, copies the asset to `filesDir/main.js`, creates a
 * `JSRuntime`, and evaluates the copy. `JSRuntime`'s constructor calls `getApplicationContext()` after the
 * copy and before the evaluation, so that call is where an update replaces the copy. If NitroUI changes
 * this order the hook does not fire, `beginLaunch()` does not run, and the embedded bundle loads.
 */
open class TorqActivity : NitroActivity() {
  private val hook = TorqLoadHook()

  override val bundleAsset: String
    get() {
      hook.onBundleAssetRead()
      return "main.js"
    }

  override fun onCreate(savedInstanceState: Bundle?) {
    TorqRuntime.ensure(this)
    super.onCreate(savedInstanceState)
  }

  override fun onResume() {
    super.onResume()
    TorqScreen.resumed(this)
  }

  override fun onPause() {
    TorqScreen.paused(this)
    super.onPause()
  }

  override fun getApplicationContext(): Context {
    // Capturing a stack trace is costly, and apps call this often: only do it while the hook is armed.
    if (hook.armed && hook.shouldInstall(Thread.currentThread().stackTrace)) installUpdate()
    return super.getApplicationContext()
  }

  /** Runs `beginLaunch()` and, when an update should load, writes its bytes over `filesDir/main.js`. */
  private fun installUpdate() {
    val store = TorqRuntime.store ?: return
    val relative = store.beginLaunch() ?: return
    val update = store.fileFor(relative)
    if (!update.isFile) return // The embedded bundle runs; markHealthy sees the id mismatch and reports hook_miss.
    try {
      val target = File(filesDir, "main.js")
      val temp = File(filesDir, "main.js.torq")
      update.copyTo(temp, overwrite = true)
      Files.move(temp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
    } catch (_: Exception) {
      // The embedded copy stays in place.
    }
  }
}
