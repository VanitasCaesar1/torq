package com.margelo.nitro.torq.reactnative

import android.app.Activity
import android.app.Application
import android.os.Bundle
import com.facebook.react.ReactActivity
import java.lang.ref.WeakReference

/**
 * Sees every activity of the process, so Torq knows whether a `ReactActivity` exists when React Native asks for the
 * bundle path (R9). `TorqInitProvider` registers it; Android creates a process's content providers before
 * `Application.onCreate`, so it sees `MainActivity`'s `onActivityCreated`, which `ReactActivity.onCreate` dispatches
 * (through `super.onCreate`) before its delegate asks for the React host. A `HeadlessJsTaskService` asks with no
 * activity, so its load is headless.
 *
 * The idea of an activity gate is hot-updater's `ActivityStartGate.kt` (MIT); this is written for Torq's counting rule.
 * The decisions are in `TorqLaunchGateState`, which the JVM tests.
 */
internal object TorqLaunchGate : Application.ActivityLifecycleCallbacks {
  private val state = TorqLaunchGateState()
  private var callbacksRegistered = false

  /** True once the callbacks are in. False when the app removed `TorqInitProvider` from its merged manifest. */
  @Volatile var registered = false
    private set

  /** Called when a `ReactActivity` is created in a process whose load began headless. Set by `Torq`. */
  @Volatile var onReactActivityCreated: (() -> Unit)? = null

  @Volatile private var front = WeakReference<Activity>(null)

  /** The activity that was resumed last, while the app is in the foreground. A restart starts from it. */
  val resumedActivity: Activity?
    get() = if (hasResumedActivity) front.get() else null

  val firstReactActivity: String?
    get() = state.firstReactActivity

  val hasResumedActivity: Boolean
    get() = state.hasResumedActivity

  fun register(application: Application) {
    synchronized(this) {
      if (callbacksRegistered) return
      callbacksRegistered = true
      application.registerActivityLifecycleCallbacks(this)
      registered = true
    }
  }

  fun loadRequested(everyLoadCounts: Boolean): Boolean = state.loadRequested(everyLoadCounts)

  override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
    if (state.activityCreated(activity.javaClass.name, activity is ReactActivity)) onReactActivityCreated?.invoke()
  }

  override fun onActivityResumed(activity: Activity) {
    front = WeakReference(activity)
    state.activityResumed()
  }

  override fun onActivityPaused(activity: Activity) = state.activityPaused()

  override fun onActivityStarted(activity: Activity) {}

  override fun onActivityStopped(activity: Activity) {}

  override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}

  override fun onActivityDestroyed(activity: Activity) {}
}
