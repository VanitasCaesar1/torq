package com.margelo.nitro.torq

import android.content.Context
import android.os.Handler
import android.os.Looper
import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import java.io.File
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors

/** The store for this process. Null until `TorqInitializer` creates it, or when the manifest has no Torq config. */
internal object TorqRuntime {
  var store: TorqStore? = null
    private set

  /** The application context, kept for the notification calls (permission, push registration). */
  @Volatile var appContext: Context? = null
    private set

  fun ensure(activity: Context) {
    // The store lives for the whole process, so it must not hold the Activity.
    val context = activity.applicationContext
    appContext = context
    if (store != null) return
    val config = TorqConfigLoader.load(context) ?: return
    val day = SimpleDateFormat("yyyy-MM-dd", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }
    // NitroUI stores fonts as Android font resources.
    val hasFont: (String) -> Boolean = { name -> context.resources.getIdentifier(name, "font", context.packageName) != 0 }
    store =
      TorqStore(
        TorqEnvironment(
          directory = File(context.noBackupFilesDir, "torq"),
          config = config,
          binaryKey = TorqConfigLoader.binaryKey(context),
          // The embedded bundle is the asset main.js, which holds Hermes bytecode despite its name.
          embeddedBytecodeVersion = {
            try {
              context.assets.open("main.js").use { TorqVerify.hermesVersion(it) }
            } catch (_: Exception) {
              null
            }
          },
          hasFont = hasFont,
          today = { synchronized(day) { day.format(java.util.Date()) } },
          newUUID = { UUID.randomUUID().toString() },
          nowMs = { System.currentTimeMillis() },
          // The asset download runs its store steps on the main thread, where JavaScript and the store live.
          onStoreThread = ::onMainThread,
          // Only a font can be in the binary: a `fonts/<name>.<format>` key is held when the binary has `<name>`.
          binaryHas = { key, _ -> TorqAssets.fontName(key)?.let(hasFont) ?: false },
        ),
      )
  }

  /** Runs [block] on the main thread and waits for it: inline when already there, else posted to the main looper. */
  private fun onMainThread(block: () -> Unit) {
    val main = Looper.getMainLooper()
    if (Looper.myLooper() == main) return block()
    val done = CountDownLatch(1)
    var failure: Throwable? = null
    val posted =
      Handler(main).post {
        try {
          block()
        } catch (error: Throwable) {
          failure = error
        } finally {
          done.countDown()
        }
      }
    // A refused post would leave this thread waiting for ever, with the asset lock held.
    if (!posted) throw IllegalStateException("Torq: main looper is not running")
    done.await()
    failure?.let { throw it }
  }
}

/** The asset download blocks its thread, so it runs here, never on JavaScript's thread (the main thread). */
private val assetsExecutor = Executors.newSingleThreadExecutor { task -> Thread(task, "torq-assets").apply { isDaemon = true } }

