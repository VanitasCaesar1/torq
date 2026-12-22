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
class TorqRestartActivity : Activity() {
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
    if (mode >= 3) {
      val manager = getSystemService(ACTIVITY_SERVICE) as android.app.ActivityManager
      val until = android.os.SystemClock.uptimeMillis() + 2000
      while (manager.runningAppProcesses.orEmpty().any { it.pid == pid } && android.os.SystemClock.uptimeMillis() < until)
        Thread.sleep(25)
    }
    if (mode == 4) launch?.addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION)
    if (launch != null) startActivity(launch)
    finish()
    // This process has nothing left to do.
    when (intent?.getIntExtra("mode", 0)) {
      1 -> return
      2, 3, 4 -> android.os.Handler(mainLooper).postDelayed({ Runtime.getRuntime().exit(0) }, 3000)
      else -> Runtime.getRuntime().exit(0)
    }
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
        Intent(context, TorqRestartActivity::class.java)
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          .putExtra(EXTRA_LAUNCH, launch)
          .putExtra(EXTRA_PID, Process.myPid())
          .putExtra("mode", mode)
      context.startActivity(restart)
    }
  }
}
