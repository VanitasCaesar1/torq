package com.margelo.nitro.torq

import android.app.Activity
import android.Manifest
import android.app.Application
import android.os.Bundle
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import com.margelo.nitroui.runtime.NitroActivity
import com.margelo.nitroui.runtime.NitroActivityInitializer

/**
 * NitroUI calls this from `NitroActivity.onCreate` for every app that depends on nitro-ui-torq (the CLI lists it from
 * `nitroUI.android.activityInitializer` in package.json), so `MainActivity` needs no Torq base class.
 */
object TorqInitializer : NitroActivityInitializer {
  private var screenWatched = false

  @Synchronized
  override fun onCreate(activity: NitroActivity) {
    TorqRuntime.ensure(activity)
    if (!screenWatched) {
      screenWatched = true
      activity.application.registerActivityLifecycleCallbacks(ScreenWatcher)
    }
    initNotifications(activity)
    // Another provider already installed (for example NitroUI's own OTA module) keeps the seat, as on iOS.
    if (NitroActivity.otaBundleProvider == null) NitroActivity.otaBundleProvider = TorqBundleProvider
  }

  /**
   * Notifications need no setup beyond this: the channels, the store, the permission launcher (an `ActivityResult` launcher
   * has to be registered before the Activity starts, which is why it is here) and the tap that started or reached this
   * Activity. The app's own `MainActivity` needs no code.
   */
  private fun initNotifications(activity: NitroActivity) {
    TorqNotifications.init(activity)
    TorqNotifications.storeProvider = { TorqRuntime.store }
    var pending: ((Boolean) -> Unit)? = null
    val launcher =
      activity.registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val done = pending
        pending = null
        done?.invoke(granted)
      }
    val requester =
      TorqPermissionRequester { onResult ->
        if (pending != null) {
          false
        } else {
          pending = onResult
          launcher.launch(Manifest.permission.POST_NOTIFICATIONS)
          true
        }
      }
    TorqNotifications.permissionRequester = requester
    activity.lifecycle.addObserver(
      object : DefaultLifecycleObserver {
        override fun onDestroy(owner: LifecycleOwner) {
          // A later Activity has its own launcher; this one must not be the one a request goes to.
          if (TorqNotifications.permissionRequester === requester) TorqNotifications.permissionRequester = null
        }
      },
    )
    // A tap on a push opens the launcher activity with the push's data as extras, or reaches a running one.
    TorqNotifications.handleIntent(activity.intent)
    activity.addOnNewIntentListener { TorqNotifications.handleIntent(it) }
    TorqNotifications.reportConflictIfAny(activity, TorqRuntime.store)
  }

  /** Tells `TorqScreen` which `NitroActivity` is in front, for the feedback screenshot. */
  private object ScreenWatcher : Application.ActivityLifecycleCallbacks {
    override fun onActivityResumed(activity: Activity) {
      if (activity is NitroActivity) TorqScreen.resumed(activity)
    }

    override fun onActivityPaused(activity: Activity) {
      if (activity is NitroActivity) TorqScreen.paused(activity)
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}

    override fun onActivityStarted(activity: Activity) {}

    override fun onActivityStopped(activity: Activity) {}

    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}

    override fun onActivityDestroyed(activity: Activity) {}
  }
}