// JSRuntime runs JavaScript on the main thread, so Nitro calls these synchronous methods there.
class HybridTorq : HybridTorqSpec() {
  companion object : HybridTorqSpec.Companion {
    override fun getState(): String = TorqRuntime.store?.stateJson() ?: "{}"

    override fun markHealthy(ranUpdateId: String?, frameworkId: String) {
      TorqRuntime.store?.markHealthy(ranUpdateId, frameworkId)
    }

    override fun reportFailure(reason: String) {
      TorqRuntime.store?.reportFailure(reason)
    }

    override fun rejectUpdate(manifest: String, reason: String) {
      TorqRuntime.store?.rejectUpdate(manifest, reason)
    }

    override fun reportEvent(eventJson: String) {
      TorqRuntime.store?.reportEvent(eventJson)
    }

    override fun dropEvents(idsJson: String) {
      TorqRuntime.store?.dropEvents(idsJson)
    }

    override fun stageUpdate(manifest: String, signature: String, bundle: ArrayBuffer, frameworkId: String): String {
      val store = TorqRuntime.store ?: return "invalid"
      return store.stageUpdate(manifest, signature, bundle.toByteArray(), frameworkId)
    }

    override fun resetToEmbedded() {
      TorqRuntime.store?.resetToEmbedded()
    }

    override fun newLaunchNonce(): String = TorqVerify.newLaunchNonce()

    override fun verifyLaunchAnswer(requestBody: String, status: Double, responseBody: String): String {
      val code = status.takeIf { it.isFinite() && it == Math.rint(it) && it in 0.0..999.0 }?.toInt()
      val store = TorqRuntime.store
      if (store == null || code == null) return """{"ok":false,"reason":"unsigned"}"""
      return store.verifyLaunchAnswer(requestBody, code, responseBody)
    }

    override fun hasFont(name: String): Boolean = TorqRuntime.store?.hasFont(name) ?: false

    override fun fetchAssets(manifest: String, signature: String, frameworkId: String): Promise<String> {
      val promise = Promise<String>()
      val store = TorqRuntime.store
      assetsExecutor.execute {
        try {
          promise.resolve(
            if (store == null) "invalid" else TorqAssets.fetch(store, manifest, signature, frameworkId)
          )
        } catch (error: Throwable) {
          promise.reject(error)
        }
      }
      return promise
    }

    override fun fetchLaunch(url: String, body: String, deadlineMs: Double): Promise<String> {
      val promise = Promise<String>()
      val store = TorqRuntime.store
      assetsExecutor.execute {
        try {
          promise.resolve(
            if (store == null) """{"error":"network"}""" else TorqAssets.fetchLaunch(store.env, url, body, TorqAssets.deadline(deadlineMs))
          )
        } catch (error: Throwable) {
          promise.reject(error)
        }
      }
      return promise
    }

    override fun downloadUpdate(
      manifest: String, signature: String, url: String, frameworkId: String, deadlineMs: Double,
    ): Promise<String> {
      val promise = Promise<String>()
      val store = TorqRuntime.store
      assetsExecutor.execute {
        try {
          promise.resolve(
            if (store == null) "invalid"
            else TorqAssets.downloadUpdate(store, manifest, signature, url, frameworkId, TorqAssets.deadline(deadlineMs))
          )
        } catch (error: Throwable) {
          promise.reject(error)
        }
      }
      return promise
    }

    override fun getLoadedAssets(): String = TorqRuntime.store?.loadedAssets() ?: ""

    // A key that is not placed throws, so a font that should be there stops the bundle instead of going missing.
    override fun readAssetFile(key: String): ArrayBuffer {
      val bytes = TorqRuntime.store?.readAssetFile(key) ?: throw IllegalStateException("Torq: no placed file for $key")
      return ArrayBuffer.copy(bytes)
    }

    override fun getAnnouncements(): String = TorqRuntime.store?.announcementsJson() ?: "[]"

    override fun setAnnouncements(json: String) {
      TorqRuntime.store?.setAnnouncements(json)
    }

    override fun setInstallReport(json: String) {
      TorqRuntime.store?.setInstallReport(json)
    }

    override fun getInstallReport(): String = TorqRuntime.store?.installReportJson() ?: ""

    override fun dismissAnnouncement(id: String) {
      TorqRuntime.store?.dismissAnnouncement(id)
    }

    override fun getDeviceInfo(): String = TorqScreen.deviceInfoJson()

    override fun captureScreenshot(maxEdge: Double, quality: Double): String {
      val store = TorqRuntime.store ?: return ""
      if (!maxEdge.isFinite() || !quality.isFinite()) return ""
      return TorqScreen.capture(maxEdge.toInt(), quality, store.screenshotCaptureFile)
    }

    override fun queueFeedback(reportJson: String, screenshotPath: String): String =
      TorqRuntime.store?.queueFeedback(reportJson, screenshotPath) ?: ""

    override fun getQueuedFeedback(): String = TorqRuntime.store?.queuedFeedbackJson() ?: "[]"

    override fun dropQueuedFeedback(id: String, number: Double, replyToken: String) {
      TorqRuntime.store?.dropQueuedFeedback(id, if (number.isFinite()) number.toInt() else 0, replyToken)
    }

    override fun readQueuedScreenshot(id: String): ArrayBuffer =
      ArrayBuffer.copy(TorqRuntime.store?.readQueuedScreenshot(id) ?: ByteArray(0))

    override fun getSentFeedback(): String = TorqRuntime.store?.sentFeedbackJson() ?: "[]"

    override fun recordFeedbackReplies(replyToken: String, state: String, seen: Double, checkedAt: Double) {
      if (!seen.isFinite() || !checkedAt.isFinite()) return
      TorqRuntime.store?.recordFeedbackReplies(replyToken, state, seen.toInt(), checkedAt.toLong())
    }

    // Notifications

    private fun context(): Context = TorqRuntime.appContext ?: throw IllegalStateException("Torq: the app has not started")

    override fun notificationPermission(): String = TorqNotifications.permission(context())

    override fun requestNotificationPermission(provisional: Boolean): Promise<String> {
      val promise = Promise<String>()
      try {
        // Android has no provisional state, so `provisional` changes nothing here.
        TorqNotifications.requestPermission(context()) { promise.resolve(it) }
      } catch (error: Throwable) {
        promise.reject(error)
      }
      return promise
    }

    override fun registerForPush(): Promise<String> {
      val promise = Promise<String>()
      try {
        TorqNotifications.registerForPush(context()) { promise.resolve(it) }
      } catch (error: Throwable) {
        promise.reject(error)
      }
      return promise
    }

    override fun addOnPushTokenListener(callback: Callback<(json: String) -> Unit>): Callback<() -> Unit> =
      listen(TorqNotifications.tokenEvents, callback)

    override fun addOnPushReceivedListener(callback: Callback<(json: String) -> Unit>): Callback<() -> Unit> =
      listen(TorqNotifications.receivedEvents, callback)

    override fun addOnPushOpenedListener(callback: Callback<(json: String) -> Unit>): Callback<() -> Unit> =
      listen(TorqNotifications.openedEvents, callback)

    override fun setInstallSecret(secret: String) {
      TorqRuntime.store?.setInstallSecret(secret)
    }

    override fun resetInstallId(): String = TorqRuntime.store?.resetInstallId() ?: ""

    /** Adds a native listener that calls the JavaScript function, and returns the function that removes it. */
    @Suppress("UNCHECKED_CAST")
    private fun listen(hub: TorqEventHub, callback: Callback<(json: String) -> Unit>): Callback<() -> Unit> {
      val call = callback as Callback.Arity1<String, Unit>
      val remove = hub.add { json -> call.callAndForget(json) }
      return Callback.native { remove() }
    }
  }
}
