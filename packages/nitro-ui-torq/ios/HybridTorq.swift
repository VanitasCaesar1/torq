import Foundation
import NitroModules

// JSRuntime runs JavaScript on the main thread, so Nitro calls these synchronous methods there.
final class HybridTorq: HybridTorqSpec {
  static func getState() throws -> String {
    MainActor.assumeIsolated { TorqRuntime.store?.stateJson() ?? "{}" }
  }

  static func markHealthy(ranUpdateId: String?, frameworkId: String) throws {
    MainActor.assumeIsolated {
      // Once the store has confirmed the running update, a later load failure is not the update's own.
      if TorqRuntime.store?.markHealthy(ranUpdateId: ranUpdateId, frameworkId: frameworkId) == true {
        TorqBundleProvider.shared.updateConfirmed(ranUpdateId)
      }
    }
  }

  static func reportFailure(reason: String) throws {
    MainActor.assumeIsolated { _ = TorqRuntime.store?.reportFailure(reason: reason) }
  }

  static func rejectUpdate(manifest: String, reason: String) throws {
    MainActor.assumeIsolated { TorqRuntime.store?.rejectUpdate(manifest: manifest, reason: reason) }
  }

  static func reportEvent(eventJson: String) throws {
    MainActor.assumeIsolated { TorqRuntime.store?.reportEvent(eventJson) }
  }

  static func dropEvents(idsJson: String) throws {
    MainActor.assumeIsolated { TorqRuntime.store?.dropEvents(idsJson) }
  }

  static func stageUpdate(manifest: String, signature: String, bundle: ArrayBuffer, frameworkId: String) throws -> String {
    let data = bundle.toData(copyIfNeeded: true)
    return MainActor.assumeIsolated {
      TorqRuntime.store?.stageUpdate(manifest: manifest, signature: signature, bundle: data, frameworkId: frameworkId)
        ?? "invalid"
    }
  }

  static func fetchAssets(manifest: String, signature: String, frameworkId: String) throws -> any Promise<String> {
    // The download blocks its thread, so it runs on a background queue, never on JavaScript's (the main thread). Its
    // store steps hop back to the main thread through `TorqEnvironment.onStoreThread`.
    nonisolated(unsafe) let store = MainActor.assumeIsolated { TorqRuntime.store }
    return .parallel(.global(qos: .utility)) {
      guard let store else { return "invalid" }
      return TorqAssets.fetch(store: store, manifest: manifest, signature: signature, frameworkId: frameworkId)
    }
  }

  static func fetchLaunch(url: String, body: String, deadlineMs: Double) throws -> any Promise<String> {
    // The request blocks its thread, so it runs on a background queue, as `fetchAssets` does. It never touches the store.
    nonisolated(unsafe) let store = MainActor.assumeIsolated { TorqRuntime.store }
    return .parallel(.global(qos: .utility)) {
      guard let store else { return "{\"error\":\"network\"}" }
      return TorqAssets.fetchLaunch(store.env, url: url, body: body, deadlineMs: TorqAssets.deadline(fromJavaScript: deadlineMs))
    }
  }

  static func downloadUpdate(
    manifest: String, signature: String, url: String, frameworkId: String, deadlineMs: Double
  ) throws -> any Promise<String> {
    // As `fetchAssets`: the download blocks its thread, and its store steps hop to the main thread.
    nonisolated(unsafe) let store = MainActor.assumeIsolated { TorqRuntime.store }
    return .parallel(.global(qos: .utility)) {
      guard let store else { return "invalid" }
      return TorqAssets.downloadUpdate(
        store: store, manifest: manifest, signature: signature, url: url, frameworkId: frameworkId,
        deadlineMs: TorqAssets.deadline(fromJavaScript: deadlineMs))
    }
  }

  static func getLoadedAssets() throws -> String {
    MainActor.assumeIsolated { TorqRuntime.store?.loadedAssets() ?? "" }
  }

  static func readAssetFile(key: String) throws -> ArrayBuffer {
    // A key that is not placed throws, so a font that should be there stops the bundle instead of going missing.
    guard let data = MainActor.assumeIsolated({ TorqRuntime.store?.readAssetFile(key) }) else {
      throw RuntimeError("Torq: no placed file for \(key)")
    }
    return try ArrayBuffer.copy(data: data)
  }

  static func resetToEmbedded() throws {
    MainActor.assumeIsolated { TorqRuntime.store?.resetToEmbedded() }
  }

  static func newLaunchNonce() throws -> String {
    // No nonce is better than a weak one: a throw makes JavaScript skip this launch check.
    guard let nonce = TorqVerify.newLaunchNonce() else {
      throw RuntimeError("Torq: the system gave no random bytes")
    }
    return nonce
  }

  static func verifyLaunchAnswer(requestBody: String, status: Double, responseBody: String) throws -> String {
    MainActor.assumeIsolated {
      // Out-of-range status: nothing signs it, so it fails the check as any other answer would.
      guard let store = TorqRuntime.store, let code = Int(exactly: status) else { return "{\"ok\":false,\"reason\":\"unsigned\"}" }
      return store.verifyLaunchAnswer(requestBody: requestBody, status: code, responseBody: responseBody)
    }
  }

