package com.margelo.nitro.torq.reactnative

import android.util.Log
import com.facebook.proguard.annotations.DoNotStrip
import com.margelo.nitro.NitroModules
import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Promise
import com.margelo.nitro.torq.TorqAssets
import com.margelo.nitro.torq.TorqNotifications
import com.margelo.nitro.torq.TorqVerify
import java.util.concurrent.Executors
import androidx.annotation.Keep

/**
 * The Nitro spec (`src/specs/Torq.nitro.ts`). Every method that touches the store runs on the store thread, through
 * `Torq.onStore`. When Torq is off in this build (a debuggable build, or no identity resource) the methods answer
 * as an empty store would, and `getBinary()` is "".
 */
@DoNotStrip
@Keep
class HybridTorq : HybridTorqSpec() {
  private companion object {
    val assetsExecutor = Executors.newSingleThreadExecutor { task -> Thread(task, "torq-assets").also { it.isDaemon = true } }
  }

  private fun runtime(): Torq.Live? = Torq.runtimeFor(NitroModules.applicationContext)

  private fun <T> withStore(fallback: T, block: (com.margelo.nitro.torq.TorqStore, Torq.Live) -> T): T {
    val torq = runtime() ?: return fallback
    return Torq.onStore { block(torq.store, torq) }
  }

  override fun getState(): String = withStore("{}") { store, _ -> store.stateJson() }

  // The framework id is the binary's own, never the one JavaScript passes (design, section 2).
  override fun markHealthy(ranUpdateId: String?, frameworkId: String): Boolean =
    withStore(false) { store, torq -> store.markHealthy(ranUpdateId, torq.binary.frameworkId) }

  override fun reportFailure(reason: String): Boolean = withStore(false) { store, _ -> store.reportFailure(reason) }

  override fun rejectUpdate(manifest: String, reason: String) {
    withStore(Unit) { store, _ -> store.rejectUpdate(manifest, reason) }
  }

  override fun reportEvent(eventJson: String) {
    withStore(Unit) { store, _ -> store.reportEvent(eventJson) }
  }

  override fun dropEvents(idsJson: String) {
    withStore(Unit) { store, _ -> store.dropEvents(idsJson) }
  }

  override fun stageUpdate(manifest: String, signature: String, bundle: ArrayBuffer, frameworkId: String): String {
    val bytes = bundle.toByteArray()
    return withStore("invalid") { store, torq -> store.stageUpdate(manifest, signature, bytes, torq.binary.frameworkId) }
  }

  /**
   * The download blocks its thread, so it runs on one background thread of its own (the store thread must stay free:
   * `TorqAssets.fetch` asks it for each store step). One thread also serialises calls from two JavaScript runtimes.
   */
  override fun fetchAssets(manifest: String, signature: String, frameworkId: String): Promise<String> {
    val promise = Promise<String>()
    assetsExecutor.execute {
      try {
        val torq = runtime()
        // The framework id is the binary's own, never the one JavaScript passes (design, section 2).
        promise.resolve(
          if (torq == null) "invalid" else TorqAssets.fetch(torq.store, manifest, signature, torq.binary.frameworkId)
        )
      } catch (error: Throwable) {
        promise.reject(error)
      }
    }
    return promise
  }

  /** The launch request, on the same background thread as the downloads. It never touches the store. */
  override fun fetchLaunch(url: String, body: String, deadlineMs: Double): Promise<String> {
    val promise = Promise<String>()
    assetsExecutor.execute {
      try {
        val torq = runtime()
        promise.resolve(
          if (torq == null) """{"error":"network"}"""
          else TorqAssets.fetchLaunch(torq.store.env, url, body, TorqAssets.deadline(deadlineMs))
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
    assetsExecutor.execute {
      try {
        val torq = runtime()
        // The framework id is the binary's own, never the one JavaScript passes (design, section 2).
        promise.resolve(
          if (torq == null) "invalid"
          else TorqAssets.downloadUpdate(torq.store, manifest, signature, url, torq.binary.frameworkId, TorqAssets.deadline(deadlineMs))
        )
      } catch (error: Throwable) {
        promise.reject(error)
      }
    }
    return promise
  }

  override fun getLoadedAssets(): String = withStore("") { store, _ -> store.loadedAssets() }

  override fun resetToEmbedded() {
    withStore(Unit) { store, _ -> store.resetToEmbedded() }
  }

  override fun newLaunchNonce(): String = TorqVerify.newLaunchNonce()

  override fun verifyLaunchAnswer(requestBody: String, status: Double, responseBody: String): String {
    val code = status.takeIf { it.isFinite() && it == Math.rint(it) && it in 0.0..999.0 }?.toInt()
    if (code == null) return """{"ok":false,"reason":"unsigned"}"""
    return withStore("""{"ok":false,"reason":"unsigned"}""") { store, _ ->
      store.verifyLaunchAnswer(requestBody, code, responseBody)
    }
  }

  override fun setInstallReport(json: String) {
    withStore(Unit) { store, _ -> store.setInstallReport(json) }
  }

  override fun getInstallReport(): String = withStore("") { store, _ -> store.installReportJson() }

  override fun getBinary(): String = runtime()?.binaryText ?: ""

  override fun reload(): Boolean =
    try {
      Torq.reload(NitroModules.applicationContext)
    } catch (error: Exception) {
      Log.w(Torq.TAG, "reload failed: ${error.message}")
      false
    }

  override fun onCounted(callback: () -> Unit) {
    Torq.setCountedCallback(callback)
  }

  // Notifications. `TorqNotifications` is shared with NitroUI; the host gives it this runtime's store and activity.

  private fun app(): android.content.Context {
    val context = NitroModules.applicationContext ?: throw IllegalStateException("Torq: the app has not started")
    TorqNotificationsHost.watchIntents()
    return context.applicationContext
  }

  override fun notificationPermission(): String = TorqNotifications.permission(app())

  override fun requestNotificationPermission(provisional: Boolean): Promise<String> {
    val promise = Promise<String>()
    try {
      // Android has no provisional state, so `provisional` changes nothing here.
      TorqNotifications.requestPermission(app()) { promise.resolve(it) }
    } catch (error: Throwable) {
      promise.reject(error)
    }
    return promise
  }

  override fun registerForPush(): Promise<String> {
    val promise = Promise<String>()
    try {
      TorqNotifications.registerForPush(app()) { promise.resolve(it) }
    } catch (error: Throwable) {
      promise.reject(error)
    }
    return promise
  }

  override fun addOnPushTokenListener(callback: (json: String) -> Unit): () -> Unit {
    app()
    return TorqNotifications.tokenEvents.add(callback)
  }

  override fun addOnPushReceivedListener(callback: (json: String) -> Unit): () -> Unit {
    app()
    return TorqNotifications.receivedEvents.add(callback)
  }

  override fun addOnPushOpenedListener(callback: (json: String) -> Unit): () -> Unit {
    app()
    return TorqNotifications.openedEvents.add(callback)
  }

  override fun setInstallSecret(secret: String) {
    withStore(Unit) { store, _ -> store.setInstallSecret(secret) }
  }

  override fun resetInstallId(): String = withStore("") { store, _ -> store.resetInstallId() }

  override fun notificationsMode(): String = TorqNotificationsHost.mode()
}
