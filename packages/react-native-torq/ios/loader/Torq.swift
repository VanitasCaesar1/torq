import Foundation
import React
import UIKit
import os

/// What an app calls from its bundle URL (`Torq.bundleURL()`), and the one place that builds the store. This pod
/// (`ReactNativeTorqLoader`) is Swift only, with no C++ or Nitro types in its interface, so the app target can import it;
/// the Nitro module pod `ReactNativeTorq` depends on it and calls `TorqModuleAPI`.
///
/// `TorqStore` is not thread-safe, and React Native reaches it from the main thread (this file), the JavaScript thread
/// (`HybridTorq`) and the fatal handlers (`TorqFatal`). So every store call runs on one serial queue, `dev.torq.store`.
/// A caller that needs a result waits on it with `onStore`; a call already on the queue runs inline, so nothing
/// deadlocks. Code on the queue never waits for the main thread.
public enum Torq {
  // MARK: The store queue

  private static let queue = DispatchQueue(label: "dev.torq.store")
  private static let queueKey = DispatchSpecificKey<Bool>()
  private static let queueMarked: Bool = {
    queue.setSpecific(key: queueKey, value: true)
    return true
  }()

  /// Runs `body` on the store queue and returns its result.
  static func onStore<T>(_ body: () -> T) -> T {
    _ = queueMarked
    if DispatchQueue.getSpecific(key: queueKey) == true { return body() }
    return queue.sync(execute: body)
  }

  // MARK: State, touched only on the store queue

  /// The store, nil when Torq is off: no `Torq` block in `Info.plist`, or no valid `torq-binary.json`.
  private(set) static var store: TorqStore?
  private static var setUpDone = false
  /// The answer of this load: the update's file, or nil for the embedded bundle.
  private static var answer: URL?
  private static var loadStarted = false
  /// A reload command was posted, so the next `bundleURL()` call starts a new load.
  private static var reloadPosted = false
  /// `RCTJavaScriptDidFailToLoadNotification` was posted for this load.
  private(set) static var loadFailureSeen = false
  private static var countedCallback: (() -> Void)?

  private static let log = OSLog(subsystem: "dev.torq", category: "launch")

  private static func say(_ text: String) {
    os_log("%{public}@", log: log, type: .default, text)
  }

  // MARK: The bundle URL

  /// The update's file for this load, or nil for the embedded bundle (or when Torq is off). The app's `bundleURL()`
  /// calls it in a Release build. Call it on the main thread. React Native reads the URL when the host starts and again
  /// before each reload; only the first call of a load runs `beginLaunch`.
  public static func bundleURL() -> URL? {
    // UIKit state is read here, before the queue, because it belongs to the main thread.
    let ui = Thread.isMainThread ? readUIState() : DispatchQueue.main.sync { readUIState() }
    return onStore {
      setUp()
      guard let store else { return nil }
      if loadStarted && !reloadPosted { return answer }
      loadStarted = true
      reloadPosted = false
      loadFailureSeen = false
      let counted = TorqLaunchRule.counts(foregroundScenes: ui.foregroundScenes, applicationState: ui.state)
      let relative = store.beginLaunch(counted: counted)
      answer = relative.map { store.fileURL(forRelative: $0) }
      say(
        "counted=\(counted) scenes=\(ui.scenes) foregroundScenes=\(ui.foregroundScenes) "
          + "sceneConnecting=\(ui.sceneConnecting) applicationState=\(ui.state)")
      return answer
    }
  }

  private struct UIState {
    var scenes: Int
    /// Connected scenes that are `foregroundInactive` or `foregroundActive`: the ones putting up UI (R9).
    var foregroundScenes: Int
    var sceneConnecting: Bool
    var state: String
  }

  private static func readUIState() -> UIState {
    let application = UIApplication.shared
    let scenes = application.connectedScenes
    let state: String
    switch application.applicationState {
    case .active: state = "active"
    case .inactive: state = "inactive"
    case .background: state = "background"
    @unknown default: state = "inactive"
    }
    let foreground = scenes.filter {
      $0.activationState == .foregroundInactive || $0.activationState == .foregroundActive
    }
    return UIState(
      scenes: scenes.count, foregroundScenes: foreground.count,
      sceneConnecting: scenes.contains { $0.activationState == .unattached }, state: state)
  }

  // MARK: Set-up

