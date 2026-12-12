// Generated from packages/torq-native-core/ios/TorqBinary.swift. Edit it there.
import Foundation

/// `torq-binary.json`: who this binary is, written into the build. Foundation only, so tests compile it on its own.
struct TorqBinary: Equatable {
  var framework: String
  var platform: String
  var frameworkId: String
  var engine: String

  /// Returns nil unless `v` is 1, `framework` is `react-native`, `platform` is the given platform, `frameworkId` is 64
  /// lowercase hex characters and `engine` is a non-empty string. The device does not read `sources` or `writer`.
  static func parse(_ data: Data, platform: String) -> TorqBinary? {
    guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let version = object["v"] as? NSNumber, isOne(version),
      object["framework"] as? String == "react-native",
      let filePlatform = object["platform"] as? String, filePlatform == platform,
      let frameworkId = object["frameworkId"] as? String,
      frameworkId.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil,
      let engine = object["engine"] as? String, !engine.isEmpty
    else { return nil }
    return TorqBinary(framework: "react-native", platform: filePlatform, frameworkId: frameworkId, engine: engine)
  }

  /// A JSON number equal to 1, and not `true`.
  private static func isOne(_ number: NSNumber) -> Bool {
    CFGetTypeID(number) != CFBooleanGetTypeID() && number.doubleValue == 1
  }
}
