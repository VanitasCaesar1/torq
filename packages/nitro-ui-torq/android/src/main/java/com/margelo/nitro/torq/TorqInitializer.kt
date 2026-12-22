package com.margelo.nitro.torq

import android.app.Activity
import android.app.Application
import android.os.Bundle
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
    // Another provider already installed (for example NitroUI's own OTA module) keeps the seat, as on iOS.
    if (NitroActivity.otaBundleProvider == null) NitroActivity.otaBundleProvider = TorqBundleProvider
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
