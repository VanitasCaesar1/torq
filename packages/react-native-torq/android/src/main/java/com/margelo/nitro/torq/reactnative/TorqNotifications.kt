// Generated from packages/torq-native-core/android/TorqNotifications.kt. Edit it there.
package com.margelo.nitro.torq

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper

/**
 * Asks the user for `POST_NOTIFICATIONS`. NitroUI's [TorqInitializer] registers an activity result launcher and React
 * Native goes through `PermissionAwareActivity`; each SDK gives [TorqNotifications] the one it has.
 */
fun interface TorqPermissionRequester {
  /** Shows the system prompt and calls [onResult] with whether it was granted. Returns false when none can be shown. */
  fun request(onResult: (Boolean) -> Unit): Boolean
}

/**
 * Gets the push identifier from Firebase. The only implementation is `TorqFirebaseBridge` in the opt-in
 * `src/notifications` folder, which [TorqNotifications] finds with `Class.forName`, so a build without Firebase compiles
 * and `registerForPush` answers that push is unavailable.
 */
interface TorqPushBridge {
  /** Calls [onResult] once with the token or Installation ID, or null when Firebase could not give one. */
  fun register(context: Context, onResult: (TorqPushToken?) -> Unit)
}

/**
 * Permission, channels, taps, the push-token registry and the entry points for pushes (notifications.md, section 7). No
 * Firebase class is referenced here: [TorqMessagingService] and [TorqFirebaseBridge] hold those.
 */
object TorqNotifications {
  /** The `<meta-data>` entry that lists the notification channels, separated by commas. The default is `default`. */
  const val CHANNELS_KEY = "dev.torq.notify.channels"
  const val BRIDGE_CLASS = "com.margelo.nitro.torq.TorqFirebaseBridge"
  const val MESSAGING_EVENT = "com.google.firebase.MESSAGING_EVENT"
  private const val FIREBASE_BASE_SERVICE = "com.google.firebase.messaging.FirebaseMessagingService"
  private const val PREFS = "dev.torq.notify"
  private const val ASKED = "permissionAsked"
  private const val OPENED_KEY = "opened"

  val tokenEvents = TorqEventHub()
  val receivedEvents = TorqEventHub()
  val openedEvents = TorqEventHub()

  /** The store, for the opt-in flag. Each SDK sets it once it has one. */
  @Volatile var storeProvider: () -> TorqStore? = { null }

  /**
   * Runs a block where the store may be used: React Native's store thread. The default runs it at once, for an SDK whose
   * store is used from the thread it is called on (NitroUI's main thread).
   */
  @Volatile var onStoreThread: (() -> Unit) -> Unit = { it() }

  private fun <T> withStore(block: (TorqStore) -> T): T? {
    var result: T? = null
    onStoreThread { storeProvider()?.let { result = block(it) } }
    return result
  }

  /** How the SDK asks for the Android 13 permission. Null until an activity can ask. */
  @Volatile var permissionRequester: TorqPermissionRequester? = null

  private val ring = TorqMessageRing()
  private val main = Handler(Looper.getMainLooper())
  @Volatile private var context: Context? = null
  @Volatile private var lastToken: TorqPushToken? = null
  @Volatile private var openedIds: TorqOpenedIds? = null
  private val openedInMemory = TorqMessageRing(TorqOpenedIds.CAPACITY)

  private fun loadOpened(app: Context): List<String> =
    app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(OPENED_KEY, null)
      ?.split("\n")?.filter { it.isNotEmpty() } ?: emptyList()

  private fun saveOpened(app: Context, ids: List<String>) {
    app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(OPENED_KEY, ids.joinToString("\n")).apply()
  }

  /** True when this message's tap was not handled before. Remembered on disk, so a restarted process knows too. */
  private fun firstTap(id: String): Boolean = openedIds?.markIfNew(id) ?: openedInMemory.add(id)

  /** Keeps the application context and creates the channels. Call it at process start; calling it again does nothing. */
  @Synchronized
  fun init(context: Context) {
    if (this.context != null) return
    val app = context.applicationContext
    this.context = app
    openedIds = TorqOpenedIds(load = { loadOpened(app) }, save = { saveOpened(app, it) })
    createChannels(app)
  }

