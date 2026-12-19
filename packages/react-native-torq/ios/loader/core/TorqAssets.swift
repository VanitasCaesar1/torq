// Generated from packages/torq-native-core/ios/TorqAssets.swift. Edit it there.
import CryptoKit
import Foundation

// The download half of update assets (docs/designs/update-assets.md, section 4, "The download, before the bundle").
// The one-file download, with a temporary file, a running hash and a rename into the asset store, follows the shape of
// expo-updates' FileDownloader.swift (MIT, https://github.com/expo/expo). No code is copied from it.

/// One GET, as `TorqEnvironment.fetchObject` gives it, or one request, as `TorqEnvironment.fetchRequest` gives it.
struct TorqFetched {
  let status: Int
  /// The next piece of the body, or nil at its end. Throws on a connection failure, and `TorqFetchError.timeout` when a
  /// request's deadline passed. A `fetchObject` body is read only when status is 200; a `fetchRequest` body is readable
  /// for every status.
  let next: () throws -> Data?
  let close: () -> Void
}

/// A request for `TorqEnvironment.fetchRequest`.
struct TorqRequest {
  var url: URL
  var method: String = "GET"
  var body: Data? = nil
  var contentType: String? = nil
  /// Milliseconds from the start of the request to the end of its body. Native code cancels the request at the deadline.
  var deadlineMs: Int
}

enum TorqFetchError: Error, Equatable {
  /// The deadline of a `TorqRequest` passed.
  case timeout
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

/// A file to download: its content hash and size, and the asset store names that hold the bytes, one per extension.
struct TorqAssetDownload: Equatable {
  var sha256: String
  var size: Int64
  var names: [String]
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
      #"\A(?!main\.hbc\z)(?:(?!\.\.?/)[A-Za-z0-9_.@+=\[\]-]+/)*[A-Za-z0-9_.@+=\[\]-]*\.[A-Za-z0-9]{1,8}\z"#)

  static func isHex64(_ text: String) -> Bool {
    text.utf8.count == 64 && text.utf8.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }
  }

  static func isValidKey(_ key: String) -> Bool {
    guard key.utf16.count <= 512 else { return false }
    return keyRule.firstMatch(in: key, range: NSRange(location: 0, length: key.utf16.count)) != nil
  }

  /// The part of the key after its last dot, lowercased. A valid key always has one.
  static func fileExtension(of key: String) -> String {
    guard let dot = key.lastIndex(of: ".") else { return "" }
    return key[key.index(after: dot)...].lowercased()
  }

