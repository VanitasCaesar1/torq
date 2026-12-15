import Foundation
import React

/// Torq's fatal handlers (R10). In Release a fatal JavaScript error reaches `RCTFatal` (an `NSError`) or
/// `RCTFatalException` (an `NSException`), and a bundle that fails to load reaches `RCTFatal` too. Torq's handler takes
/// the first case that applies:
///
/// 1. JavaScript already reported it and the failure was saved (`failureSaved`). The update is rolled back and a reload
///    is on its way, so there is nothing more to do. A failure that is in `failed` in memory only, because the save
///    failed, does not count: no reload is coming, so the error goes on to case 3.
/// 2. The load is counted and the loaded update is the unconfirmed `current`, so its window has not passed: fail it
///    (`load_error` when React Native posted a load failure for this load, else `js_error`) and, once the failure is
///    saved, reload into the previous bundle on the next turn of the main queue. When the save fails a reload would
///    load the same update again, so Torq logs it, does not reload, and goes on to case 3.
/// 3. Otherwise pass the error to the handlers that were set before Torq's, as if Torq were not there. Torq's are
///    taken out for that call and put back after it, for a handler that only records the error and returns. An
///    uncounted load always ends here (R9).
///
/// Credit: expo-updates' `ErrorRecovery.swift` (MIT) saves and chains the previous handlers the same way.
enum TorqFatal {
  private static var previousError: RCTFatalHandler?
  private static var previousException: RCTFatalExceptionHandler?
  private static var installed = false

  /// Installs both handlers, once per process. Runs on the store queue.
  static func install() {
    if installed { return }
    installed = true
    previousError = RCTGetFatalHandler()
    previousException = RCTGetFatalExceptionHandler()
    RCTSetFatalHandler { error in
      if respond() { return }
      passOn { RCTFatal(error) }
    }
    RCTSetFatalExceptionHandler { exception in
      if respond() { return }
      passOn { RCTFatalException(exception) }
    }
  }

  /// Cases 1 and 2. True when Torq dealt with the error.
  private static func respond() -> Bool {
    Torq.onStore {
      guard let store = Torq.store else { return false }
      let action = TorqFatalAction.decide(store: store, loadFailureSeen: Torq.loadFailureSeen)
      switch action {
      case .swallow:
        return true
      case .handOn:
        return false
      case .rollBack(let reason):
        if store.reportFailure(reason: reason) {
          Torq.reloadSoon(reason: "Torq rollback")
          return true
        }
      }
      Torq.note("rollback not saved; not reloading")
      return false
    }
  }

  /// Case 3: calls `RCTFatal` or `RCTFatalException` with the earlier handlers in place (none: React Native's own
  /// default, which raises), then puts Torq's back if it returns.
  private static func passOn(_ call: () -> Void) {
    let error = RCTGetFatalHandler()
    let exception = RCTGetFatalExceptionHandler()
    RCTSetFatalHandler(previousError)
    RCTSetFatalExceptionHandler(previousException)
    call()
    RCTSetFatalHandler(error)
    RCTSetFatalExceptionHandler(exception)
  }
}
