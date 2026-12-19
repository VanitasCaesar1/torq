// Generated from packages/torq-native-core/android/TorqPushPayload.kt. Edit it there.
package com.margelo.nitro.torq

import org.json.JSONObject

/** A push Torq sent, as JavaScript sees it (`PushMessage` in `js/notifications.ts`). */
data class TorqPushMessage(
  val messageId: String,
  val title: String?,
  val body: String?,
  val url: String?,
  val data: Map<String, String>,
  val silent: Boolean,
) {
  /** The JSON text of the listener callbacks. Missing values are explicit nulls. */
  fun toJson(): String =
    JSONObject()
      .put("messageId", messageId)
      .put("title", title ?: JSONObject.NULL)
      .put("body", body ?: JSONObject.NULL)
      .put("url", url ?: JSONObject.NULL)
      .put("data", JSONObject(data))
      .put("silent", silent)
      .toString()
}

/** Parses a push into a [TorqPushMessage]. Pure: no Android classes, so the shared vectors test it on a plain JVM. */
object TorqPushPayload {
  /** The longest message id the server writes (a ULID is 26 characters). */
  const val MAX_MESSAGE_ID_LENGTH = 64
  const val MESSAGE_KEY = "torq_m"
  const val URL_KEY = "torq_u"

  /**
   * [data] is an FCM message's `data` map, or the extras of the intent that a tap on a system-shown notification
   * started (which carry the same keys). A push the Torq server sent has `torq_m` and, when the step has a link,
   * `torq_u`; anything else answers null: it is another sender's, and Torq leaves it alone.
   *
   * [notification] is the message's `notification` part (its title and body) when the app received it in the
   * foreground. A message with none is silent, unless [opened] says the user tapped it: a tap's extras never carry the
   * title and body, but the notification they belong to was visible.
   */
  fun parse(data: Map<String, String>, notification: Pair<String?, String?>?, opened: Boolean): TorqPushMessage? {
    val id = data[MESSAGE_KEY]
    if (id.isNullOrEmpty() || id.length > MAX_MESSAGE_ID_LENGTH) return null
    val url = data[URL_KEY]?.takeIf { it.isNotEmpty() }
    val rest = data.filterKeys { it != MESSAGE_KEY && it != URL_KEY }
    return TorqPushMessage(
      messageId = id,
      title = notification?.first,
      body = notification?.second,
      url = url,
      data = rest,
      silent = notification == null && !opened,
    )
  }
}

/**
 * The last 200 message ids a process handled, so a message that arrives twice (a foreground push, then its tap) is
 * handled once. Thread-safe: Firebase delivers on its own thread, taps arrive on the main one.
 */
class TorqMessageRing(private val capacity: Int = CAPACITY) {
  private val order = ArrayDeque<String>()
  private val seen = HashSet<String>()

  /** True when [id] is new (and now remembered), false when the ring already holds it. */
  @Synchronized
  fun add(id: String): Boolean {
    if (!seen.add(id)) return false
    order.addLast(id)
    if (order.size > capacity) seen.remove(order.removeFirst())
    return true
  }

  companion object {
    const val CAPACITY = 200
  }
}

/**
 * The last 50 message ids whose tap was handled, kept by [save] so they survive the process. Android can recreate the
 * launcher activity with an old intent after it stopped the process; the id says that tap was already handled.
 * Thread-safe: taps arrive on the main thread, JavaScript calls on others.
 */
class TorqOpenedIds(
  private val capacity: Int = CAPACITY,
  private val load: () -> List<String>,
  private val save: (List<String>) -> Unit,
) {
  private var ids: ArrayList<String>? = null

  /** True when [id] is new (and now remembered and saved), false when its tap was handled before. */
  @Synchronized
  fun markIfNew(id: String): Boolean {
    val list = ids ?: ArrayList(load()).also { ids = it }
    if (list.contains(id)) return false
    list.add(id)
    while (list.size > capacity) list.removeAt(0)
    save(ArrayList(list))
    return true
  }

  companion object {
    const val CAPACITY = 50
  }
}

/**
 * Calls into JavaScript for one kind of event (notifications.md, section 7, "Native callbacks"). Events that arrive while
 * no listener is added wait in a short queue, and the next listener gets them first. JavaScript removes its listener
 * when the runtime reloads (an update applying), so the queue also covers the gap until the new runtime adds one.
 *
 * A hub has one listener: each JavaScript runtime adds one of each kind. A runtime that goes away without removing its
 * listener (a development reload, a reload native started) would otherwise keep the seat, and taps would go to its dead
 * callback and never queue. So a new listener replaces the old one.
 */
class TorqEventHub {
  private val lock = Any()
  private val listeners = LinkedHashMap<Int, (String) -> Unit>()
  private var counter = 0
  private val queue = ArrayDeque<String>()

  /** Adds the listener (it replaces any earlier one), gives it the queued events, and returns the function that removes it. */
  fun add(listener: (String) -> Unit): () -> Unit {
    val id: Int
    val waiting: List<String>
    synchronized(lock) {
      id = ++counter
      listeners.clear()
      listeners[id] = listener
      waiting = queue.toList()
      queue.clear()
    }
    for (json in waiting) listener(json)
    return { synchronized(lock) { listeners.remove(id) } }
  }

  fun emit(json: String) {
    val current: List<(String) -> Unit>
    synchronized(lock) {
      current = listeners.values.toList()
      if (current.isEmpty()) {
        queue.addLast(json)
        if (queue.size > MAX_QUEUED) queue.removeFirst()
      }
    }
    for (listener in current) listener(json)
  }

  val listenerCount: Int get() = synchronized(lock) { listeners.size }

  companion object {
    /** The most events kept while no listener exists. A push that arrives later than this many forgets the oldest. */
    const val MAX_QUEUED = 50
  }
}

/** The push address Firebase gave this install (notifications.md, section 7, "Android push identifier"). */
data class TorqPushToken(val kind: String, val token: String) {
  /** `kind` is `token` for a registration token and `fid` for a Firebase Installation ID. */
  fun toJson(): String =
    JSONObject().put("provider", "fcm").put("kind", kind).put("token", token).toString()
}