  /// A name in the asset store: a content hash and an extension, as `TorqAssetEntry.fileName` builds it.
  static func isStoreName(_ name: String) -> Bool {
    name.range(of: #"\A[0-9a-f]{64}\.[a-z0-9]{1,8}\z"#, options: .regularExpression) != nil
  }

  /// The font a `fonts/<name>.<ext>` key names, or nil for any other key.
  static func fontName(ofKey key: String) -> String? {
    guard key.hasPrefix("fonts/") else { return nil }
    let file = key.dropFirst("fonts/".count)
    guard !file.contains("/"), let dot = file.lastIndex(of: "."), dot != file.startIndex else { return nil }
    return String(file[..<dot])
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
    let temporary: URL
    switch downloadToTemporary(fetched, size: size, sha256: sha256, folder: folder) {
    case .failure(let reason): return reason
    case .file(let file): temporary = file
    }
    guard rename(temporary.path, destination.path) == 0 else {
      try? FileManager.default.removeItem(at: temporary)
      return .storage
    }
    setModificationTime(destination, env.nowMs())
    return .stored
  }

  enum Temporary: Equatable {
    /// A file in the folder whose size and SHA-256 match.
    case file(URL)
    /// `hash`, `network` or `storage`. No file is left.
    case failure(Downloaded)
  }

  /// Streams `fetched`'s body into `.tmp-<uuid>` in `folder`, hashing as it goes. It stops reading at the first byte past
  /// `size`, so at most `size` bytes are ever written (counted after gzip is undone, which is what `next` hands out).
  /// A mismatch is `hash`, a read error (a timeout too) `network`, a write error `storage`; the file is deleted on every
  /// failure, and the caller owns it on success.
  static func downloadToTemporary(_ fetched: TorqFetched, size: Int64, sha256: String, folder: URL) -> Temporary {
    let temporary = folder.appendingPathComponent(".tmp-\(UUID().uuidString.lowercased())")
    guard FileManager.default.createFile(atPath: temporary.path, contents: nil),
      let handle = try? FileHandle(forWritingTo: temporary)
    else { return .failure(.storage) }
    var finished = false
    defer {
      try? handle.close()
      if !finished { try? FileManager.default.removeItem(at: temporary) }
    }
    var hasher = SHA256()
    var total: Int64 = 0
    while true {
      let piece: Data?
      do { piece = try fetched.next() } catch { return .failure(.network) }
      guard let piece else { break }
      total += Int64(piece.count)
      // More bytes than the signed size is a mismatch; stop reading.
      if total > size { return .failure(.hash) }
      hasher.update(data: piece)
      do { try handle.write(contentsOf: piece) } catch { return .failure(.storage) }
    }
    guard total == size, hex(hasher.finalize()) == sha256 else { return .failure(.hash) }
    do { try handle.synchronize() } catch { return .failure(.storage) }
    finished = true
    return .file(temporary)
  }

  enum Capped: Equatable {
    case body(Data)
    /// The body has more than `maxBytes` bytes after decoding. Reading stopped at the first byte past the cap.
    case tooLarge
  }

  /// Reads `fetched` to its end, or stops with `tooLarge` once the total passes `maxBytes`. Throws what `next` throws.
  static func readCapped(_ fetched: TorqFetched, maxBytes: Int) throws -> Capped {
    var body = Data()
    while let piece = try fetched.next() {
      if body.count + piece.count > maxBytes { return .tooLarge }
      body.append(piece)
    }
    return .body(body)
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

  /// Free space the device keeps after the downloads: 20 MiB.
  static let storageMargin: Int64 = 20 * 1024 * 1024
  /// Downloads running at once.
  static let concurrentDownloads = 4

  /// Bytes free on the volume that holds `directory`, as the system counts space the app may use. A folder that does
  /// not exist yet is measured through its nearest folder that does. When the system gives no number this answers the
  /// largest one, so a write that then fails is `storage` on its own.
  static func freeBytes(in directory: URL) -> Int64 {
    var url = directory
    while !FileManager.default.fileExists(atPath: url.path), url.path != "/" { url = url.deletingLastPathComponent() }
    if let values = try? url.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]),
      let free = values.volumeAvailableCapacityForImportantUsage
    {
      return free
    }
    if let attributes = try? FileManager.default.attributesOfFileSystem(forPath: url.path),
      let free = (attributes[.systemFreeSize] as? NSNumber)?.int64Value
    {
      return free
    }
    return Int64.max
  }

  /// The first download that stops the step sets it; its reason is the step's answer.
  private final class StopFlag {
    private let lock = NSLock()
    private var stopped: String?
    var reason: String? {
      lock.lock()
      defer { lock.unlock() }
      return stopped
    }
    func stop(_ reason: String) {
      lock.lock()
      defer { lock.unlock() }
      if stopped == nil { stopped = reason }
    }
  }

  /// `fetchAssets`: checks the offer, downloads the manifest's asset list and every file the binary and the asset store
  /// lack, four at a time. Answers `''` or one of `hash`, `missing`, `server`, `network`, `storage`, `invalid`,
  /// `signature`, `incompatible`, `failed_before`. It blocks its caller, and one call runs at a time. The steps that
  /// touch the store run inside `env.onStoreThread`; the rest run on the caller's thread.
  static func fetch(store: TorqStore, manifest: String, signature: String, frameworkId: String) -> String {
    lock.lock()
    defer { lock.unlock() }
    let answer = fetchLocked(store: store, manifest: manifest, signature: signature, frameworkId: frameworkId)
    // Any answer but `''` empties `fetching`; `''` keeps the names for `stageUpdate`.
    if answer != "" { onStore(store) { store.endFetching() } }
    return answer
  }

