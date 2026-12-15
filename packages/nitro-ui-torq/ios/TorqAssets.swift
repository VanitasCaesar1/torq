// Generated from packages/torq-native-core/ios/TorqAssets.swift. Edit it there.
import CryptoKit
import Foundation

// The download half of update assets (docs/designs/update-assets.md, section 4, "The download, before the bundle").
// The one-file download, with a temporary file, a running hash and a rename into the asset store, follows the shape of
// expo-updates' FileDownloader.swift (MIT, https://github.com/expo/expo). No code is copied from it.

/// One GET, as `TorqEnvironment.fetchObject` gives it.
struct TorqFetched {
  let status: Int
  /// The next piece of the body, or nil at its end. Throws on a connection failure. Read only when status is 200.
  let next: () throws -> Data?
  let close: () -> Void
}

/// One entry of an asset list.
struct TorqAssetEntry: Equatable {
  var key: String
  var sha256: String
  var size: Int64
  /// `update` or `binary`.
  var from: String

  /// The name in the asset store: the content hash and the key's extension, lowercased.
  var fileName: String { "\(sha256).\(TorqAssets.fileExtension(of: key))" }
  var isShipped: Bool { from == "update" }
}

/// An asset list that follows section 1's rules, with the keys in order.
struct TorqAssetList: Equatable {
  var files: [TorqAssetEntry]
}

enum TorqAssets {
  static let maxListBytes = 2 * 1024 * 1024
  static let maxEntries = 10_000
  static let maxFileBytes: Int64 = 25 * 1024 * 1024
  static let maxShippedBytes: Int64 = 100 * 1024 * 1024
  private static let maxSafeInteger = 9_007_199_254_740_991.0

  /// Process-wide: one `fetch` at a time, whatever JavaScript runtime calls it.
  private static let lock = NSLock()

  // MARK: The list

  /// The key rule of section 1. `\A` and `\z` anchor the whole text, so a trailing newline does not pass.
  private static let keyRule = try! NSRegularExpression(
    pattern:
      #"\A(?!main\.hbc\z)(?:[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*/)*[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*\.[A-Za-z0-9]{1,8}\z"#)

  static func isHex64(_ text: String) -> Bool {
    text.utf8.count == 64 && text.utf8.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }
  }

  static func isValidKey(_ key: String) -> Bool {
    guard key.utf16.count <= 200 else { return false }
    return keyRule.firstMatch(in: key, range: NSRange(location: 0, length: key.utf16.count)) != nil
  }

  /// The part of the key after its last dot, lowercased. A valid key always has one.
  static func fileExtension(of key: String) -> String {
    guard let dot = key.lastIndex(of: ".") else { return "" }
    return key[key.index(after: dot)...].lowercased()
  }

