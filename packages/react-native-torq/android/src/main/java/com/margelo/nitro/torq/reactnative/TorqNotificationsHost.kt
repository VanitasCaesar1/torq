package com.margelo.nitro.torq.reactnative

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.modules.core.PermissionAwareActivity
import com.margelo.nitro.NitroModules
import com.margelo.nitro.torq.TorqNotifications
import com.margelo.nitro.torq.TorqPermissionRequester

/**
 * What the shared `TorqNotifications` needs from React Native: the store (on its thread), the activity that asks for the
 * Android 13 permission, and the intent of a tap. Linked at process start by `TorqInitProvider` and again when
 * JavaScript first asks, so either order works.
 */
internal object TorqNotificationsHost {
  private const val PERMISSION_CODE = 0x7051
  private const val MODE_NAME = "torq_notifications_mode"

  @Volatile private var linked = false
  private var watching: ReactApplicationContext? = null
  private val prompt = TorqPendingPrompt()

  /** Idempotent. */
  @Synchronized
  fun link(context: Context) {
    if (linked) return
    linked = true
    val app = context.applicationContext
    TorqNotifications.init(app)
    TorqNotifications.storeProvider = { Torq.runtimeFor(app)?.store }
    TorqNotifications.onStoreThread = { block -> Torq.onStore { block() } }
    TorqNotifications.permissionRequester = TorqPermissionRequester(::requestPermission)
  }

  /** `torq` or `external`, as the Gradle build decided (`TORQ_NOTIFICATIONS_MODE` in `build.gradle`). */
  fun mode(): String = BuildConfig.TORQ_NOTIFICATIONS_MODE

  /**
   * Starts to watch the current activity's intent, `onNewIntent` and the host resuming, for taps on a Torq push. The
   * activity of a tap is the launcher activity; its intent holds the push's data as extras (notifications.md,
   * section 7). Safe to call again.
   */
  @Synchronized
  fun watchIntents() {
    val context = NitroModules.applicationContext ?: return
    link(context)
    if (watching !== context) {
      watching = context
      context.addActivityEventListener(
        object : BaseActivityEventListener() {
          override fun onNewIntent(intent: Intent) {
            TorqNotifications.handleIntent(intent)
          }
        },
      )
      // After Android restarts the process, React Native drops the tap's intent while its context starts, and the first
      // calls run before there is an activity. The app's `setIntent` keeps the intent; read it once the host resumes.
      context.addLifecycleEventListener(
        object : LifecycleEventListener {
          override fun onHostResume() {
            TorqNotifications.handleIntent(context.currentActivity?.intent)
          }

          override fun onHostPause() {}

          override fun onHostDestroy() {}
        },
      )
    }
    TorqNotifications.handleIntent(context.currentActivity?.intent)
    // A build that compiles Torq's messaging service in is the build that chose Torq's push: another service next to it
    // is a conflict. A build in `external` mode has none of Torq's, so another library's two are not Torq's to report.
    if (mode() == "torq") {
      val app = context.applicationContext
      TorqNotifications.onStoreThread { TorqNotifications.reportConflictIfAny(app, TorqNotifications.storeProvider()) }
    }
  }

  private fun requestPermission(onResult: (Boolean) -> Unit): Boolean {
    val activity = NitroModules.applicationContext?.currentActivity as? PermissionAwareActivity ?: return false
    val begin = prompt.begin(activity, onResult)
    // The activity that asked before was recreated: its answer will never come, so answer it with what the system says now.
    begin.lost?.invoke(false)
    if (!begin.taken) return false
    return try {
      activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), PERMISSION_CODE) { code, _, results ->
        if (code != PERMISSION_CODE) return@requestPermissions false
        prompt.finish()?.invoke(results.isNotEmpty() && results[0] == PackageManager.PERMISSION_GRANTED)
        true
      }
      true
    } catch (_: Throwable) {
      prompt.finish()
      false
    }
  }
}
