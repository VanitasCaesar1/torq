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
}
