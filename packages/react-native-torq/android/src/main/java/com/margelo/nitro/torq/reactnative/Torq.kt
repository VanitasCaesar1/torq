package com.margelo.nitro.torq.reactnative

import android.app.ActivityManager
import android.app.Application
import android.content.Context
import android.content.pm.ApplicationInfo
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.util.Log
import com.margelo.nitro.torq.TorqBinary
import com.margelo.nitro.torq.TorqConfigLoader
import com.margelo.nitro.torq.TorqEnvironment
import com.margelo.nitro.torq.TorqStore
import com.margelo.nitro.torq.TorqVerify
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors

/**
 * What the app's `MainApplication` calls, and the one place that builds the `TorqEnvironment`.
 *
 * Nothing in this object's public API is a Nitro, JNI or C++ type, so the app compiles against it with no native
 * headers: `Torq.jsBundleFile(applicationContext)`, `Torq::handleInstanceException` and `Torq.isRestartProcess(context)`.
 *
 * `TorqStore` is not thread-safe, and React Native reaches it from the main thread (`jsBundleFile`, the launch gate),
 * the JavaScript thread (every `HybridTorq` method) and the fatal handlers. So every call into it runs on one thread,
 * named `torq-store`, through [onStore]. The restart and the process-name check follow hot-updater's restart activity
 * (MIT) and ProcessPhoenix's `isPhoenixProcess` (Apache-2.0); the launch gate is in `TorqLaunchGate.kt`.
 */
object Torq {
  internal const val TAG = "Torq"

  /** Everything built from the app's manifest and assets. Null when Torq is off in this build. */
  internal class Live(
    val store: TorqStore,
    val binary: TorqBinary,
    val binaryText: String,
    val context: Context,
  )

  @Volatile private var storeThread: Thread? = null

  private val executor =
    Executors.newSingleThreadExecutor { task ->
      Thread(task, "torq-store").also {
        it.isDaemon = true
        storeThread = it
      }
    }

  // Written only on the store thread, read from anywhere.
  @Volatile private var runtime: Live? = null
  private var attempted = false

  // `jsBundleFile` answers once per process, since React Native reads the path once.
  private val loadLock = Any()
  private var loaded = false
  private var bundlePath: String? = null

  @Volatile private var countedCallback: (() -> Unit)? = null
  @Volatile private var countedLate = false

  /** Runs [block] on the store thread and returns its result. A call already on that thread runs inline. */
  internal fun <T> onStore(block: () -> T): T {
    if (Thread.currentThread() === storeThread) return block()
    try {
      return executor.submit(Callable { block() }).get()
    } catch (error: ExecutionException) {
      throw error.cause ?: error
    }
  }

  /**
   * The saved update's file to load, or null for the embedded bundle (`index.android.bundle`). Also null when Torq is
   * off: no config, no valid `torq-binary.json`, or a debuggable build. Never throws.
   */
  @JvmStatic
  fun jsBundleFile(context: Context): String? {
    synchronized(loadLock) {
      if (loaded) return bundlePath
      loaded = true
      bundlePath =
        try {
          begin(context.applicationContext)
        } catch (error: Throwable) {
          Log.e(TAG, "Torq is off for this launch: ${error.message}", error)
          null
        }
      return bundlePath
    }
  }

  private fun begin(context: Context): String? {
    // Runs on the main thread, before React Native starts. The launch gate decides inside the store thread's task, so
    // it and `countLaunch` (queued on the same thread) never overtake `beginLaunch`.
    val app = context as? Application ?: context.applicationContext as? Application
    var fallback = false
    if (app != null && !TorqLaunchGate.registered) {
      // The app removed TorqInitProvider: register here, and count every load, as NitroUI does.
      TorqLaunchGate.register(app)
      fallback = true
    }
    TorqLaunchGate.onReactActivityCreated = ::countLate
    return onStore {
      val torq = runtimeOnStoreThread(context) ?: return@onStore null
      val counted = TorqLaunchGate.loadRequested(everyLoadCounts = fallback)
      val relative = torq.store.beginLaunch(counted)
      Log.i(TAG, "counted=$counted activity=${TorqLaunchGate.firstReactActivity ?: "none"}")
      relative?.let { File(File(torq.context.noBackupFilesDir, "torq"), it).absolutePath }
    }
  }

  /**
   * A `ReactActivity` was created in a process whose load began headless: count it (R9). Runs on the store thread.
   */
  private fun countLate() {
    executor.execute {
      val store = runtime?.store ?: return@execute
      try {
        if (!store.countLaunch()) return@execute
        countedLate = true
        countedCallback?.let { fire(it) }
      } catch (error: Exception) {
        Log.w(TAG, "countLaunch failed: ${error.message}")
      }
    }
  }

  private fun fire(callback: () -> Unit) {
    try {
      callback()
    } catch (error: Throwable) {
      Log.w(TAG, "onCounted callback failed: ${error.message}")
    }
  }

