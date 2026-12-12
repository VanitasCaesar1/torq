// Generated from packages/torq-native-core/ios/TorqVerify.swift. Edit it there.
import CryptoKit
import Foundation
import Security

/// Signature, hash and bytecode checks. Foundation and CryptoKit only, so tests compile it on its own.
enum TorqVerify {
  static let hermesMagic: [UInt8] = [0xC6, 0x1F, 0xBC, 0x03, 0xC1, 0x03, 0x19, 0x1F]

  static func sha256Hex(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }

  /// Decodes base64url without padding.
  static func base64URLDecode(_ text: String) -> Data? {
    var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
    return Data(base64Encoded: base64)
  }

  /// Checks an IEEE P1363 (r || s) ECDSA P-256 / SHA-256 signature over the exact manifest bytes.
  static func verifySignature(manifest: Data, signature: String, spkiBase64: String) -> Bool {
    guard let raw = base64URLDecode(signature), raw.count == 64,
      let spki = Data(base64Encoded: spkiBase64),
      let key = try? P256.Signing.PublicKey(derRepresentation: spki),
      let parsed = try? P256.Signing.ECDSASignature(rawRepresentation: raw)
    else { return false }
    return key.isValidSignature(parsed, for: manifest)
  }

  /// Parses `"<keyId>:<base64 SPKI DER>"` entries into a map from key id to key.
  static func parsePublicKeys(_ entries: [String]) -> [String: String] {
    var keys: [String: String] = [:]
    for entry in entries {
      let parts = entry.split(separator: ":", maxSplits: 1).map(String.init)
      if parts.count == 2 { keys[parts[0].trimmingCharacters(in: .whitespaces)] = parts[1].trimmingCharacters(in: .whitespaces) }
    }
    return keys
  }

  /// The little-endian Hermes bytecode version at byte 8, or nil when the Hermes magic is missing.
  static func hermesVersion(of bytes: Data) -> UInt32? {
    guard bytes.count >= 12 else { return nil }
    let head = [UInt8](bytes.prefix(12))
    guard Array(head[0..<8]) == hermesMagic else { return nil }
    return UInt32(head[8]) | UInt32(head[9]) << 8 | UInt32(head[10]) << 16 | UInt32(head[11]) << 24
  }

  static func hermesVersion(ofFile url: URL) -> UInt32? {
    guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
    defer { try? handle.close() }
    guard let head = try? handle.read(upToCount: 12) else { return nil }
    return hermesVersion(of: head)
  }

  // MARK: Signed launch answers (protocol v2)

  /// A statement that passed the shape rules: exactly `appId`, `key`, `seq`, `server` and `v: 1`.
  struct ServerStatement: Equatable {
    var appId: String
    var key: String
    var seq: Int64
    var server: String
  }

  enum LaunchCheck: Equatable {
    case ok(answer: String, seq: Int64)
    case rejected(reason: String)
  }

  static let statementPrefix = "torq-server-key-v1\n"
  static let launchPrefix = "torq-launch-v2\n"
  static let maxSeq: Int64 = 2_147_483_647
  /// The 26-byte header of a P-256 SPKI DER, then 0x04 and the 64 bytes of the point.
  private static let p256SpkiPrefix: [UInt8] = [
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48,
    0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04,
  ]

  /// 16 fresh random bytes as 22 base64url characters, or nil when the system gives none.
  static func newLaunchNonce() -> String? {
    var bytes = [UInt8](repeating: 0, count: 16)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { return nil }
    return Data(bytes).base64EncodedString()
      .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  /// A number that is a whole number in `1...maxSeq` and not a JSON boolean.
  private static func wholeNumber(_ value: Any?, in range: ClosedRange<Int64>) -> Int64? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let double = number.doubleValue
    guard double == double.rounded(), double >= Double(range.lowerBound), double <= Double(range.upperBound) else {
      return nil
    }
    return Int64(double)
  }