  /// A whole number JSON gave, within JavaScript's safe integers. Text, booleans and fractions are nil.
  private static func integer(_ value: Any?) -> Int64? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let double = number.doubleValue
    guard double == double.rounded(.towardZero), abs(double) <= maxSafeInteger else { return nil }
    return Int64(double)
  }

  /// Parses a list with every rule of section 1 except the server's refusal of other top-level keys: a device ignores
  /// them, so a later release can add one. Nil when any rule fails.
  static func parseList(_ data: Data) -> TorqAssetList? {
    guard data.count <= maxListBytes,
      let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      integer(object["v"]) == 1,
      let raw = object["files"] as? [Any], !raw.isEmpty, raw.count <= maxEntries
    else { return nil }
    var entries: [TorqAssetEntry] = []
    for item in raw {
      guard let fields = item as? [String: Any], fields.count == 4,
        let key = fields["key"] as? String, let sha256 = fields["sha256"] as? String,
        fields["size"] != nil, let from = fields["from"] as? String
      else { return nil }
      // Order of the rules: key, then sha256, then size, then from. Each failure is the same answer here.
      guard isValidKey(key), isHex64(sha256), let size = integer(fields["size"]), size > 0,
        from == "update" || from == "binary"
      else { return nil }
      entries.append(TorqAssetEntry(key: key, sha256: sha256, size: size, from: from))
    }
    for index in entries.indices.dropFirst() {
      // Keys are ASCII here, so byte order is JavaScript's string order.
      guard entries[index - 1].key.utf8.lexicographicallyPrecedes(entries[index].key.utf8) else { return nil }
    }
    var sizes: [String: Int64] = [:]
    var shipped: [String: Int64] = [:]
    for entry in entries {
      if let known = sizes[entry.sha256], known != entry.size { return nil }
      sizes[entry.sha256] = entry.size
      if entry.isShipped {
        if entry.size > maxFileBytes { return nil }
        shipped[entry.sha256] = entry.size
      }
    }
    guard shipped.values.reduce(0, +) <= maxShippedBytes else { return nil }
    return TorqAssetList(files: entries)
  }

  /// Reads a stored list and checks its bytes against the hash it is named by, then its rules.
  static func readList(at url: URL, sha256: String) -> TorqAssetList? {
    guard let data = try? Data(contentsOf: url), hex(SHA256.hash(data: data)) == sha256 else { return nil }
    return parseList(data)
  }

  private static func hex<D: Sequence>(_ digest: D) -> String where D.Element == UInt8 {
    digest.map { String(format: "%02x", $0) }.joined()
  }

  // MARK: Fetching, one file

  enum Downloaded: Equatable {
    case stored, hash, missing, server, network, storage
  }

  /// GETs `url` into `destination` through a temporary file in the same folder. The file is renamed into place only
  /// when its size and SHA-256 match; a mismatch is tried once more, and a second one is `hash`.
  static func download(
    _ env: TorqEnvironment, url: URL, sha256: String, size: Int64, to destination: URL
  ) -> Downloaded {
    let folder = destination.deletingLastPathComponent()
    do { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) } catch {
      return .storage
    }
    var attempt = 0
    while true {
      attempt += 1
      let result = downloadOnce(env, url: url, sha256: sha256, size: size, to: destination, folder: folder)
      if result == .hash && attempt < 2 { continue }
      return result
    }
  }

  private static func downloadOnce(
    _ env: TorqEnvironment, url: URL, sha256: String, size: Int64, to destination: URL, folder: URL
  ) -> Downloaded {
    let fetched: TorqFetched
    do { fetched = try env.fetchObject(url) } catch { return .network }
    defer { fetched.close() }
    if fetched.status == 404 { return .missing }
    guard fetched.status == 200 else { return .server }

    let temporary = folder.appendingPathComponent(".tmp-\(UUID().uuidString.lowercased())")
    guard FileManager.default.createFile(atPath: temporary.path, contents: nil),
      let handle = try? FileHandle(forWritingTo: temporary)
    else { return .storage }
    var finished = false
    defer {
      try? handle.close()
      if !finished { try? FileManager.default.removeItem(at: temporary) }
    }
    var hasher = SHA256()
    var total: Int64 = 0
    while true {
      let piece: Data?
      do { piece = try fetched.next() } catch { return .network }
      guard let piece else { break }
      total += Int64(piece.count)
      // More bytes than the list says is a mismatch; stop reading.
      if total > size { return .hash }
      hasher.update(data: piece)
      do { try handle.write(contentsOf: piece) } catch { return .storage }
    }
    guard total == size, hex(hasher.finalize()) == sha256 else { return .hash }
    do { try handle.synchronize() } catch { return .storage }
    guard rename(temporary.path, destination.path) == 0 else { return .storage }
    finished = true
    setModificationTime(destination, env.nowMs())
    return .stored
  }

  static func setModificationTime(_ url: URL, _ nowMs: Int64) {
    try? FileManager.default.setAttributes(
      [.modificationDate: Date(timeIntervalSince1970: Double(nowMs) / 1000)], ofItemAtPath: url.path)
  }

  // MARK: The entry point

  /// Runs `body` on the store's thread and returns its result. `env.onStoreThread` runs the block before it returns.
  private static func onStore<T>(_ store: TorqStore, _ body: () -> T) -> T {
    var result: T?
    store.env.onStoreThread { result = body() }
    return result!
  }

  /// `fetchAssets`: checks the offer, downloads the manifest's asset list and decides, for each entry, whether the
  /// binary or the asset store holds it. Answers `''` or one of `hash`, `missing`, `server`, `network`, `storage`,
  /// `invalid`, `signature`, `incompatible`, `failed_before`. It blocks its caller, and one call runs at a time.
  /// The steps that touch the store run inside `env.onStoreThread`; the rest run on the caller's thread.
  ///
  /// This slice downloads the list only. A shipped file that is neither in the binary nor in the asset store is
  /// `incompatible` until files download (UA PR 4).
  static func fetch(store: TorqStore, manifest: String, signature: String, frameworkId: String) -> String {
    lock.lock()
    defer { lock.unlock() }
    let answer = fetchLocked(store: store, manifest: manifest, signature: signature, frameworkId: frameworkId)
    // Any answer but `''` empties `fetching`; `''` keeps the names for `stageUpdate`.
    if answer != "" { onStore(store) { store.endFetching() } }
    return answer
  }

  private static func fetchLocked(store: TorqStore, manifest: String, signature: String, frameworkId: String)
    -> String
  {
    let env = store.env
    // Steps 1 and 2 (the bookkeeping).
    let start = onStore(store) {
      store.beginAssetFetch(manifest: manifest, signature: signature, frameworkId: frameworkId)
    }
    let parsed: ParsedManifest
    let list: TorqAssetRef
    switch start {
    case .answer(let text): return text
    case .fetch(let offer, let ref): (parsed, list) = (offer, ref)
    }

    // Step 2: the list.
    let listFile = store.assetsDirectory.appendingPathComponent("\(list.sha256).json")
    var assets = readList(at: listFile, sha256: list.sha256)
    if assets == nil {
      // A stored list that does not match its name is replaced.
      try? FileManager.default.removeItem(at: listFile)
      let base = env.config.server.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
      guard let url = URL(string: "\(base)/v1/bundles/\(list.sha256)") else { return "network" }
      switch download(env, url: url, sha256: list.sha256, size: Int64(list.size), to: listFile) {
      case .stored: break
      case .hash: return onStore(store) { store.rejectHash(parsed.id) }
      case .missing: return onStore(store) { store.rejectMissing(parsed.id) }
      case .server: return "server"
      case .network: return "network"
      case .storage: return "storage"
      }
      assets = readList(at: listFile, sha256: list.sha256)
    }
    guard let assets else { return onStore(store) { store.fail(manifest, "invalid") } }

    // Step 3: what the binary holds, off the store's thread.
    let held = assets.files.map { env.binaryHas($0.key, $0.sha256) }

    // Step 4: on the store's thread.
    return onStore(store) {
      var needed = false
      for (entry, inBinary) in zip(assets.files, held) where !inBinary {
        if !entry.isShipped { return store.fail(manifest, "incompatible") }
        store.noteFetching(entry.fileName)
        let file = store.assetsDirectory.appendingPathComponent(entry.fileName)
        if FileManager.default.fileExists(atPath: file.path) {
          setModificationTime(file, env.nowMs())
        } else {
          needed = true
        }
      }
      // A needed file would be downloaded here (UA PR 4). Until then nothing can supply it.
      if needed { return store.fail(manifest, "incompatible") }
      return ""
    }
  }

  // MARK: The network

  /// One shared session: 30 seconds without data, 600 seconds for the whole object, four connections to a host.
  private static let session: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.timeoutIntervalForRequest = 30
    configuration.timeoutIntervalForResource = 600
    configuration.httpMaximumConnectionsPerHost = 4
    configuration.urlCache = nil
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    return URLSession(configuration: configuration)
  }()

  /// `TorqEnvironment.fetchObject`'s default. It blocks until the response head arrives, then hands the body out in
  /// pieces through a bounded buffer: a reader that falls behind suspends the transfer.
  static func httpFetch(_ url: URL) throws -> TorqFetched {
    let stream = TorqBodyStream()
    let task = session.dataTask(with: URLRequest(url: url))
    task.delegate = stream
    stream.task = task
    task.resume()
    let status = try stream.waitForStatus()
    return TorqFetched(status: status, next: { try stream.next() }, close: { stream.cancel() })
  }
}