  /** `HybridTorq.onCounted`: keeps one callback, and calls it at once when `countLaunch()` already counted this load. */
  internal fun setCountedCallback(callback: () -> Unit) {
    countedCallback = callback
    if (countedLate) fire(callback)
  }

  /**
   * The runtime for `HybridTorq`. Builds it on first use when the app never called [jsBundleFile], which leaves the
   * store without a launch: `markHealthy` then queues `hook_not_run`, as it does for NitroUI.
   */
  internal fun runtimeFor(context: Context?): Live? =
    onStore {
      runtime ?: if (!attempted && context != null) runtimeOnStoreThread(context.applicationContext) else null
    }

  private fun runtimeOnStoreThread(context: Context): Live? {
    if (!attempted) {
      attempted = true
      runtime =
        try {
          build(context)
        } catch (error: Exception) {
          Log.e(TAG, "Torq is off: ${error.message}", error)
          null
        }
    }
    return runtime
  }

  /** The one place a `TorqEnvironment` is built. */
  private fun build(context: Context): Live? {
    if (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) return null
    val config = TorqConfigLoader.load(context) ?: return null
    val text =
      try {
        context.assets.open("torq-binary.json").use { it.readBytes() }
      } catch (_: Exception) {
        Log.i(TAG, "Torq is off: this build has no torq-binary.json")
        return null
      }
    val binary = TorqBinary.parse(text, "android")
    if (binary == null) {
      Log.w(TAG, "Torq is off: torq-binary.json is not a valid identity resource for Android")
      return null
    }
    val assetIndex = TorqAssetIndex(context)
    val day = SimpleDateFormat("yyyy-MM-dd", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }
    val env =
      TorqEnvironment(
        directory = File(context.noBackupFilesDir, "torq"),
        config = config,
        binaryKey = TorqConfigLoader.binaryKey(context),
        // The embedded bundle is the asset index.android.bundle, which holds Hermes bytecode.
        embeddedBytecodeVersion = {
          try {
            context.assets.open("index.android.bundle").use { TorqVerify.hermesVersion(it) }
          } catch (_: Exception) {
            null
          }
        },
        // React Native updates carry no fonts: their manifests have empty classes and images.
        hasFont = { false },
        today = { synchronized(day) { day.format(Date()) } },
        newUUID = { UUID.randomUUID().toString() },
        nowMs = { System.currentTimeMillis() },
        framework = "react-native",
        // The asset download runs steps on the store thread, from the thread `HybridTorq.fetchAssets` gives it.
        onStoreThread = { block -> onStore(block) },
        binaryHas = assetIndex::holds,
      )
    return Live(TorqStore(env), binary, String(text, Charsets.UTF_8), context)
  }

  /**
   * The `exceptionHandler` of `getDefaultReactHost`, bare apps only (R10). In a counted load, inside the window of an
   * unconfirmed update: reports the failure and restarts into the previous bundle, or ends the process when it cannot.
   * Otherwise (an uncounted load too) it throws [error], as `DefaultReactHostDelegate` does by default.
   */
  @JvmStatic
  fun handleInstanceException(error: Exception) {
    val torq = runtime
    val handled =
      try {
        torq != null && onStore { TorqRollback.onFatal(torq.store, actionsFor(torq.context)) }
      } catch (inner: Exception) {
        Log.w(TAG, "fatal handler failed: ${inner.message}")
        false
      }
    if (!handled) throw error
    Log.e(TAG, "the update failed: ${error.message}", error)
  }

  /** `HybridTorq.reload()`: true when a reload or restart started. */
  internal fun reload(context: Context?): Boolean {
    val torq = runtime
    val actions = actionsFor(torq?.context ?: context ?: return false)
    return onStore { TorqRollback.reload(torq?.store, actions) }
  }

  private fun actionsFor(context: Context): TorqProcessActions =
    object : TorqProcessActions {
      override fun activityResumed() = TorqLaunchGate.hasResumedActivity

      override fun restart() = TorqRestartActivity.start(context, TorqLaunchGate.resumedActivity)

      override fun killLater() {
        Handler(Looper.getMainLooper()).postDelayed(::kill, 10_000)
      }

      override fun kill() {
        Process.killProcess(Process.myPid())
        // killProcess is asynchronous; make sure nothing else runs.
        Runtime.getRuntime().exit(10)
      }

      override fun log(line: String) {
        Log.w(TAG, line)
      }
    }

  /**
   * True in the process `TorqRestartActivity` runs in. `MainApplication.onCreate` runs there too, as in any process
   * of the app; skip SDK setup and analytics when this is true, as ProcessPhoenix's `isPhoenixProcess` allows.
   */
  @JvmStatic
  fun isRestartProcess(context: Context): Boolean = processName(context)?.endsWith(":torq_restart") == true

  private fun processName(context: Context): String? {
    if (Build.VERSION.SDK_INT >= 28) return Application.getProcessName()
    val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return null
    val pid = Process.myPid()
    return manager.runningAppProcesses?.firstOrNull { it.pid == pid }?.processName
  }
}
