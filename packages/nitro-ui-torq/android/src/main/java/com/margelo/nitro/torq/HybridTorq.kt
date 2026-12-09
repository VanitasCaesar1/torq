package com.margelo.nitro.torq

import android.content.Context
import com.margelo.nitro.core.ArrayBuffer
import java.io.File
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import java.util.UUID

/** The store for this process. Nil until `TorqActivity` creates it, or when the manifest has no Torq config. */
internal object TorqRuntime {
  var store: TorqStore? = null
    private set

  fun ensure(activity: Context) {
    if (store != null) return
    // The store lives for the whole process, so it must not hold the Activity.
    val context = activity.applicationContext
    val config = TorqConfigLoader.load(context) ?: return
    val day = SimpleDateFormat("yyyy-MM-dd", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }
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
          // NitroUI stores fonts as Android font resources.
          hasFont = { name -> context.resources.getIdentifier(name, "font", context.packageName) != 0 },
          today = { synchronized(day) { day.format(java.util.Date()) } },
          newUUID = { UUID.randomUUID().toString() },
          nowMs = { System.currentTimeMillis() },
        ),
      )
  }
}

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
  }
}
