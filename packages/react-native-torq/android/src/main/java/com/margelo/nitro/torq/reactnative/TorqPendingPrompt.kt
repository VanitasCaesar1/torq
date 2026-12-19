package com.margelo.nitro.torq.reactnative

import java.lang.ref.WeakReference

/**
 * The one permission prompt that may be waiting for its answer. React Native keeps the answer's listener on the activity
 * that asked, so an activity that is recreated while the prompt shows (a rotation, a locale or theme change) never
 * hears it. A later request from another activity then replaces the lost one, and the lost one is answered, instead of
 * every later request being refused because one is "still pending".
 */
internal class TorqPendingPrompt {
  /** The result of [begin]: whether the caller holds the seat, and the callback of a lost prompt to answer. */
  class Begin(val taken: Boolean, val lost: ((Boolean) -> Unit)?)

  private var pending: ((Boolean) -> Unit)? = null
  private var owner: WeakReference<Any>? = null

  /** Takes the seat for [by]. It is refused only while a prompt from the same [by] still waits. */
  @Synchronized
  fun begin(by: Any, onResult: (Boolean) -> Unit): Begin {
    var lost: ((Boolean) -> Unit)? = null
    if (pending != null) {
      if (owner?.get() === by) return Begin(false, null)
      lost = pending
    }
    pending = onResult
    owner = WeakReference(by)
    return Begin(true, lost)
  }

  /** The answer came (or the request failed): frees the seat and returns the callback to call, if any. */
  @Synchronized
  fun finish(): ((Boolean) -> Unit)? {
    val done = pending
    pending = null
    owner = null
    return done
  }
}
