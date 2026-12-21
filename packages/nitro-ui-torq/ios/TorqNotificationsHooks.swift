import Foundation

#if canImport(UIKit)
  import UIKit
#endif

/// Gives `TorqNotifications` the store of this process. Everything the notification code reads from the store runs on
/// the main thread, where the store lives; a call from another thread hops there.
enum TorqNotificationsLink {
  private static let once: Void = {
    TorqNotifications.storeProvider = {
      if Thread.isMainThread { return MainActor.assumeIsolated { TorqRuntime.store } }
      return DispatchQueue.main.sync { MainActor.assumeIsolated { TorqRuntime.store } }
    }
  }()

  static func ensure() { _ = once }
}

// The app delegate's calls, one for each of the lines `torq notify setup` prints (notifications.md, section 7). They are
// public because the app is another module, and none is limited to Release builds: a tap that launched the app must reach
// Torq in a Debug build too.

/// Call from `application(_:didFinishLaunchingWithOptions:)` before `super`, in every build configuration. Sets Torq as
/// the notification center's delegate (the one that was there still gets what is not Torq's) and registers for
/// remote notifications when the app opted in.
@MainActor
public func registerTorqNotifications() {
  TorqNotificationsLink.ensure()
  TorqNotifications.install()
}

/// Call from `application(_:didRegisterForRemoteNotificationsWithDeviceToken:)`.
@MainActor
public func torqDidRegisterForRemoteNotifications(deviceToken: Data) {
  TorqNotifications.didRegisterForRemoteNotifications(deviceToken: deviceToken)
}

/// Call from `application(_:didFailToRegisterForRemoteNotificationsWithError:)`.
@MainActor
public func torqDidFailToRegisterForRemoteNotifications(error: Error) {
  TorqNotifications.didFailToRegisterForRemoteNotifications(error: error)
}

#if canImport(UIKit)
  /// Call from `application(_:didReceiveRemoteNotification:fetchCompletionHandler:)`. Returns true when the push was
  /// Torq's and Torq took the completion handler (it calls it within 25 seconds); false leaves the push to the app.
  @MainActor
  @discardableResult
  public func torqDidReceiveRemoteNotification(
    _ userInfo: [AnyHashable: Any], fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) -> Bool {
    TorqNotificationsLink.ensure()
    return TorqNotifications.shared.handleRemoteNotification(userInfo) { newData in
      completionHandler(newData ? .newData : .noData)
    }
  }
#endif
