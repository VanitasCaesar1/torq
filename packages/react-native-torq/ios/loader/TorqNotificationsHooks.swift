import Foundation
import UIKit

// The app delegate's calls (notifications.md, section 7). `bundleURL()` runs only in Release builds, but a tap that
// launched the app must reach Torq in a Debug build too, so these are separate from it. The Expo plugin writes the calls
// into `AppDelegate.swift` for an Expo app; a bare app adds them with `torq notify setup`'s help. Foundation and UIKit
// types only, as the rest of this pod's public interface.

extension Torq {
  /// Call from `application(_:didFinishLaunchingWithOptions:)` before `super`, in every build configuration. Sets Torq as
  /// the notification center's delegate (the one that was there still gets what is not Torq's) and registers for
  /// remote notifications when the app opted in. Not for an app whose push comes from `expo-notifications` or React
  /// Native Firebase: leave the call out there.
  public static func registerNotifications() {
    TorqModuleAPI.linkNotifications()
    TorqNotifications.install()
  }

  /// Call from `application(_:didRegisterForRemoteNotificationsWithDeviceToken:)`.
  public static func didRegisterForRemoteNotifications(deviceToken: Data) {
    TorqNotifications.didRegisterForRemoteNotifications(deviceToken: deviceToken)
  }

  /// Call from `application(_:didFailToRegisterForRemoteNotificationsWithError:)`.
  public static func didFailToRegisterForRemoteNotifications(error: Error) {
    TorqNotifications.didFailToRegisterForRemoteNotifications(error: error)
  }

  /// Call from `application(_:didReceiveRemoteNotification:fetchCompletionHandler:)`. Returns true when the push was
  /// Torq's and Torq took the completion handler (it calls it within 25 seconds); false leaves the push to the app.
  @discardableResult
  public static func didReceiveRemoteNotification(
    _ userInfo: [AnyHashable: Any], fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) -> Bool {
    TorqModuleAPI.linkNotifications()
    return TorqNotifications.shared.handleRemoteNotification(userInfo) { newData in
      completionHandler(newData ? .newData : .noData)
    }
  }
}
