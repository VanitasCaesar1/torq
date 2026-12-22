package com.margelo.nitro.torq.reactnative

import android.app.Application
import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri

/**
 * Registers the launch gate before `Application.onCreate`. Android creates a process's content providers first, so the
 * gate sees every activity of the process, `MainActivity` included. Doing it in `Torq.jsBundleFile` would be too late.
 * It stores nothing and answers no query. Apps should not remove it (the docs say so): without it every load counts.
 */
class TorqInitProvider : ContentProvider() {
  override fun onCreate(): Boolean {
    (context?.applicationContext as? Application)?.let {
      TorqLaunchGate.register(it)
      if (java.io.File(it.filesDir, "spike-webview").exists()) android.webkit.WebView(it).loadData("a", "text/plain", null)
      // The spike: a launch that asks for it restarts itself after a while, as a rollback does.
      it.registerActivityLifecycleCallbacks(
        object : Application.ActivityLifecycleCallbacks {
          override fun onActivityCreated(activity: android.app.Activity, state: android.os.Bundle?) {
            val delay = activity.intent?.getIntExtra("spikeDelay", -1) ?: -1
            val mode = activity.intent?.getIntExtra("spikeMode", 0) ?: 0
            if (java.io.File(activity.filesDir, "spike-show").exists() && android.os.Build.VERSION.SDK_INT >= 27)
              activity.setShowWhenLocked(true)
            val twice = java.io.File(activity.filesDir, "spike-twice")
            if (delay < 0 && twice.delete()) Thread {
                Thread.sleep(1500)
                TorqRestartNew.start(it, TorqLaunchGate.resumedActivity)
              }
              .start()
            if (activity.intent?.getIntExtra("spikeTwice", 0) == 1) twice.writeText("1")
            if (delay >= 0) Thread {
                Thread.sleep(delay.toLong())
                try {
                  if (mode == 7) TorqRestartNew.start(it, TorqLaunchGate.resumedActivity) else TorqRestartActivity.start(it, mode)
                } catch (error: Exception) {
                  android.util.Log.w("Torq", "spike refused: ${error.message}")
                }
              }
              .start()
          }
          override fun onActivityStarted(activity: android.app.Activity) {}
          override fun onActivityResumed(activity: android.app.Activity) {
            if (activity.intent?.getIntExtra("spikeKiosk", 0) != 1) return
            val admin = android.content.ComponentName(activity, SpikeAdmin::class.java)
            val policy = activity.getSystemService(android.content.Context.DEVICE_POLICY_SERVICE) as android.app.admin.DevicePolicyManager
            policy.setLockTaskPackages(admin, arrayOf(activity.packageName))
            activity.startLockTask()
          }
          override fun onActivityPaused(activity: android.app.Activity) {}
          override fun onActivityStopped(activity: android.app.Activity) {}
          override fun onActivitySaveInstanceState(activity: android.app.Activity, state: android.os.Bundle) {}
          override fun onActivityDestroyed(activity: android.app.Activity) {}
        }
      )
    }
    // Creates the notification channels and links the shared notification code at process start, so a push that
    // starts the app in the background finds both.
    context?.let { TorqNotificationsHost.link(it) }
    return true
  }

  override fun query(uri: Uri, projection: Array<String>?, selection: String?, selectionArgs: Array<String>?, sortOrder: String?): Cursor? = null

  override fun getType(uri: Uri): String? = null

  override fun insert(uri: Uri, values: ContentValues?): Uri? = null

  override fun delete(uri: Uri, selection: String?, selectionArgs: Array<String>?): Int = 0

  override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<String>?): Int = 0
}