  private static func setUp() {
    if setUpDone { return }
    setUpDone = true
    guard let config = TorqConfig.load() else {
      say("off: no Torq block in Info.plist")
      return
    }
    guard binary() != nil else {
      say("off: torq-binary.json is missing or not valid")
      return
    }
    let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    let utc = ISO8601DateFormatter()
    utc.formatOptions = [.withFullDate]
    utc.timeZone = TimeZone(identifier: "UTC")
    let built = TorqStore(
      environment: TorqEnvironment(
        directory: support.appendingPathComponent("torq", isDirectory: true),
        config: config,
        binaryKey: TorqConfig.binaryKey(),
        embeddedBytecodeVersion: {
          Bundle.main.url(forResource: "main", withExtension: "jsbundle").flatMap {
            TorqVerify.hermesVersion(ofFile: $0)
          }
        },
        hasFont: { _ in false },
        today: { utc.string(from: Date()) },
        newUUID: { UUID().uuidString.lowercased() },
        nowMs: { Int64(Date().timeIntervalSince1970 * 1000) },
        framework: "react-native",
        // The asset download runs steps on the store queue, from the thread `HybridTorq.fetchAssets` gives it.
        onStoreThread: { block in onStore(block) },
        binaryHas: { key, sha256 in TorqBinaryAssets.holds(key: key, sha256: sha256) }))
    guard !built.unavailable else {
      // `state.json` exists and cannot be read (a launch before the first unlock). Torq is off for this call and
      // nothing is deleted. A later `bundleURL()`, such as a reload after the unlock, builds the store again.
      setUpDone = false
      say("off: state.json exists and cannot be read")
      return
    }
    store = built
    TorqFatal.install()
    let center = NotificationCenter.default
    center.addObserver(
      forName: Notification.Name("RCTTriggerReloadCommandNotification"), object: nil, queue: nil
    ) { _ in
      onStore { reloadPosted = true }
    }
    center.addObserver(
      forName: Notification.Name("RCTJavaScriptDidFailToLoadNotification"), object: nil, queue: nil
    ) { _ in
      onStore { loadFailureSeen = true }
    }
    center.addObserver(forName: UIScene.willEnterForegroundNotification, object: nil, queue: nil) { _ in
      sceneCameForward(at: "willEnterForeground")
    }
    // An app that starts React Native from its own `sceneWillEnterForeground` sets Torq up after that notification
    // went out, so activation counts the load too. Counting a counted load does nothing.
    center.addObserver(forName: UIScene.didActivateNotification, object: nil, queue: nil) { _ in
      sceneCameForward(at: "didActivate")
    }
  }

  // MARK: The identity resource

  private static var binaryText: String??

  /// The text of `torq-binary.json`, read once per process; nil when it is missing or not valid. The pod
  /// `ReactNativeTorq` writes it into `ReactNativeTorq.bundle`: in the app's own bundle, or, with dynamic frameworks,
  /// inside `Frameworks/ReactNativeTorq.framework`.
  private static func binary() -> String? {
    if let binaryText { return binaryText }
    var text: String?
    var folders = [Bundle.main.bundleURL]
    if let frameworks = Bundle.main.privateFrameworksURL {
      folders.append(frameworks.appendingPathComponent("ReactNativeTorq.framework"))
    }
    for folder in folders {
      let file = folder.appendingPathComponent("ReactNativeTorq.bundle/torq-binary.json")
      if let data = try? Data(contentsOf: file), TorqBinary.parse(data, platform: "ios") != nil {
        text = String(decoding: data, as: UTF8.self)
        break
      }
    }
    binaryText = .some(text)
    return text
  }

  /// The binary's own framework id, from the validated `torq-binary.json`. Never the one JavaScript passes (design,
  /// section 2). Nil only when Torq is off.
  static func binaryFrameworkId() -> String? {
    onStore {
      guard let text = binary(), let parsed = TorqBinary.parse(Data(text.utf8), platform: "ios") else { return nil }
      return parsed.frameworkId
    }
  }

  /// `getBinary()`: the resource's text, or "" when the build has none.
  static func binaryJson() -> String {
    onStore { binary() ?? "" }
  }

  // MARK: Counting and `onCounted`

  /// A scene is coming to the foreground or became active: an uncounted load becomes counted.
  private static func sceneCameForward(at moment: String) {
    let notify: (() -> Void)? = onStore {
      guard let store, store.countLaunch() else { return nil }
      say("counted=true at \(moment)")
      return countedCallback
    }
    notify?()
  }

  /// Keeps one callback. Calls it at once when this load is already counted.
  static func setCountedCallback(_ callback: @escaping () -> Void) {
    let now: Bool = onStore {
      countedCallback = callback
      guard let store else { return false }
      return store.launchRan && store.counted
    }
    if now { callback() }
  }

  // MARK: Reload

  /// Asks React Native to reload, as its own reload command does. It posts `RCTTriggerReloadCommandNotification`,
  /// which tells `bundleURL()` that a new load follows. It always starts one, so it returns true.
  static func reload(reason: String) -> Bool {
    let run = { RCTTriggerReloadCommandListeners(reason) }
    if Thread.isMainThread { run() } else { DispatchQueue.main.async(execute: run) }
    return true
  }

  /// A rollback reload, from a fatal handler: never inside the error path, so the instance is not torn down from
  /// within its own error handling.
  static func reloadSoon(reason: String) {
    DispatchQueue.main.async { RCTTriggerReloadCommandListeners(reason) }
  }

  static func note(_ text: String) { say(text) }
}
