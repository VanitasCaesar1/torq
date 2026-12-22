package com.margelo.nitro.torq.reactnative

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Process

/**
 * Restarts the app. It runs in a process of its own (`:torq_restart`, in the manifest), so it survives the kill of the
 * app's process: it kills the pid it was given, starts the app's launch intent, and finishes. The restart is a cold
 * start, so `beginLaunch` runs and a staged update applies (R8).
 *
 * The pattern is hot-updater's `HotUpdaterRestartActivity` (MIT) and Jake Wharton's ProcessPhoenix (Apache-2.0).
 */
/** The spike: the same activity in a task of its own (the manifest). */
class TorqRestartAlone : TorqRestartActivity()

open class TorqRestartActivity : Activity() {
  private var stay = false

  /** The app covers this one now. */
  override fun onStop() {
    super.onStop()
    if (stay) finish()
  }

  override fun onDestroy() {
    super.onDestroy()
    if (stay) android.os.Handler(mainLooper).post { Runtime.getRuntime().exit(0) }
  }

  @Suppress("DEPRECATION")
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val launch =
      intent?.getParcelableExtra<Intent>(EXTRA_LAUNCH)
        ?: packageManager.getLaunchIntentForPackage(packageName)?.addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
        )
    val pid = intent?.getIntExtra(EXTRA_PID, -1) ?: -1
    // Never kill this process's own pid, or a pid that was not passed.
    if (pid > 0 && pid != Process.myPid()) Process.killProcess(pid)
    val mode = intent?.getIntExtra("mode", 0) ?: 0
    if (mode == 4 || mode == 6) {
      val manager = getSystemService(ACTIVITY_SERVICE) as android.app.ActivityManager
      val until = android.os.SystemClock.uptimeMillis() + 2000
      while (manager.runningAppProcesses.orEmpty().any { it.pid == pid } && android.os.SystemClock.uptimeMillis() < until)
        Thread.sleep(25)
    }
    if (mode == 4) launch?.addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION)
    if (launch != null) startActivity(launch)
    if (mode == 6) {
      // It stays until the app covers it, so the screen is never without an activity.
      stay = true
      android.os.Handler(mainLooper).postDelayed({ Runtime.getRuntime().exit(0) }, 8000)
      return
    }
    finish()
    if (mode == 4) android.os.Handler(mainLooper).postDelayed({ Runtime.getRuntime().exit(0) }, 3000)
    else Runtime.getRuntime().exit(0)
  }

  companion object {
    private const val EXTRA_LAUNCH = "dev.torq.restart.launch"
    private const val EXTRA_PID = "dev.torq.restart.pid"

    /** Starts the restart. Throws when Android refuses (an app in the background, or no launch intent). */
    @JvmOverloads
    fun start(context: Context, mode: Int = 0) {
      val launch =
        context.packageManager.getLaunchIntentForPackage(context.packageName)
          ?: throw IllegalStateException("the app has no launch intent")
      launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
      val restart =
        Intent(context, if (mode >= 5) TorqRestartAlone::class.java else TorqRestartActivity::class.java)
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          .putExtra(EXTRA_LAUNCH, launch)
          .putExtra(EXTRA_PID, Process.myPid())
          .putExtra("mode", mode)
      context.startActivity(restart)
    }
  }
}
