import Foundation

/// What the Nitro module pod (`ReactNativeTorq`) calls. Not for apps. Foundation types only, and every call runs on
/// the store queue (`Torq.onStore`), whatever thread it comes from.
public enum TorqModuleAPI {
  public static func state() -> String { Torq.onStore { Torq.store?.stateJson() ?? "{}" } }

  /// The framework id is the binary's own, never the one JavaScript passes (design, section 2); so are the ones of
  /// `stageUpdate` and `fetchAssets`.
  public static func markHealthy(ranUpdateId: String?, frameworkId _: String) -> Bool {
    guard let own = Torq.binaryFrameworkId() else { return false }
    return Torq.onStore { Torq.store?.markHealthy(ranUpdateId: ranUpdateId, frameworkId: own) ?? false }
  }

  public static func reportFailure(reason: String) -> Bool {
    Torq.onStore { Torq.store?.reportFailure(reason: reason) ?? false }
  }

  public static func rejectUpdate(manifest: String, reason: String) {
    Torq.onStore { Torq.store?.rejectUpdate(manifest: manifest, reason: reason) }
  }

  public static func reportEvent(_ json: String) { Torq.onStore { Torq.store?.reportEvent(json) } }

  public static func dropEvents(_ idsJson: String) { Torq.onStore { Torq.store?.dropEvents(idsJson) } }

  public static func stageUpdate(manifest: String, signature: String, bundle: Data, frameworkId _: String) -> String {
    guard let own = Torq.binaryFrameworkId() else { return "invalid" }
    return Torq.onStore {
      Torq.store?.stageUpdate(manifest: manifest, signature: signature, bundle: bundle, frameworkId: own) ?? "invalid"
    }
  }

  /// `fetchAssets`: downloads the manifest's asset list and checks every entry. It blocks the calling thread, so the
  /// caller must not be the store queue or the main thread; each step that touches the store runs on the store queue.
  public static func fetchAssets(manifest: String, signature: String, frameworkId _: String) -> String {
    guard let own = Torq.binaryFrameworkId(), let store = Torq.onStore({ Torq.store }) else { return "invalid" }
    return TorqAssets.fetch(store: store, manifest: manifest, signature: signature, frameworkId: own)
  }

  /// `getLoadedAssets`: the loaded release's placement as JSON, or "".
  public static func loadedAssets() -> String { Torq.onStore { Torq.store?.loadedAssets() ?? "" } }

  public static func resetToEmbedded() { Torq.onStore { Torq.store?.resetToEmbedded() } }

  /// Nil when the system gave no random bytes: no nonce is better than a weak one.
  public static func newLaunchNonce() -> String? { TorqVerify.newLaunchNonce() }

  public static func verifyLaunchAnswer(requestBody: String, status: Int, responseBody: String) -> String {
    Torq.onStore {
      guard let store = Torq.store else { return "{\"ok\":false,\"reason\":\"unsigned\"}" }
      return store.verifyLaunchAnswer(requestBody: requestBody, status: status, responseBody: responseBody)
    }
  }

  public static func setInstallReport(_ json: String) { Torq.onStore { Torq.store?.setInstallReport(json) } }

  public static func installReport() -> String { Torq.onStore { Torq.store?.installReportJson() ?? "" } }

  public static func binaryJson() -> String { Torq.binaryJson() }

  public static func reload() -> Bool { Torq.reload(reason: "Torq") }

  /// Keeps one callback; calls it at once when this load is already counted.
  public static func onCounted(_ callback: @escaping () -> Void) { Torq.setCountedCallback(callback) }
}