  private static func serverBase(_ env: TorqEnvironment) -> String {
    env.config.server.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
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
      guard let url = URL(string: "\(serverBase(env))/v1/bundles/\(list.sha256)") else { return "network" }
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

    // Step 4: on the store's thread, which files are needed.
    let plan = onStore(store) { store.planAssetDownloads(manifest: manifest, list: assets, held: held) }
    let needed: [TorqAssetDownload]
    switch plan {
    case .answer(let text): return text
    case .download(let files): needed = files
    }
    if needed.isEmpty { return "" }

    // Step 5: room for the files, and 20 MiB to spare.
    let bytes = needed.reduce(Int64(0)) { $0 + $1.size }
    let free = env.freeBytes?() ?? freeBytes(in: env.directory)
    if free < bytes + storageMargin { return "storage" }

    // Step 6: off the store's thread, four at a time.
    let base = serverBase(env)
    let flag = StopFlag()
    let queue = OperationQueue()
    queue.maxConcurrentOperationCount = concurrentDownloads
    queue.qualityOfService = .utility
    for file in needed {
      queue.addOperation {
        // No new download starts once one has stopped the step; those in flight finish.
        if flag.reason != nil { return }
        guard let url = URL(string: "\(base)/v1/bundles/\(file.sha256)") else { return flag.stop("network") }
        let first = store.assetsDirectory.appendingPathComponent(file.names[0])
        switch download(env, url: url, sha256: file.sha256, size: file.size, to: first) {
        case .stored: break
        case .hash: return flag.stop("hash")
        case .missing: return flag.stop("missing")
        case .server: return flag.stop("server")
        case .network: return flag.stop("network")
        case .storage: return flag.stop("storage")
        }
        // The same bytes under another extension: a local copy of the verified file, with no second download.
        for name in file.names.dropFirst() {
          if !copy(first, to: store.assetsDirectory.appendingPathComponent(name), nowMs: env.nowMs()) {
            return flag.stop("storage")
          }
        }
      }
    }
    queue.waitUntilAllOperationsAreFinished()

    // Step 7: the answer. A stop is recorded on the store's thread; every file that verified stays.
    switch flag.reason {
    case nil: return ""
    case "hash": return onStore(store) { store.rejectHash(parsed.id) }
    case "missing": return onStore(store) { store.rejectMissing(parsed.id) }
    case let reason?: return reason
    }
  }

  /// Copies `source` to `destination` through a temporary file in the same folder and a rename.
  private static func copy(_ source: URL, to destination: URL, nowMs: Int64) -> Bool {
    let temporary = destination.deletingLastPathComponent().appendingPathComponent(".tmp-\(UUID().uuidString.lowercased())")
    do {
      try FileManager.default.copyItem(at: source, to: temporary)
      guard rename(temporary.path, destination.path) == 0 else {
        try? FileManager.default.removeItem(at: temporary)
        return false
      }
    } catch {
      try? FileManager.default.removeItem(at: temporary)
      return false
    }
    setModificationTime(destination, nowMs)
    return true
  }

  // MARK: The launch request and the bundle, in native code

  /// The most of a launch answer the device holds: 1 MiB.
  static let maxLaunchBytes = 1_048_576

  /// A deadline from JavaScript's number as whole milliseconds: 10 seconds for a value that is not a number, and never
  /// below 0 or above 10 minutes.
  static func deadline(fromJavaScript value: Double) -> Int {
    Int(min(max(value.isFinite ? value : 10_000, 0), 600_000))
  }

  /// `fetchLaunch`: one POST of `body` to `url` with a deadline, and the answer read up to 1 MiB. Answers
  /// `{"status":n,"body":"…"}` for any status when the body fits, `{"error":"too_large"}` past the cap,
  /// `{"error":"timeout"}` when the deadline passed, and `{"error":"network"}` for any other failure. It blocks its
  /// caller; it never touches the store.
  static func fetchLaunch(_ env: TorqEnvironment, url: String, body: String, deadlineMs: Int) -> String {
    func error(_ name: String) -> String { jsonText(["error": name]) }
    guard let target = URL(string: url) else { return error("network") }
    let request = TorqRequest(
      url: target, method: "POST", body: Data(body.utf8), contentType: "application/json", deadlineMs: deadlineMs)
    do {
      let fetched = try env.fetchRequest(request)
      defer { fetched.close() }
      switch try readCapped(fetched, maxBytes: maxLaunchBytes) {
      case .tooLarge: return error("too_large")
      case .body(let data): return jsonText(["status": fetched.status, "body": String(decoding: data, as: UTF8.self)])
      }
    } catch TorqFetchError.timeout {
      return error("timeout")
    } catch {
      return "{\"error\":\"network\"}"
    }
  }

