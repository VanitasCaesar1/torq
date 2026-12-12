// Generated from packages/torq-native-core/ios/TorqLaunchRule.swift. Edit it there.
import Foundation

/// When an iOS load counts as an attempt (R9). A pure function, so the shared vectors test it and the test package
/// needs no UIKit.
enum TorqLaunchRule {
  /// A load counts when the system is putting up UI: a scene is connected, or the app is not in the background.
  /// `applicationState` is `active`, `inactive` or `background`. A launch in the background that connects no scene
  /// (a silent push) shows no screen, so it does not count.
  static func counts(scenesConnected: Int, applicationState: String) -> Bool {
    scenesConnected > 0 || applicationState != "background"
  }
}
