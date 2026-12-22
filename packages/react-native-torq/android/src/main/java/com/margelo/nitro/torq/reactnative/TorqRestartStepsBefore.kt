package com.margelo.nitro.torq.reactnative

/**
 * When `TorqRestartBefore` starts the app and when it leaves, with no Android type in it so the JVM can test it (R8).
 * The activity asks every [POLL_MS] milliseconds; times are milliseconds of a clock that never goes back.
 */
internal class TorqRestartStepsBefore(private val startedAt: Long) {
  enum class Step {
    WAIT,
    /** Start the app's launch intent. Given once. */
    LAUNCH,
    /** Close the restart activity. */
    LEAVE,
  }

  private var missing = 0
  private var launchedAt: Long? = null

  val launched: Boolean
    get() = launchedAt != null

  /**
   * [processGone]: whether Android lists the app's old process, null when it gives no list. [resumed] and [stopped]:
   * the state of the restart activity.
   */
  fun next(now: Long, processGone: Boolean?, resumed: Boolean, stopped: Boolean): Step {
    launchedAt?.let { return if (now - it >= LEAVE_MS) Step.LEAVE else Step.WAIT }
    // Android drops a process from its list a moment before it has dealt with the activities of that process.
    missing = if (processGone == true) missing + 1 else 0
    val waited = now - startedAt
    if ((missing >= 2 && resumed) || (waited >= LAUNCH_ANYWAY_MS && !stopped)) {
      launchedAt = now
      return Step.LAUNCH
    }
    // The user left before the app could start. Its process has ended, so the next start is a cold start.
    return if (waited >= LEAVE_MS) Step.LEAVE else Step.WAIT
  }

  /** The restart activity is no longer visible. Once the app was started, that is the app covering it. */
  fun stopped(): Step = if (launched) Step.LEAVE else Step.WAIT

  companion object {
    const val POLL_MS = 25L
    /** Not starting the app is worse than starting it while its old process is still ending. */
    const val LAUNCH_ANYWAY_MS = 3_000L
    const val LEAVE_MS = 10_000L
  }
}