  /** The channel ids the manifest lists, or `default`. */
  fun channelIds(context: Context): List<String> {
    val meta =
      try {
        context.packageManager.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA).metaData
      } catch (_: Exception) {
        null
      }
    val listed = meta?.get(CHANNELS_KEY)?.toString()?.split(",")?.map { it.trim() }?.filter { it.isNotEmpty() }
    return if (listed.isNullOrEmpty()) listOf("default") else listed
  }

  private fun createChannels(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    for (id in channelIds(context)) {
      if (manager.getNotificationChannel(id) != null) continue
      val name = id.replaceFirstChar { it.uppercase() }
      manager.createNotificationChannel(NotificationChannel(id, name, NotificationManager.IMPORTANCE_DEFAULT))
    }
  }

  // Permission

  /**
   * `granted`, `denied`, `provisional` or `undetermined`. Android has no provisional state. Before Android 13 a
   * notification is allowed unless the user turned the app's notifications off. From 13, a permission the app never asked
   * for is `undetermined`, and one the user refused is `denied`.
   */
  fun permission(context: Context): String {
    val manager = context.getSystemService(NotificationManager::class.java)
    val enabled = manager?.areNotificationsEnabled() ?: true
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return if (enabled) "granted" else "denied"
    if (context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
      return if (enabled) "granted" else "denied"
    }
    return if (context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(ASKED, false)) "denied" else "undetermined"
  }

  /** Asks the system once (Android 13 and later), remembers that the app opted in, and answers the permission. */
  fun requestPermission(context: Context, onResult: (String) -> Unit) {
    withStore { it.setPushOptIn(true) }
    val current = permission(context)
    val requester = permissionRequester
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || current != "undetermined" || requester == null) {
      onResult(current)
      return
    }
    val shown =
      requester.request { _ ->
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(ASKED, true).apply()
        onResult(permission(context))
      }
    if (!shown) onResult(current)
  }

  // Token

  private fun bridge(): TorqPushBridge? =
    try {
      Class.forName(BRIDGE_CLASS).getField("INSTANCE").get(null) as? TorqPushBridge
    } catch (_: Throwable) {
      null
    }

  /** True when the build has Firebase (the opt-in folder is compiled in). */
  fun pushAvailable(): Boolean = bridge() != null

  /**
   * Asks Firebase for the push identifier and answers it as `PushToken` JSON, or `""` when Firebase is not in the build
   * or gave none. Remembers that the app opted in.
   */
  fun registerForPush(context: Context, onResult: (String) -> Unit) {
    withStore { it.setPushOptIn(true) }
    val bridge = bridge()
    if (bridge == null) {
      onResult("")
      return
    }
    bridge.register(context.applicationContext) { token ->
      if (token == null) onResult("") else {
        newToken(token)
        onResult(token.toJson())
      }
    }
  }

  /**
   * A push identifier from Firebase (`onNewToken`, `onRegistered`), or from an app's own messaging service. JavaScript
   * hears of it only when it differs from the last one this process saw.
   */
  fun newToken(token: TorqPushToken) {
    if (lastToken == token) return
    lastToken = token
    tokenEvents.emit(token.toJson())
  }

  /** For an app with its own `FirebaseMessagingService`: forward `onNewToken`. */
  fun newToken(token: String) = newToken(TorqPushToken("token", token))

  // Pushes and taps

  /**
   * A message that reached the app's process. [data] is the FCM `data` map. [notification] is the notification part
   * (title, body) when the app received a visible push in the foreground, null for a data-only one, which is silent.
   * Returns true when the message is Torq's; any other is left to the app. Shows nothing: the system shows visible
   * pushes, and a silent one is never displayed. A message already handled (the ring holds its id) is dropped.
   */
  fun handle(data: Map<String, String>, notification: Pair<String?, String?>?): Boolean {
    val message = TorqPushPayload.parse(data, notification, opened = false) ?: return false
    if (ring.add(message.messageId)) receivedEvents.emit(message.toJson())
    return true
  }

  /**
   * A tap: the launcher activity's intent carries the push's data as extras. Returns true when the intent is a Torq
   * push's. Taps that arrive before JavaScript has a listener are queued for it. A message's tap is handled once, also
   * after the process restarts.
   */
  fun handleIntent(intent: Intent?): Boolean {
    val extras = intent?.extras ?: return false
    val data = HashMap<String, String>()
    for (key in extras.keySet()) (extras.get(key) as? String)?.let { data[key] = it }
    val message = TorqPushPayload.parse(data, null, opened = true) ?: return false
    // A tap is handled once: the same intent is seen again after a configuration change.
    if (intent.getBooleanExtra(HANDLED_EXTRA, false)) return true
    intent.putExtra(HANDLED_EXTRA, true)
    // After Android stops the process, it can recreate the activity with the previous tap's intent.
    if (!firstTap(message.messageId)) return true
    openedEvents.emit(message.toJson())
    return true
  }

  private const val HANDLED_EXTRA = "torq_handled"

  // Conflict check

  /**
   * True when the app has more than one `MESSAGING_EVENT` service. Firebase hands each message to exactly one, so a Torq
   * service next to another library's would take its messages or tie. `firebase-messaging` itself declares its base
   * `FirebaseMessagingService` for the action, at priority -500; that entry is not an app's service and is not counted.
   */
  fun hasMessagingConflict(context: Context): Boolean =
    try {
      val intent = Intent(MESSAGING_EVENT).setPackage(context.packageName)
      context.packageManager.queryIntentServices(intent, 0).count { it.serviceInfo.name != FIREBASE_BASE_SERVICE } > 1
    } catch (_: Exception) {
      false
    }

  /** Reports `push_conflict` once per process when [hasMessagingConflict] is true (a `js_error`-style event). */
  @Volatile private var conflictChecked = false

  fun reportConflictIfAny(context: Context, store: TorqStore?) {
    if (conflictChecked || store == null) return
    conflictChecked = true
    if (hasMessagingConflict(context)) store.reportEvent("""{"event":"js_error","reason":"push_conflict"}""")
  }

  /** Runs [block] on the main thread. */
  fun onMain(block: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) block() else main.post(block)
  }
}
