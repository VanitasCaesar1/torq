import Foundation

/// Tells JavaScript when a load that began without a screen gets one (R9). No NitroUI, UIKit or Nitro types, so the Swift
/// tests can compile it. Every NitroUI load starts uncounted: its JavaScript runs inside `didFinishLaunching`, before any
/// scene exists. NitroUI calls `foreground()` once per runtime boot, only when a window scene is `foregroundActive`, so a
/// launch that no screen shows (a silent push) is never counted and never fails an update.
@MainActor
final class TorqCountedLaunch {
  private let countLaunch: () -> Bool
  private let isCounted: () -> Bool
  private let log: (String) -> Void
  private var callback: (() -> Void)?

  /// - countLaunch: the store's `countLaunch()`: true when this call made the load counted.
  /// - isCounted: whether the store's load is counted now (`launchRan && counted`).
  init(countLaunch: @escaping () -> Bool, isCounted: @escaping () -> Bool, log: @escaping (String) -> Void) {
    self.countLaunch = countLaunch
    self.isCounted = isCounted
    self.log = log
  }

  /// A load begins, uncounted. The callback belongs to the runtime this load replaces, so it is dropped: the new
  /// JavaScript registers its own.
  func began() {
    callback = nil
    log("torq: load counted=false")
  }

  /// A scene is in the foreground. Counts the load and, only when that call made it counted, runs the callback.
  func foreground() {
    guard countLaunch() else { return }
    log("torq: load counted=true reason=foreground")
    callback?()
  }

  /// Keeps one callback. Calls it at once when this load is already counted.
  func setCallback(_ callback: @escaping () -> Void) {
    self.callback = callback
    if isCounted() { callback() }
  }
}