  private static func jsonText(_ object: [String: Any]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: object), let text = String(data: data, encoding: .utf8)
    else { return "{\"error\":\"network\"}" }
    return text
  }

  /// `downloadUpdate`: checks the offer, downloads the bundle to a temporary file in `updates/` and stages it, all with
  /// the deadline `deadlineMs`. Answers `''`, `same`, `missing`, `server:<status>`, `network`, `storage`, `hash`, or a
  /// reason of `stageUpdate` (`invalid`, `signature`, `incompatible`, `failed_before`, `bytecode`, `write_failed`). It
  /// blocks its caller, and one call runs at a time. The steps that touch the store run inside `env.onStoreThread`.
  /// `fetching` is empty after, whatever the answer.
  static func downloadUpdate(
    store: TorqStore, manifest: String, signature: String, url: String, frameworkId: String, deadlineMs: Int
  ) -> String {
    lock.lock()
    defer { lock.unlock() }
    let env = store.env
    let start = onStore(store) {
      store.beginBundleDownload(manifest: manifest, signature: signature, frameworkId: frameworkId)
    }
    let parsed: ParsedManifest
    switch start {
    case .answer(let reason): return reason
    case .download(let offer): parsed = offer
    }
    // From here `fetching` is held, and every answer but `stageFile`'s empties it.
    func ended(_ answer: String) -> String {
      onStore(store) { store.endFetching() }
      return answer
    }
    guard let target = URL(string: url) else { return ended("network") }
    let fetched: TorqFetched
    do { fetched = try env.fetchRequest(TorqRequest(url: target, deadlineMs: deadlineMs)) } catch {
      return ended("network")
    }
    defer { fetched.close() }
    if fetched.status == 404 { return ended("missing") }
    guard fetched.status == 200 else { return ended("server:\(fetched.status)") }
    let folder = store.updatesDirectory
    do { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) } catch {
      return ended("storage")
    }
    switch downloadToTemporary(fetched, size: Int64(parsed.size), sha256: parsed.sha256, folder: folder) {
    case .failure(.hash): return ended(onStore(store) { store.rejectHash(parsed.id) })
    case .failure(.storage): return ended("storage")
    case .failure: return ended("network")
    case .file(let file): return onStore(store) { store.stageFile(manifest: manifest, parsed: parsed, file: file) }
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

extension TorqAssets {
  /// `TorqEnvironment.fetchRequest`'s default. Like `httpFetch`, with a method and a body, the body readable for every
  /// status, and a deadline: a timer started with the request cancels the task when it passes, whether the response
  /// head has arrived or not. `URLSession` undoes gzip itself, so the pieces `next` hands out are already decoded.
  static func httpRequest(_ request: TorqRequest) throws -> TorqFetched {
    var urlRequest = URLRequest(url: request.url)
    urlRequest.httpMethod = request.method
    urlRequest.httpBody = request.body
    if let contentType = request.contentType { urlRequest.setValue(contentType, forHTTPHeaderField: "Content-Type") }
    let stream = TorqBodyStream()
    let task = session.dataTask(with: urlRequest)
    task.delegate = stream
    stream.task = task
    stream.arm(deadlineMs: request.deadlineMs)
    task.resume()
    do {
      let status = try stream.waitForStatus()
      return TorqFetched(status: status, next: { try stream.next() }, close: { stream.cancel() })
    } catch {
      stream.cancel()
      throw error
    }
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
  private var timedOut = false
  private var timer: DispatchWorkItem?

  /// Starts the request's clock. At the deadline the task is cancelled, whether or not the head has arrived; an error
  /// that follows is the timeout. The timer stops when the transfer ends or the reader closes.
  func arm(deadlineMs: Int) {
    let item = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.condition.lock()
      let running = !self.done
      if running { self.timedOut = true }
      self.condition.unlock()
      if running { self.task?.cancel() }
    }
    condition.lock()
    timer = item
    condition.unlock()
    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + .milliseconds(max(0, deadlineMs)), execute: item)
  }

  /// A failure as the reader sees it: `timeout` when the deadline cancelled the task.
  private func readerError(_ error: Error?) -> Error {
    if timedOut { return TorqFetchError.timeout }
    return error ?? URLError(.badServerResponse)
  }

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
    timer?.cancel()
    condition.broadcast()
    condition.unlock()
  }

  func waitForStatus() throws -> Int {
    condition.lock()
    defer { condition.unlock() }
    while status == nil && !done { condition.wait() }
    if let status { return status }
    throw readerError(failure)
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
    if let failure { throw readerError(failure) }
    return nil
  }

  func cancel() {
    condition.lock()
    timer?.cancel()
    condition.unlock()
    task?.cancel()
  }
}
