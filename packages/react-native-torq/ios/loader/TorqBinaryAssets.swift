import CryptoKit
import Foundation

/// `TorqEnvironment.binaryHas` for React Native on iOS (update-assets.md, section 6, "Binary check"): whether the
/// `.app` holds `<key>` with this content. Native code hashes the file at `<Bundle.main.bundlePath>/<key>`, and a
/// missing file is not held.
///
/// React Native's bundle phase runs the bundle command with `--assets-dest` set to the app's resources folder, and the
/// command copies each source file byte for byte, so the hash of the file in the `.app` is the hash of the file the CLI
/// listed. An app with `RCTUseAssetCatalog` compiles `png`, `jpg` and `jpeg` into `RNAssets.bundle`: those entries are
/// not files at their keys, so they count as not held.
///
/// Each answer is kept in memory for the process, so a file is hashed once.
enum TorqBinaryAssets {
  private static let lock = NSLock()
  /// Key to the SHA-256 of the file at it, or "" when there is no such file.
  private static var known: [String: String] = [:]

  /// Whether the file at `key` has this content. Safe to call from any thread, and called off the store queue.
  static func holds(key: String, sha256: String) -> Bool {
    lock.lock()
    let cached = known[key]
    lock.unlock()
    let actual = cached ?? hashAndKeep(key)
    return actual == sha256
  }

  private static func hashAndKeep(_ key: String) -> String {
    let hash = hashOfFile(key)
    lock.lock()
    known[key] = hash
    lock.unlock()
    return hash
  }

  private static func hashOfFile(_ key: String) -> String {
    // A key follows the asset list's key rule, so it has no `..` part; the check keeps a bad list inside the `.app`.
    guard !key.hasPrefix("/"), !key.split(separator: "/").contains("..") else { return "" }
    let url = URL(fileURLWithPath: Bundle.main.bundlePath).appendingPathComponent(key)
    var isDirectory: ObjCBool = false
    guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory), !isDirectory.boolValue,
      let handle = try? FileHandle(forReadingFrom: url)
    else { return "" }
    defer { try? handle.close() }
    var hasher = SHA256()
    while let piece = try? handle.read(upToCount: 1 << 20), !piece.isEmpty { hasher.update(data: piece) }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }
}
