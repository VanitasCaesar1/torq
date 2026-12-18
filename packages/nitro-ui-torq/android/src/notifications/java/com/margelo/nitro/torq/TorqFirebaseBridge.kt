// Generated from packages/torq-native-core/android/notifications/TorqFirebaseBridge.kt. Edit it there.
package com.margelo.nitro.torq

import android.content.Context
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import com.google.firebase.installations.FirebaseInstallations
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.RemoteMessage

/**
 * The part of Torq that touches Firebase. [TorqNotifications] finds it with `Class.forName`, so a build without
 * `firebase-messaging` compiles and answers that push is unavailable. A `-keep` rule in `proguard-rules.pro` stops R8
 * from removing it.
 *
 * Firebase is replacing registration tokens with Firebase Installation IDs (FIDs). An app opts in with the manifest
 * flag `firebase_messaging_installation_id_enabled`, and the two APIs exclude each other: with the flag `getToken()`
 * fails, without it `register()` throws. This bridge reads the flag and uses one or the other. Torq never sets the flag
 * itself: it is app-wide.
 */
object TorqFirebaseBridge : TorqPushBridge {
  private const val FID_FLAG = "firebase_messaging_installation_id_enabled"

  /** The longest a registration waits for Firebase before it answers that there is none. */
  private const val TIMEOUT_MS = 30_000L

  fun fidEnabled(context: Context): Boolean =
    try {
      context.packageManager
        .getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
        .metaData
        ?.getBoolean(FID_FLAG, false) ?: false
    } catch (_: Exception) {
      false
    }

  override fun register(context: Context, onResult: (TorqPushToken?) -> Unit) {
    val once = Once(onResult)
    Handler(Looper.getMainLooper()).postDelayed({ once.run(null) }, TIMEOUT_MS)
    try {
      val messaging = FirebaseMessaging.getInstance()
      if (fidEnabled(context)) {
        // The FID is the app's Firebase Installation ID once registration succeeds.
        messaging.register().addOnCompleteListener { registered ->
          if (!registered.isSuccessful) return@addOnCompleteListener once.run(null)
          FirebaseInstallations.getInstance().id.addOnCompleteListener { id ->
            once.run(if (id.isSuccessful) TorqPushToken("fid", id.result) else null)
          }
        }
      } else {
        messaging.token.addOnCompleteListener { token ->
          once.run(if (token.isSuccessful && !token.result.isNullOrEmpty()) TorqPushToken("token", token.result) else null)
        }
      }
    } catch (_: Exception) {
      once.run(null)
    }
  }

  /** A token or FID that Firebase delivered to [TorqMessagingService]. */
  fun deliver(token: TorqPushToken) = TorqNotifications.newToken(token)

  private class Once(private val callback: (TorqPushToken?) -> Unit) {
    private var done = false

    @Synchronized
    fun run(token: TorqPushToken?) {
      if (done) return
      done = true
      callback(token)
    }
  }
}

/**
 * For an app with its own `FirebaseMessagingService`: call this from `onMessageReceived`. Returns true when the message
 * is Torq's (the service then has nothing more to do with it) and false for any other, which the app handles.
 */
fun TorqNotifications.handle(message: RemoteMessage): Boolean =
  handle(message.data, message.notification?.let { it.title to it.body })
