package com.margelo.nitro.torq.reactnative

import android.app.Activity
import android.app.Application
import android.app.admin.DeviceAdminReceiver
import android.app.admin.DevicePolicyManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.database.Cursor
import android.hardware.display.DisplayManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.PowerManager
import android.os.Process
import android.util.Log
import java.io.File

/** The spike's own code. The restart itself (mode 7) is the shipped files, unchanged. */
private const val TAG = "TorqSpike"

class SpikeAdmin : DeviceAdminReceiver()

/** Logs every rotation of the screen, from a thread of its own so a held main thread hides none. */
private fun watchRotation(context: Context, who: String) {
  val displays = context.getSystemService(Context.DISPLAY_SERVICE) as DisplayManager
  val log = { Log.i(TAG, "$who ${Process.myPid()} rotation=${displays.getDisplay(0)?.rotation}") }
  log()
  displays.registerDisplayListener(
    object : DisplayManager.DisplayListener {
      override fun onDisplayAdded(id: Int) {}

      override fun onDisplayRemoved(id: Int) {}

      override fun onDisplayChanged(id: Int) {
        if (id == 0) log()
      }
    },
    Handler(HandlerThread("spike").apply { start() }.looper),
  )
}

private fun hold(context: Context) = File(context.filesDir, "spike-hold")

private fun watch(context: Context) = File(context.filesDir, "spike-watch")

private fun always(context: Context) = File(context.filesDir, "spike-always")

private fun lock(activity: Activity) {
  try {
    val policy = activity.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
    policy.setLockTaskPackages(ComponentName(activity, SpikeAdmin::class.java), arrayOf(activity.packageName))
    activity.startLockTask()
    Log.i(TAG, "lock asked")
  } catch (error: Exception) {
    Log.w(TAG, "lock refused: ${error.message}")
  }
}

/** In the app's process: does what a broadcast from the computer asks. */
class SpikeProvider : SpikeNothing() {
  override fun onCreate(): Boolean {
    val app = context!!.applicationContext
    watchRotation(app, "app")
    val receiver =
      object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
          if (intent.action == "dev.torq.spike.LOCK") {
            if (intent.getBooleanExtra("always", false)) always(app).writeText("1") else always(app).delete()
            return lock(TorqLaunchGate.resumedActivity ?: return)
          }
          val mode = intent.getIntExtra("mode", 7)
          if (intent.getBooleanExtra("hold", false)) hold(app).writeText("1") else hold(app).delete()
          if (intent.getBooleanExtra("watch", false)) watch(app).writeText("1") else watch(app).delete()
          Thread {
              Log.i(TAG, "restart asked mode=$mode pid=${Process.myPid()}")
              try {
                val activity = TorqLaunchGate.resumedActivity
                when (mode) {
                  0 -> TorqRestartOld.start(app)
                  7 -> TorqRestartActivity.start(app, activity)
                  8 -> TorqRestartBefore.start(app, activity)
                  9 -> TorqRestartUnlocked.start(app, activity)
                  10 -> TorqRestartEarlyTheme.start(app, activity)
                  11 -> TorqRestartKeepLock.start(app, activity)
                  12 -> TorqRestartDrawFirst.start(app, activity)
                }
              } catch (error: Exception) {
                Log.w(TAG, "restart refused: ${error.message}")
              }
            }
            .start()
        }
      }
    // A kiosk app that locks itself each time it is in front.
    (app as Application).registerActivityLifecycleCallbacks(
      object : Application.ActivityLifecycleCallbacks {
        override fun onActivityCreated(activity: Activity, state: Bundle?) {}

        override fun onActivityStarted(activity: Activity) {}

        override fun onActivityResumed(activity: Activity) {
          if (always(app).exists()) lock(activity)
        }

        override fun onActivityPaused(activity: Activity) {}

        override fun onActivityStopped(activity: Activity) {}

        override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}

        override fun onActivityDestroyed(activity: Activity) {}
      }
    )
    val filter = IntentFilter("dev.torq.spike.RESTART").apply { addAction("dev.torq.spike.LOCK") }
    if (Build.VERSION.SDK_INT >= 33) app.registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED)
    else app.registerReceiver(receiver, filter)
    return true
  }
}

/** In the restart's process: watches it, and can hold its main thread until the screen is off. */
class SpikeRestartProvider : SpikeNothing() {
  override fun onCreate(): Boolean {
    val app = context!!.applicationContext as Application
    Log.i(TAG, "restart process ${Process.myPid()} begins")
    if (watch(app).exists()) watchRotation(app, "page")
    app.registerActivityLifecycleCallbacks(
      object : Application.ActivityLifecycleCallbacks {
        override fun onActivityCreated(activity: Activity, state: Bundle?) {
          Log.i(TAG, "page created ${activity.javaClass.simpleName} state=${state != null}")
        }

        override fun onActivityStarted(activity: Activity) {}

        override fun onActivityResumed(activity: Activity) {
          val look = activity.theme.obtainStyledAttributes(intArrayOf(android.R.attr.windowIsTranslucent))
          Log.i(TAG, "page resumed translucent=${look.getBoolean(0, false)}")
          look.recycle()
          if (!hold(app).delete()) return
          // `onCreate` has killed the app's process. A slow phone is here for as long; the screen goes off meanwhile.
          val power = activity.getSystemService(Context.POWER_SERVICE) as PowerManager
          val until = System.currentTimeMillis() + 8_000
          while (power.isInteractive && System.currentTimeMillis() < until) Thread.sleep(10)
          // Android 14 pauses the page 700 ms after the screen is off. The pause must be waiting when this ends.
          Thread.sleep(1200)
          Log.i(TAG, "hold over interactive=${power.isInteractive}")
        }

        override fun onActivityPaused(activity: Activity) {
          Log.i(TAG, "page paused")
        }

        override fun onActivityStopped(activity: Activity) {
          Log.i(TAG, "page stopped")
        }

        override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}

        override fun onActivityDestroyed(activity: Activity) {
          Log.i(TAG, "page destroyed")
        }
      }
    )
    return true
  }
}

abstract class SpikeNothing : ContentProvider() {
  override fun query(uri: Uri, projection: Array<String>?, selection: String?, selectionArgs: Array<String>?, sortOrder: String?): Cursor? = null

  override fun getType(uri: Uri): String? = null

  override fun insert(uri: Uri, values: ContentValues?): Uri? = null

  override fun delete(uri: Uri, selection: String?, selectionArgs: Array<String>?): Int = 0

  override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<String>?): Int = 0
}