/// Feeds a data task's body to a blocking reader.
private final class TorqBodyStream: NSObject, URLSessionDataDelegate {
  /// Suspend the transfer past this many unread bytes, and resume below half of it.
  private static let highWater = 512 * 1024

  var task: URLSessionDataTask?
  private let condition = NSCondition()
  private var status: Int?
  private var pieces: [Data] = []
  private var buffered = 0
  private var suspended = false
  private var done = false
  private var failure: Error?

  func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    condition.lock()
    status = (response as? HTTPURLResponse)?.statusCode ?? 0
    condition.broadcast()
    condition.unlock()
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    condition.lock()
    pieces.append(data)
    buffered += data.count
    if buffered > Self.highWater && !suspended {
      suspended = true
      dataTask.suspend()
    }
    condition.broadcast()
    condition.unlock()
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    condition.lock()
    done = true
    failure = error
    condition.broadcast()
    condition.unlock()
  }

  func waitForStatus() throws -> Int {
    condition.lock()
    defer { condition.unlock() }
    while status == nil && !done { condition.wait() }
    if let status { return status }
    throw failure ?? URLError(.badServerResponse)
  }

  func next() throws -> Data? {
    condition.lock()
    defer { condition.unlock() }
    while pieces.isEmpty && !done { condition.wait() }
    if !pieces.isEmpty {
      let piece = pieces.removeFirst()
      buffered -= piece.count
      if suspended && buffered < Self.highWater / 2 {
        suspended = false
        task?.resume()
      }
      return piece
    }
    if let failure { throw failure }
    return nil
  }

  func cancel() { task?.cancel() }
}
