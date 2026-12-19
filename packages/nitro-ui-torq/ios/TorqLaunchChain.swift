import Foundation

/// Which update file a launch runs, and what happens when it fails to load. No NitroUI types, so the Swift tests can
/// compile it. `TorqBundleProvider` hands NitroUI's callbacks to it.
///
/// The files are the store's relative paths. A launch has one chain: the update `beginLaunch()` picked, then at most one
/// fallback after it fails, then the embedded bundle. NitroUI makes the same two attempts at most, so a second failure
/// only records the failure.
@MainActor
final class TorqLaunchChain {
  private let begin: () -> String?
  private let loaded: () -> String?
  private let failed: (String) -> String?
  /// The file this launch is running now; nil when it runs the embedded bundle.
  private(set) var running: String?
  private var runningId: String?
  private var fallbacks = 0

  /// - begin: the store's `beginLaunch()`.
  /// - loaded: the id the store says it loaded, read right after `begin` and after each fallback.
  /// - failed: the store's `loadFailed(id)`: records the failure and answers the next file.
  init(begin: @escaping () -> String?, loaded: @escaping () -> String?, failed: @escaping (String) -> String?) {
    self.begin = begin
    self.loaded = loaded
    self.failed = failed
  }

  /// Starts a launch (cold start or reload): runs `beginLaunch()` and answers the file to run, or nil for the embedded bundle.
  func resolve() -> String? {
    fallbacks = 0
    running = begin()
    runningId = running == nil ? nil : loaded()
    return running
  }

  /// The running update failed to load. Records it and answers the file to try next, or nil for the embedded bundle.
  /// Nil without recording anything when no update is running, so an error in the embedded bundle never fails an update.
  /// In an uncounted load the store records nothing and answers nil (R9), so the chain ends here and the launch runs the
  /// embedded bundle. The chain asks the store either way: only the store knows whether the load is counted.
  func failure() -> String? {
    guard let id = runningId else { return nil }
    let next = failed(id)
    fallbacks += 1
    if fallbacks > 1 || next == nil {
      running = nil
      runningId = nil
      return nil
    }
    running = next
    runningId = loaded()
    return next
  }
}
