// Generated from packages/torq-native-core/ios/TorqLaunchRule.swift. Edit it there.
import Foundation

/// When an iOS load counts as an attempt (R9). A pure function, so the shared vectors test it and the test package
/// needs no UIKit.
enum TorqLaunchRule {
  /// A load counts when the system is putting up UI: a connected scene is in the foreground (`foregroundInactive` or
  /// `foregroundActive`), or the app is not in the background. `foregroundScenes` counts those scenes, and
  /// `applicationState` is `active`, `inactive` or `background`. A launch in the background shows no screen, so it
  /// does not count, even when iOS connects a scene for it: a silent push can connect one that stays `unattached` or
  /// moves to the background. A cold start from the icon also loads with its scene still `unattached`; that load is
  /// counted when the scene comes to the foreground.
  static func counts(foregroundScenes: Int, applicationState: String) -> Bool {
    foregroundScenes > 0 || applicationState != "background"
  }
}

/// What the iOS fatal handler does with an error (R10), decided from the store's state. A pure function, so the test
/// package covers it without React or UIKit. `TorqFatal` in react-native-torq acts on the answer.
enum TorqFatalAction: Equatable {
  /// Case 1: JavaScript already reported it and the failure was saved, so a reload is on its way. Do nothing more.
  case swallow
  /// Case 2: fail the loaded update with this reason. If the failure is saved, reload; if not, hand the error on.
  case rollBack(reason: String)
  /// Case 3: pass the error to the handlers set before Torq's.
  case handOn

  /// - Parameters:
  ///   - loaded: the id native loaded in this process; nil for the embedded bundle.
  ///   - failureSaved: the id of the loaded update whose failure reached `state.json` in this process. A failure that
  ///     is in `failed` in memory only, because the save failed, leaves this nil, so no reload is coming. Any
  ///     `markFailed(loaded)` also moves `current` off `loaded`, so case 2 cannot be reached again after it.
  ///   - counted: whether this load counts as an attempt (R9).
  ///   - currentId: the id of `state.current`, and `currentConfirmed` whether it passed its window.
  ///   - loadFailureSeen: React Native posted a load failure for this load.
  static func decide(
    loaded: String?, failureSaved: String?, counted: Bool, currentId: String?, currentConfirmed: Bool,
    loadFailureSeen: Bool
  ) -> TorqFatalAction {
    guard let loaded else { return .handOn }
    if failureSaved == loaded { return .swallow }
    guard counted, let currentId, currentId == loaded, !currentConfirmed else { return .handOn }
    return .rollBack(reason: loadFailureSeen ? "load_error" : "js_error")
  }

  /// The same decision, reading the store's fields. `TorqFatal` and the tests both call this, so the mapping from
  /// store to inputs is covered too.
  static func decide(store: TorqStore, loadFailureSeen: Bool) -> TorqFatalAction {
    decide(
      loaded: store.loaded, failureSaved: store.failureSaved, counted: store.counted,
      currentId: store.state.current?.id, currentConfirmed: store.state.current?.confirmed ?? false,
      loadFailureSeen: loadFailureSeen)
  }
}
