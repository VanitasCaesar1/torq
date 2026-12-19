import Foundation
import NitroModules
import ReactNativeTorqLoader

/// The Nitro side of `react-native-torq`. The store and its queue live in the Swift-only loader pod; each method calls
/// `TorqModuleAPI`, which runs it on the store queue whatever thread JavaScript calls from.
final class HybridTorq: HybridTorqSpec {
  func getState() throws -> String { TorqModuleAPI.state() }

  func markHealthy(ranUpdateId: String?, frameworkId: String) throws -> Bool {
    TorqModuleAPI.markHealthy(ranUpdateId: ranUpdateId, frameworkId: frameworkId)
  }

  func reportFailure(reason: String) throws -> Bool { TorqModuleAPI.reportFailure(reason: reason) }

  func rejectUpdate(manifest: String, reason: String) throws {
    TorqModuleAPI.rejectUpdate(manifest: manifest, reason: reason)
  }

  func reportEvent(eventJson: String) throws { TorqModuleAPI.reportEvent(eventJson) }

  func dropEvents(idsJson: String) throws { TorqModuleAPI.dropEvents(idsJson) }

  func stageUpdate(manifest: String, signature: String, bundle: ArrayBuffer, frameworkId: String) throws -> String {
    TorqModuleAPI.stageUpdate(
      manifest: manifest, signature: signature, bundle: bundle.toData(copyIfNeeded: true), frameworkId: frameworkId)
  }

  func fetchAssets(manifest: String, signature: String, frameworkId: String) throws -> Promise<String> {
    // The download blocks its thread, so it runs on a background queue, never on JavaScript's or the store's.
    let promise = Promise<String>()
    DispatchQueue.global(qos: .utility).async {
      promise.resolve(
        withResult: TorqModuleAPI.fetchAssets(manifest: manifest, signature: signature, frameworkId: frameworkId))
    }
    return promise
  }

  func fetchLaunch(url: String, body: String, deadlineMs: Double) throws -> Promise<String> {
    let promise = Promise<String>()
    DispatchQueue.global(qos: .utility).async {
      promise.resolve(withResult: TorqModuleAPI.fetchLaunch(url: url, body: body, deadlineMs: deadlineMs))
    }
    return promise
  }

  func downloadUpdate(manifest: String, signature: String, url: String, frameworkId: String, deadlineMs: Double) throws
    -> Promise<String>
  {
    let promise = Promise<String>()
    DispatchQueue.global(qos: .utility).async {
      promise.resolve(
        withResult: TorqModuleAPI.downloadUpdate(
          manifest: manifest, signature: signature, url: url, frameworkId: frameworkId, deadlineMs: deadlineMs))
    }
    return promise
  }

  func getLoadedAssets() throws -> String { TorqModuleAPI.loadedAssets() }

  func resetToEmbedded() throws { TorqModuleAPI.resetToEmbedded() }

  func newLaunchNonce() throws -> String {
    // No nonce is better than a weak one: a throw makes JavaScript skip this launch check.
    guard let nonce = TorqModuleAPI.newLaunchNonce() else {
      throw RuntimeError.error(withMessage: "Torq: the system gave no random bytes")
    }
    return nonce
  }

  func verifyLaunchAnswer(requestBody: String, status: Double, responseBody: String) throws -> String {
    // Out-of-range status: nothing signs it, so it fails the check as any other answer would.
    guard let code = Int(exactly: status) else { return "{\"ok\":false,\"reason\":\"unsigned\"}" }
    return TorqModuleAPI.verifyLaunchAnswer(requestBody: requestBody, status: code, responseBody: responseBody)
  }

  func setInstallReport(json: String) throws { TorqModuleAPI.setInstallReport(json) }

  func getInstallReport() throws -> String { TorqModuleAPI.installReport() }

  func getBinary() throws -> String { TorqModuleAPI.binaryJson() }

  func reload() throws -> Bool { TorqModuleAPI.reload() }

  func onCounted(callback: @escaping () -> Void) throws { TorqModuleAPI.onCounted(callback) }

  func notificationPermission() throws -> String { TorqModuleAPI.notificationPermission() }

  func requestNotificationPermission(provisional: Bool) throws -> Promise<String> {
    let promise = Promise<String>()
    TorqModuleAPI.requestNotificationPermission(provisional: provisional) { promise.resolve(withResult: $0) }
    return promise
  }

  func registerForPush() throws -> Promise<String> {
    let promise = Promise<String>()
    TorqModuleAPI.registerForPush { result in
      switch result {
      case .success(let json): promise.resolve(withResult: json)
      case .failure(let error): promise.reject(withError: error)
      }
    }
    return promise
  }

  func addOnPushTokenListener(callback: @escaping (_ json: String) -> Void) throws -> () -> Void {
    TorqModuleAPI.addTokenListener(callback)
  }

  func addOnPushReceivedListener(callback: @escaping (_ json: String) -> Void) throws -> () -> Void {
    TorqModuleAPI.addReceivedListener(callback)
  }

  func addOnPushOpenedListener(callback: @escaping (_ json: String) -> Void) throws -> () -> Void {
    TorqModuleAPI.addOpenedListener(callback)
  }

  func setInstallSecret(secret: String) throws { TorqModuleAPI.setInstallSecret(secret) }

  func resetInstallId() throws -> String { TorqModuleAPI.resetInstallId() }

  /// iOS has one native side: Torq's own, unless an app that uses `expo-notifications` or React Native Firebase
  /// calls `Torq.notifications.configure({ native: 'external' })`, which turns Torq's listeners off in JavaScript.
  func notificationsMode() throws -> String { "torq" }
}
