import Foundation

/// Which update file a launch runs, and what happens when it fails to load. No NitroUI types, so the Swift tests can
/// compile it. `TorqBundleProvider` hands NitroUI's callbacks to it.
///
/// The files are the store's relative paths. A launch has one chain: the update `beginLaunch()` picked, then at most one
/// fallback after it fails, then the embedded bundle. NitroUI makes the same two attempts at most, so a second failure
/// only records the failure.
///
/// NitroUI reports a load failure from two places: while the launch starts, and again whenever a scene connects later
/// (a second iPad window, a scene the system discarded and restored). The first is the update's launch, and only a
/// failure inside its health window may fail it (AGENTS.md). The window runs from the first foreground activation of
/// the runtime (`foreground()`), because a background launch (a silent push) starts the runtime long before any scene
/// mounts. Two signals start it, whichever comes first: NitroUI's `notifyForegroundLaunch`, and a scene that became
/// foreground active (the provider observes `UIScene.didActivateNotification`; NitroUI sends nothing in a prewarmed
/// process). A failure before that activation is the launch's own, however late. A failure more than 5 seconds after it
/// is handed to `ignored`, which fails nothing, and the launch ends on the embedded bundle. So is any failure after the
/// store confirmed the running update in this runtime (`confirmed(_:)`), whatever the clock says: the device may have
/// slept, and the clock does not count sleep. A fallback starts its own runtime, so it gets its own window.
@MainActor
final class TorqLaunchChain {
  private let begin: () -> String?
  private let loaded: () -> String?
  private let failed: (String) -> String?
  private let ignored: (String) -> Void
  private let now: () -> TimeInterval
  /// How long after the foreground activation a failure still belongs to the update's launch: the 5-second health window.
  static let healthWindow: TimeInterval = 5
  /// When the running runtime first became foreground active; nil until then.
  private var foregroundAt: TimeInterval?
  /// The store confirmed the running update in this runtime: it ran healthy, so a later failure cannot be its own.
  private var confirmedInRuntime = false
  /// The file this launch is running now; nil when it runs the embedded bundle.
  private(set) var running: String?
  private var runningId: String?
  private var fallbacks = 0

  /// - begin: the store's `beginLaunch()`.
  /// - loaded: the id the store says it loaded, read right after `begin` and after each fallback.
  /// - failed: the store's `loadFailed(id)`: records the failure and answers the next file.
  /// - ignored: the store's `loadIgnored(id)`: a failure after the health window. Fails nothing.
  /// - now: a monotonic clock in seconds; the device's uptime by default.
  init(
    begin: @escaping () -> String?, loaded: @escaping () -> String?, failed: @escaping (String) -> String?,
    ignored: @escaping (String) -> Void = { _ in },
    now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
  ) {
    self.begin = begin
    self.loaded = loaded
    self.failed = failed
    self.ignored = ignored
    self.now = now
  }

  /// Starts a launch (cold start or reload): runs `beginLaunch()` and answers the file to run, or nil for the embedded bundle.
  func resolve() -> String? {
    fallbacks = 0
    foregroundAt = nil
    confirmedInRuntime = false
    running = begin()
    runningId = running == nil ? nil : loaded()
    return running
  }

  /// A scene became foreground active in the running runtime: NitroUI's `notifyForegroundLaunch` (once per runtime
  /// boot) or the provider's scene observer, whichever comes first. The health window starts here; a second call
  /// changes nothing.
  func foreground() {
    if foregroundAt == nil { foregroundAt = now() }
  }

  /// The store confirmed update `id` after JavaScript called `markHealthy`. When it is the one running, every later
  /// failure is ignored. Any other id changes nothing.
  func confirmed(_ id: String?) {
    if let id, id == runningId { confirmedInRuntime = true }
  }

  /// The running update failed to load. Records it and answers the file to try next, or nil for the embedded bundle.
  /// Nil without recording anything when no update is running, so an error in the embedded bundle never fails an update.
  /// More than the health window after the foreground activation, or after the update was confirmed, it fails nothing
  /// either: an error from a later scene is reported, and the embedded bundle runs for the rest of the process.
  func failure() -> String? {
    guard let id = runningId else { return nil }
    if confirmedInRuntime || foregroundAt.map({ now() - $0 >= Self.healthWindow }) == true {
      ignored(id)
      running = nil
      runningId = nil
      return nil
    }
    let next = failed(id)
    fallbacks += 1
    if fallbacks > 1 || next == nil {
      running = nil
      runningId = nil
      return nil
    }
    running = next
    runningId = loaded()
    foregroundAt = nil
    confirmedInRuntime = false
    return next
  }
}
