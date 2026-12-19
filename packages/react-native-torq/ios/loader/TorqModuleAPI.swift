import Foundation

/// What the Nitro module pod (`ReactNativeTorq`) calls. Not for apps. Foundation types only, and every call runs on
/// the store queue (`Torq.onStore`), whatever thread it comes from.
public enum TorqModuleAPI {
  public static func state() -> String { Torq.onStore { Torq.store?.stateJson() ?? "{}" } }

  /// The framework id is the binary's own, never the one JavaScript passes (design, section 2); so are the ones of
  /// `stageUpdate`, `fetchAssets` and `downloadUpdate`.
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

  /// `fetchLaunch`: the launch request, with a deadline and a 1 MiB cap. It blocks the calling thread and never touches the
  /// store, so the caller must not be the main thread.
  public static func fetchLaunch(url: String, body: String, deadlineMs: Double) -> String {
    guard let store = Torq.onStore({ Torq.store }) else { return "{\"error\":\"network\"}" }
    return TorqAssets.fetchLaunch(
      store.env, url: url, body: body, deadlineMs: TorqAssets.deadline(fromJavaScript: deadlineMs))
  }

  /// `downloadUpdate`: checks the offer, downloads the bundle to a file and stages it. As `fetchAssets` it blocks the
  /// calling thread, which must not be the store queue or the main thread, and uses the binary's own framework id.
  public static func downloadUpdate(
    manifest: String, signature: String, url: String, frameworkId _: String, deadlineMs: Double
  ) -> String {
    guard let own = Torq.binaryFrameworkId(), let store = Torq.onStore({ Torq.store }) else { return "invalid" }
    return TorqAssets.downloadUpdate(
      store: store, manifest: manifest, signature: signature, url: url, frameworkId: own,
      deadlineMs: TorqAssets.deadline(fromJavaScript: deadlineMs))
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

  // MARK: Notifications

  /// Gives `TorqNotifications` the store, which it may use only on the store queue.
  static func linkNotifications() {
    TorqNotifications.onStoreThread = { body in Torq.onStore { body() } }
    TorqNotifications.storeProvider = { Torq.store }
  }

  public static func notificationPermission() -> String {
    linkNotifications()
    return TorqNotifications.shared.permission()
  }

  public static func requestNotificationPermission(provisional: Bool, completion: @escaping (String) -> Void) {
    linkNotifications()
    TorqNotifications.shared.requestPermission(provisional: provisional, completion: completion)
  }

  public static func registerForPush(completion: @escaping (Result<String, Error>) -> Void) {
    linkNotifications()
    TorqNotifications.shared.registerForPush(completion: completion)
  }

  /// The three listeners add a callback and answer the function that removes it. Events that came before the first
  /// listener are given to it now.
  public static func addTokenListener(_ callback: @escaping (String) -> Void) -> () -> Void {
    linkNotifications()
    return TorqNotifications.shared.tokenEvents.add(callback)
  }

  public static func addReceivedListener(_ callback: @escaping (String) -> Void) -> () -> Void {
    linkNotifications()
    return TorqNotifications.shared.receivedEvents.add(callback)
  }

  public static func addOpenedListener(_ callback: @escaping (String) -> Void) -> () -> Void {
    linkNotifications()
    return TorqNotifications.shared.openedEvents.add(callback)
  }

  public static func setInstallSecret(_ secret: String) { Torq.onStore { Torq.store?.setInstallSecret(secret) } }

  public static func resetInstallId() -> String { Torq.onStore { Torq.store?.resetInstallId() ?? "" } }
}
