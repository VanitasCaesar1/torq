package com.margelo.nitro.torq.reactnative

import android.app.Activity
import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.util.Log
import android.view.Window
import com.margelo.nitro.torq.reactnative.TorqRestartSteps.Step

/**
 * Restarts the app. It runs in a process of its own (`:torq_restart`, in the manifest), so it survives the kill of the
 * app's process. The restart is a cold start, so `beginLaunch` runs and a staged update applies (R8).
 *
 * It has a task of its own, and it closes only once the app covers it, so the screen is never without an activity.
 * When it shared the app's task and closed at once, a window animation of the home screen could take the restart in,
 * and the app's window stayed black. So, in order: remove the app's old task, end its process, wait until Android no
 * longer lists that process, start the app, and close when the app has covered this activity.
 *
 * The pattern is hot-updater's `HotUpdaterRestartActivity` (MIT) and Jake Wharton's ProcessPhoenix (Apache-2.0).
 */
class TorqRestartKeepLock : Activity() {
  private val handler = Handler(Looper.getMainLooper())
  private val steps = TorqRestartSteps(SystemClock.uptimeMillis())
  private val manager by lazy { getSystemService(ACTIVITY_SERVICE) as ActivityManager }
  private val ownTask by lazy { intent.getBooleanExtra(EXTRA_OWN_TASK, true) }
  private var pid = -1
  private var resumed = false
  private var stopped = false

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // The app's background, so the page looks like the start of the app. Not before `super.onCreate`: Android 8.0 ends an
    // activity there that has an orientation (the manifest) and a translucent theme, which an app's own may be.
    if (applicationInfo.theme != 0) setTheme(applicationInfo.theme)
    requestWindowFeature(Window.FEATURE_NO_TITLE)
    alive += 1
    pid = intent.getIntExtra(EXTRA_PID, -1)
    if (savedInstanceState?.getBoolean(STATE_LAUNCHED) == true) {
      // Android made this activity again after it had started the app: a second restart would end a healthy app.
      leave()
    } else {
      if (ownTask) removeTask(intent.getIntExtra(EXTRA_TASK, -1))
      // Never kill this process's own pid, or a pid that was not passed.
      if (pid > 0 && pid != Process.myPid()) Process.killProcess(pid)
    }
    poll()
  }

  override fun onResume() {
    super.onResume()
    resumed = true
  }

  override fun onPause() {
    resumed = false
    super.onPause()
  }

  override fun onStart() {
    super.onStart()
    stopped = false
  }

  override fun onStop() {
    stopped = true
    super.onStop()
    if (steps.stopped() == Step.LEAVE) leave()
  }

  override fun onSaveInstanceState(outState: Bundle) {
    super.onSaveInstanceState(outState)
    outState.putBoolean(STATE_LAUNCHED, steps.launched)
  }

  override fun onDestroy() {
    super.onDestroy()
    handler.removeCallbacksAndMessages(null)
    alive -= 1
    // This process has nothing left to do, unless another restart has begun in it. Android may freeze it before then,
    // and thaws it for the next restart: by then the exit is late, and would end the process that restart needs.
    val due = SystemClock.uptimeMillis() + EXIT_MS
    Handler(Looper.getMainLooper()).postDelayed(
      { if (alive == 0 && SystemClock.uptimeMillis() - due < LATE_MS) Runtime.getRuntime().exit(0) },
      EXIT_MS,
    )
  }

  private fun poll() {
    if (isFinishing) return
    when (steps.next(SystemClock.uptimeMillis(), processGone(), resumed, stopped)) {
      Step.LAUNCH -> launch()
      Step.LEAVE -> leave()
      Step.WAIT -> {}
    }
    if (!isFinishing) handler.postDelayed(::poll, steps.pollMs)
  }

  @Suppress("DEPRECATION")
  private fun launch() {
    try {
      startActivity(intent.getParcelableExtra<Intent>(EXTRA_LAUNCH) ?: return leave())
    } catch (error: Exception) {
      Log.w(TAG, "the restart could not start the app: ${error.message}")
      leave()
    }
  }

  /**
   * In a locked task the app and this activity share one, which stays. Android refuses to close the last activity of the
   * first locked task: then this page stays, and starts the app whenever the user would see the page.
   */
  private fun leave() {
    // The spike: before Android 9 this page is the first activity of the locked task, and Android refuses with a message.
    if (ownTask) finishAndRemoveTask() else if (Build.VERSION.SDK_INT >= 28) finish()
    if (!isFinishing) steps.keptOpen()
  }

  private fun processGone(): Boolean? = manager.runningAppProcesses?.none { it.pid == pid }

  /** Removes the app's old task, so the app starts in a new one instead of in a task that is being emptied. */
  @Suppress("DEPRECATION")
  private fun removeTask(id: Int) {
    if (id < 0) return
    try {
      manager.appTasks
        .firstOrNull { (if (Build.VERSION.SDK_INT >= 29) it.taskInfo?.taskId else it.taskInfo?.persistentId) == id }
        ?.finishAndRemoveTask()
    } catch (error: Exception) {
      // The start below clears the task instead.
      Log.w(TAG, "the restart could not remove the old task: ${error.message}")
    }
  }

  companion object {
    private const val TAG = "Torq"
    private const val EXTRA_LAUNCH = "dev.torq.restart.launch"
    private const val EXTRA_PID = "dev.torq.restart.pid"
    private const val EXTRA_TASK = "dev.torq.restart.task"
    private const val EXTRA_OWN_TASK = "dev.torq.restart.ownTask"
    private const val STATE_LAUNCHED = "dev.torq.restart.launched"
    /**
     * Longer than an update's health window, so a restart that a bad update asks for does not find this process ending:
     * Android drops an activity whose process dies as it opens.
     */
    private const val EXIT_MS = 15_000L
    private const val LATE_MS = 1_000L

    /** The restart activities of this process. Used on the main thread only. */
    private var alive = 0

    /**
     * Starts the restart, from [activity] when the app has one in front, so a split screen stays split. Throws when
     * Android refuses (an app in the background or pinned to the screen, or no launch intent).
     *
     * On a kiosk device (lock task mode) it stays in the app's own task: Android ends the lock, and every other locked
     * task, when the first locked task is removed.
     */
    fun start(context: Context, activity: Activity?) {
      val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
      // Android refuses a new task then, and says nothing.
      if (manager.lockTaskModeState == ActivityManager.LOCK_TASK_MODE_PINNED)
        throw IllegalStateException("the app is pinned to the screen")
      val ownTask = activity == null || manager.lockTaskModeState != ActivityManager.LOCK_TASK_MODE_LOCKED
      val launch =
        context.packageManager.getLaunchIntentForPackage(context.packageName)
          ?: throw IllegalStateException("the app has no launch intent")
      // The spike: before Android 9 the lock ends when a start clears the locked task. So the app starts on top of the
      // page there, with no NEW_TASK either: Android would only bring the task to the front for a `standard` activity.
      launch.flags =
        if (ownTask || Build.VERSION.SDK_INT >= 28)
          launch.flags or Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION
        else Intent.FLAG_ACTIVITY_NO_ANIMATION
      val restart =
        Intent(context, TorqRestartKeepLock::class.java)
          // Two pages would slide in otherwise, this one and the app.
          .addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION)
          .putExtra(EXTRA_LAUNCH, launch)
          .putExtra(EXTRA_PID, Process.myPid())
          .putExtra(EXTRA_TASK, activity?.taskId ?: -1)
          .putExtra(EXTRA_OWN_TASK, ownTask)
      // A second restart gets a task of its own too, and never empties the first one's.
      if (ownTask) restart.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK)
      (activity ?: context).startActivity(restart)
    }
  }
}
