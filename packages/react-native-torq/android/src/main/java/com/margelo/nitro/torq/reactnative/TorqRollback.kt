package com.margelo.nitro.torq.reactnative

import com.margelo.nitro.torq.TorqStore
import org.json.JSONObject

/** What the rollback does to the process. `Torq.kt` implements it with Android; the JVM tests use a fake. */
internal interface TorqProcessActions {
  /** Whether an activity of the app is resumed (the launch gate). */
  fun activityResumed(): Boolean

  /** Starts `TorqRestartActivity`. Throws when Android refuses to start it. */
  fun restart()

  /** Ends the process with no relaunch. */
  fun kill()

  /** Ends the process in 10 seconds, if it is still there. */
  fun killLater()

  fun log(line: String)
}

/**
 * The decisions of R8 and R10, with no Android type in them. Every function runs on the store thread.
 *
 * R9 shows here: an uncounted load is never in its window, so a native error in it is handed on, and JavaScript's
 * `reportFailure` for it returns false, so no reload is asked for.
 */
internal object TorqRollback {
  private fun state(store: TorqStore): JSONObject? =
    try {
      JSONObject(store.stateJson())
    } catch (_: Exception) {
      null
    }

  /** A counted load of an unconfirmed update that has not been marked failed: the update is in its window. */
  fun inWindow(store: TorqStore): Boolean {
    val loaded = store.loaded ?: return false
    if (!store.counted) return false
    val json = state(store) ?: return false
    val current = json.optJSONObject("current") ?: return false
    if (current.optString("id") != loaded || current.optBoolean("confirmed", true)) return false
    return !failed(json, loaded)
  }

  /**
   * JavaScript's failure of the update this process runs reached `state.json`, so a rollback is due. The failed list is
   * not the test: it changes in memory before the save, and a `hook_miss` from `markHealthy` adds to it with no reload
   * asked for. `failureSaved` is set only by a `reportFailure` whose save succeeded.
   */
  fun loadedFailed(store: TorqStore): Boolean {
    val loaded = store.loaded ?: return false
    return store.failureSaved == loaded
  }

  private fun failed(json: JSONObject, id: String): Boolean {
    val list = json.optJSONArray("failed") ?: return false
    for (i in 0 until list.length()) if (list.optString(i) == id) return true
    return false
  }

  /**
   * A native error (`Torq.handleInstanceException`). Returns false when it is not Torq's to handle, and the caller
   * rethrows it unchanged. Otherwise the failure is reported and the app restarts or is killed.
   */
  fun onFatal(store: TorqStore, actions: TorqProcessActions): Boolean {
    if (!inWindow(store)) return false
    finish(store.reportFailure("js_error"), actions)
    return true
  }

  /** `HybridTorq.reload()`. Returns whether a reload, a restart or (for a rollback) a kill was started. */
  fun reload(store: TorqStore?, actions: TorqProcessActions): Boolean {
    if (store != null && loadedFailed(store)) {
      // JavaScript saved the failure and asks for the rollback.
      finish(true, actions)
      return true
    }
    if (!actions.activityResumed()) {
      actions.log("reload skipped: no activity is resumed; a staged update applies at the next cold start")
      return false
    }
    return try {
      actions.restart()
      true
    } catch (error: Exception) {
      actions.log("reload failed: ${error.message}")
      false
    }
  }

  /** Restart into the foreground only after the failure was saved; otherwise end the process and let the next start recover. */
  fun finish(saved: Boolean, actions: TorqProcessActions) {
    if (!saved) {
      actions.log("rollback not saved; not restarting")
      actions.kill()
      return
    }
    if (!actions.activityResumed()) {
      actions.log("rollback saved; no activity is resumed, so the process ends and the next start runs the previous bundle")
      actions.kill()
      return
    }
    try {
      actions.restart()
      // Android can refuse a start without throwing. The failed update must not run on.
      actions.killLater()
    } catch (error: Exception) {
      actions.log("rollback restart failed (${error.message}); ending the process")
      actions.kill()
    }
  }
}
