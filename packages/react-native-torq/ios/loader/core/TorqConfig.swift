// Generated from packages/torq-native-core/ios/TorqConfig.swift. Edit it there.
import Foundation

/// The config block `torq deploy` prints into `Info.plist`. It is part of the signed binary.
struct TorqConfig {
  var server: String
  var appId: String
  var channel: String
  var platform: String
  var binaryVersion: String
  /// Entries of the form `"<keyId>:<base64 SPKI DER>"`.
  var publicKeys: [String]
  /// `SignedAnswers`: the binary acts only on launch answers its server signed. Off when the key is missing.
  var signedAnswers: Bool = false
  /// `MinStatementSeq`: the oldest server key statement a fresh install accepts.
  var minStatementSeq: Int64 = 0

  /// Reads the `Torq` dictionary (`Server`, `AppId`, `Channel`, `PublicKeys`, and optionally `SignedAnswers` and
  /// `MinStatementSeq`) from the bundle's `Info.plist`.
  static func load(bundle: Bundle = .main) -> TorqConfig? {
    guard let dictionary = bundle.object(forInfoDictionaryKey: "Torq") as? [String: Any],
      let server = dictionary["Server"] as? String,
      let appId = dictionary["AppId"] as? String,
      let channel = dictionary["Channel"] as? String
    else { return nil }
    let keys = (dictionary["PublicKeys"] as? [String]) ?? []
    let short = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
    let build = bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""
    // The server's "binary version": CFBundleShortVersionString/CFBundleVersion.
    return TorqConfig(
      server: server, appId: appId, channel: channel, platform: "ios",
      binaryVersion: String("\(short)/\(build)".prefix(64)), publicKeys: keys,
      signedAnswers: (dictionary["SignedAnswers"] as? Bool) ?? false,
      minStatementSeq: (dictionary["MinStatementSeq"] as? NSNumber)?.int64Value ?? 0)
  }

  /// `CFBundleShortVersionString/CFBundleVersion/<executable modification time in seconds>`.
  /// The file time tells a new binary apart when it reuses a build number.
  static func binaryKey(bundle: Bundle = .main) -> String {
    let short = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
    let build = bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""
    var seconds = 0
    if let executable = bundle.executableURL,
      let date = try? executable.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate
    {
      seconds = Int(date.timeIntervalSince1970)
    }
    return "\(short)/\(build)/\(seconds)"
  }
}