  private static func isP256Spki(_ base64: String) -> Bool {
    guard base64.range(of: "^[A-Za-z0-9+/]{121}[AQgw]==$", options: .regularExpression) != nil,
      let der = Data(base64Encoded: base64), der.count == 91
    else { return false }
    return Array(der.prefix(p256SpkiPrefix.count)) == p256SpkiPrefix
  }

  /// The statement's text as a `ServerStatement`, or nil when it breaks a rule of "The statement" in protocol-v2.md.
  static func parseStatement(_ text: String) -> ServerStatement? {
    guard let data = text.data(using: .utf8),
      let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      Set(object.keys) == ["appId", "key", "seq", "server", "v"],
      wholeNumber(object["v"], in: 1...1) != nil,
      let appId = object["appId"] as? String, !appId.isEmpty,
      let key = object["key"] as? String, isP256Spki(key),
      let seq = wholeNumber(object["seq"], in: 1...maxSeq),
      let server = object["server"] as? String, !server.isEmpty
    else { return nil }
    return ServerStatement(appId: appId, key: key, seq: seq, server: server)
  }

  /// A P-256 key from base64 SPKI DER. CryptoKit refuses a point that is not on the curve.
  private static func publicKey(spkiBase64: String) -> P256.Signing.PublicKey? {
    guard let spki = Data(base64Encoded: spkiBase64) else { return nil }
    return try? P256.Signing.PublicKey(derRepresentation: spki)
  }

  private static func isValid(signature: String, for message: Data, key: P256.Signing.PublicKey?) -> Bool {
    guard let key, let raw = base64URLDecode(signature), raw.count == 64,
      let parsed = try? P256.Signing.ECDSASignature(rawRepresentation: raw)
    else { return false }
    return key.isValidSignature(parsed, for: message)
  }

  /// `M`: the launch prefix, the status as 3 digits, SHA-256 of the request, and the answer's UTF-8 bytes.
  static func launchSignedBytes(status: Int, requestBytes: Data, answer: String) -> Data {
    var out = Data((launchPrefix + String(format: "%03d", status) + "\n").utf8)
    out.append(contentsOf: SHA256.hash(data: requestBytes))
    out.append(Data(answer.utf8))
    return out
  }

  /// Checks a launch envelope in the device's order: unsigned, bad_statement, old_statement, bad_signature.
  /// `releasePublicKeys` are `"<keyId>:<base64 SPKI DER>"` entries; `statementSeq` is the lowest `seq` still accepted.
  /// The reference is `verifyLaunchEnvelope` in `torq-protocol`.
  static func verifyLaunchEnvelope(
    releasePublicKeys: [String], appId: String, server: String, statementSeq: Int64, status: Int,
    requestBytes: Data, envelopeText: String
  ) -> LaunchCheck {
    guard let data = envelopeText.data(using: .utf8),
      let envelope = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let answer = envelope["answer"] as? String, let sig = envelope["sig"] as? String,
      let statement = envelope["statement"] as? String, let statementSig = envelope["statementSig"] as? String
    else { return .rejected(reason: "unsigned") }

    let bad = LaunchCheck.rejected(reason: "bad_statement")
    guard let dot = statementSig.firstIndex(of: ".") else { return bad }
    let keyId = String(statementSig[..<dot])
    guard let releaseKey = publicKey(spkiBase64: parsePublicKeys(releasePublicKeys)[keyId] ?? ""),
      isValid(
        signature: String(statementSig[statementSig.index(after: dot)...]),
        for: Data((statementPrefix + statement).utf8), key: releaseKey),
      let parsed = parseStatement(statement), parsed.appId == appId,
      parsed.server == server.replacingOccurrences(of: "/+$", with: "", options: .regularExpression),
      let serverKey = publicKey(spkiBase64: parsed.key)
    else { return bad }

    if parsed.seq < statementSeq { return .rejected(reason: "old_statement") }

    let signed = launchSignedBytes(status: status, requestBytes: requestBytes, answer: answer)
    guard isValid(signature: sig, for: signed, key: serverKey) else { return .rejected(reason: "bad_signature") }
    return .ok(answer: answer, seq: parsed.seq)
  }
}
