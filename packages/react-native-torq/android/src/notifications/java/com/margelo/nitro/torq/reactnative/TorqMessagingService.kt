// Generated from packages/torq-native-core/android/notifications/TorqMessagingService.kt. Edit it there.
package com.margelo.nitro.torq

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * Firebase's entry into the app's process (notifications.md, section 7). It records the pushes Firebase hands to the app
 * and never displays one: a visible push is a notification message, which the Firebase SDK (or Google Play services)
 * shows while the app is in the background, and a silent one is data only.
 *
 * Firebase gives each message to exactly one service in the app, so this one is for apps with no other push library. An
 * app with its own service forwards to [TorqNotifications.handle] and [TorqNotifications.newToken] instead.
 */
class TorqMessagingService : FirebaseMessagingService() {
  override fun onCreate() {
    super.onCreate()
    // A push can start the process with no activity: the channels must exist before the system shows a notification.
    TorqNotifications.init(applicationContext)
  }

  override fun onMessageReceived(message: RemoteMessage) {
    TorqNotifications.handle(message.data, message.notification?.let { it.title to it.body })
  }

  @Deprecated("Firebase is replacing registration tokens with Installation IDs; an app opts in with the manifest flag.")
  override fun onNewToken(token: String) {
    TorqFirebaseBridge.deliver(TorqPushToken("token", token))
  }

  override fun onRegistered(fid: String) {
    TorqFirebaseBridge.deliver(TorqPushToken("fid", fid))
  }
}