  static func hasFont(name: String) throws -> Bool {
    MainActor.assumeIsolated { TorqRuntime.store?.env.hasFont(name) ?? false }
  }

  static func getAnnouncements() throws -> String {
    MainActor.assumeIsolated { TorqRuntime.store?.announcementsJson() ?? "[]" }
  }

  static func setAnnouncements(json: String) throws {
    MainActor.assumeIsolated { TorqRuntime.store?.setAnnouncements(json) }
  }

  static func dismissAnnouncement(id: String) throws {
    MainActor.assumeIsolated { TorqRuntime.store?.dismissAnnouncement(id) }
  }

  static func setInstallReport(json: String) throws {
    MainActor.assumeIsolated { TorqRuntime.store?.setInstallReport(json) }
  }

  static func getInstallReport() throws -> String {
    MainActor.assumeIsolated { TorqRuntime.store?.installReportJson() ?? "" }
  }

  static func getDeviceInfo() throws -> String {
    MainActor.assumeIsolated { TorqScreenshot.deviceInfoJson() }
  }

  static func captureScreenshot(maxEdge: Double, quality: Double) throws -> String {
    MainActor.assumeIsolated {
      // `Int(exactly:)`: a converting `Int(_:)` traps on a value out of range, and these numbers come from JavaScript.
      guard let store = TorqRuntime.store, let edge = Int(exactly: maxEdge.rounded()), quality.isFinite else { return "" }
      return TorqScreenshot.capture(maxEdge: edge, quality: quality, to: store.screenshotCaptureURL)
    }
  }

  static func queueFeedback(reportJson: String, screenshotPath: String) throws -> String {
    MainActor.assumeIsolated { TorqRuntime.store?.queueFeedback(reportJson, screenshotPath: screenshotPath) ?? "" }
  }

  static func getQueuedFeedback() throws -> String {
    MainActor.assumeIsolated { TorqRuntime.store?.queuedFeedbackJson() ?? "[]" }
  }

  static func dropQueuedFeedback(id: String, number: Double, replyToken: String) throws {
    MainActor.assumeIsolated {
      TorqRuntime.store?.dropQueuedFeedback(id: id, number: Int(exactly: number) ?? 0, replyToken: replyToken)
    }
  }

  static func readQueuedScreenshot(id: String) throws -> ArrayBuffer {
    let data = MainActor.assumeIsolated { TorqRuntime.store?.readQueuedScreenshot(id) ?? Data() }
    return try ArrayBuffer.copy(data: data)
  }

  static func getSentFeedback() throws -> String {
    MainActor.assumeIsolated { TorqRuntime.store?.sentFeedbackJson() ?? "[]" }
  }

  static func recordFeedbackReplies(replyToken: String, state: String, seen: Double, checkedAt: Double) throws {
    MainActor.assumeIsolated {
      guard let seen = Int(exactly: seen), let checkedAt = Int64(exactly: checkedAt) else { return }
      TorqRuntime.store?.recordFeedbackReplies(replyToken: replyToken, state: state, seen: seen, checkedAt: checkedAt)
    }
  }

  // MARK: Notifications

  static func notificationPermission() throws -> String {
    TorqNotificationsLink.ensure()
    return TorqNotifications.shared.permission()
  }

  static func requestNotificationPermission(provisional: Bool) throws -> any Promise<String> {
    TorqNotificationsLink.ensure()
    let promise = Promise_swift__String.pending()
    TorqNotifications.shared.requestPermission(provisional: provisional) { promise.resolve(result: $0) }
    return promise
  }

  static func registerForPush() throws -> any Promise<String> {
    TorqNotificationsLink.ensure()
    let promise = Promise_swift__String.pending()
    TorqNotifications.shared.registerForPush { result in
      switch result {
      case .success(let json): promise.resolve(result: json)
      case .failure(let error): promise.reject(error: error)
      }
    }
    return promise
  }

  static func addOnPushTokenListener(callback: any Callback<(/* json */ String), Void>) throws -> any Callback<(), Void> {
    listen(TorqNotifications.shared.tokenEvents, callback)
  }

  static func addOnPushReceivedListener(callback: any Callback<(/* json */ String), Void>) throws -> any Callback<(), Void> {
    listen(TorqNotifications.shared.receivedEvents, callback)
  }

  static func addOnPushOpenedListener(callback: any Callback<(/* json */ String), Void>) throws -> any Callback<(), Void> {
    listen(TorqNotifications.shared.openedEvents, callback)
  }

  static func setInstallSecret(secret: String) throws {
    MainActor.assumeIsolated { TorqRuntime.store?.setInstallSecret(secret) }
  }

  static func resetInstallId() throws -> String {
    MainActor.assumeIsolated { TorqRuntime.store?.resetInstallId() ?? "" }
  }

  /// Adds a native listener that calls the JavaScript function, and returns the function that removes it. Events that
  /// came before the first listener are given to it now.
  private static func listen(_ hub: TorqEventHub, _ callback: any Callback<(/* json */ String), Void>) -> any Callback<(), Void> {
    TorqNotificationsLink.ensure()
    let remove = hub.add { json in callback.callAndForget(json) }
    return .native { remove() }
  }
}
