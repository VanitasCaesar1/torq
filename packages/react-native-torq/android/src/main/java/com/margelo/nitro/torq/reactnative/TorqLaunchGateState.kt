package com.margelo.nitro.torq.reactnative

import com.margelo.nitro.torq.TorqLaunchRule

/**
 * What the launch gate knows, with no Android type in it so the JVM can test it (R9).
 *
 * Only a `ReactActivity` makes a load count. [loadRequested] runs when the React host asks for the bundle path, once
 * per process; [activityCreated] runs for every activity of the process.
 */
internal class TorqLaunchGateState {
  private var reactActivity: String? = null
  private var loadCounted: Boolean? = null
  private var resumed = 0

  /** The class name of the first `ReactActivity` created in this process, or null. */
  @get:Synchronized
  val firstReactActivity: String?
    get() = reactActivity

  /** Whether an activity of the app is resumed: the app is in the foreground. */
  @get:Synchronized
  val hasResumedActivity: Boolean
    get() = resumed > 0

  /**
   * The host asks for the bundle path. Returns whether this load counts as an attempt: a `ReactActivity` was created
   * first, or [everyLoadCounts] (the app removed `TorqInitProvider`, so the gate cannot have seen the activities).
   * Only the first call decides; a later one returns the same answer.
   */
  @Synchronized
  fun loadRequested(everyLoadCounts: Boolean = false): Boolean {
    loadCounted?.let { return it }
    val counted = everyLoadCounts || TorqLaunchRule.counts(reactActivity != null)
    loadCounted = counted
    return counted
  }

  /**
   * An activity of this process was created. Returns true when it is the `ReactActivity` that makes an uncounted load
   * count: the caller then runs `countLaunch()` and tells JavaScript. True at most once per process.
   */
  @Synchronized
  fun activityCreated(className: String, isReactActivity: Boolean): Boolean {
    if (!TorqLaunchRule.counts(isReactActivity)) return false
    if (reactActivity == null) reactActivity = className
    if (loadCounted == false) {
      loadCounted = true
      return true
    }
    return false
  }

  @Synchronized
  fun activityResumed() {
    resumed += 1
  }

  @Synchronized
  fun activityPaused() {
    if (resumed > 0) resumed -= 1
  }
}
