import CryptoKit
import Foundation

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
}
