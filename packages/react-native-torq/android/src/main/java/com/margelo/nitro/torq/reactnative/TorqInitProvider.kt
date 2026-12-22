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
      // The spike: a launch that asks for it restarts itself after a while, as a rollback does.
      it.registerActivityLifecycleCallbacks(
        object : Application.ActivityLifecycleCallbacks {
          override fun onActivityCreated(activity: android.app.Activity, state: android.os.Bundle?) {
            val delay = activity.intent?.getIntExtra("spikeDelay", -1) ?: -1
            val mode = activity.intent?.getIntExtra("spikeMode", 0) ?: 0
            if (delay >= 0) Thread {
                // The script makes this file when the home screen starts its own transitions.
                val go = java.io.File(activity.filesDir, "spike-go")
                val until = android.os.SystemClock.uptimeMillis() + 9000
                while (!go.exists()) {
                  if (android.os.SystemClock.uptimeMillis() > until) return@Thread
                  Thread.sleep(2)
                }
                Thread.sleep(delay.toLong())
                android.util.Log.i("Torq", "spike restart, mode $mode")
                if (mode == 7) TorqRestartNew.start(it, TorqLaunchGate.resumedActivity) else TorqRestartActivity.start(it, mode)
              }
              .start()
          }
          override fun onActivityStarted(activity: android.app.Activity) {}
          override fun onActivityResumed(activity: android.app.Activity) {}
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
