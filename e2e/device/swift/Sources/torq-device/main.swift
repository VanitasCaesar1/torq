import Foundation

// Usage: torq-device <request-fifo> <response-fifo>
// Reads one JSON object per line from the request pipe and answers with one JSON line.
// `init` builds a TorqStore on a directory (calling it again is a process restart).

guard CommandLine.arguments.count == 3 else {
  FileHandle.standardError.write(Data("usage: torq-device <request-fifo> <response-fifo>\n".utf8))
  exit(2)
}

guard let requests = fopen(CommandLine.arguments[1], "r") else { exit(3) }
guard let responses = FileHandle(forWritingAtPath: CommandLine.arguments[2]) else { exit(3) }

var store: TorqStore?
var config: TorqConfig?

// The harness sends its clock and two download hooks with every request, so the device and the JavaScript above it agree
// on the time and the harness can damage or hide a file on the way in. Without `nowMs` the real clock runs.
// `tamper` names the hashes whose first byte is flipped; `notFound` the hashes the server "does not have" (a 404).
// Both act on the device side of the connection, so they work against any server.
var clockMs: Int64?
var tamper: Set<String> = []
var notFound: Set<String> = []

func applyContext(_ request: [String: Any]) {
  clockMs = (request["nowMs"] as? NSNumber)?.int64Value
  tamper = Set(request["tamper"] as? [String] ?? [])
  notFound = Set(request["notFound"] as? [String] ?? [])
}

/// The production download, with the two hooks. The object's hash is the last part of its path.
func fetchObject(_ url: URL) throws -> TorqFetched {
  let hash = url.lastPathComponent
  if notFound.contains(hash) { return TorqFetched(status: 404, next: { nil }, close: {}) }
  let fetched = try TorqAssets.httpFetch(url)
  guard tamper.contains(hash), fetched.status == 200 else { return fetched }
  var flipped = false
  return TorqFetched(
    status: fetched.status,
    next: {
      guard var piece = try fetched.next() else { return nil }
      if !flipped, !piece.isEmpty {
        piece[piece.startIndex] ^= 0xff
        flipped = true
      }
      return piece
    },
    close: fetched.close)
}

/// The production request (launch answers and bundles), with the same two hooks for a bundle's GET.
func fetchRequest(_ request: TorqRequest) throws -> TorqFetched {
  guard request.method == "GET" else { return try TorqAssets.httpRequest(request) }
  let hash = request.url.lastPathComponent
  if notFound.contains(hash) { return TorqFetched(status: 404, next: { nil }, close: {}) }
  let fetched = try TorqAssets.httpRequest(request)
  guard tamper.contains(hash), fetched.status == 200 else { return fetched }
  var flipped = false
  return TorqFetched(
    status: fetched.status,
    next: {
      guard var piece = try fetched.next() else { return nil }
      if !flipped, !piece.isEmpty {
        piece[piece.startIndex] ^= 0xff
        flipped = true
      }
      return piece
    },
    close: fetched.close)
}

func reply(_ object: [String: Any]) {
  let data = try! JSONSerialization.data(withJSONObject: object, options: [.fragmentsAllowed])
  responses.write(data)
  responses.write(Data("\n".utf8))
}

func string(_ value: Any?) -> String? {
  if value is NSNull { return nil }
  return value as? String
}

func handle(_ request: [String: Any]) throws -> Any {
  applyContext(request)
  switch request["op"] as! String {
  case "init":
    let c = request["config"] as! [String: Any]
    let cfg = TorqConfig(
      server: c["server"] as! String, appId: c["appId"] as! String, channel: c["channel"] as! String,
      platform: c["platform"] as! String, binaryVersion: c["binaryVersion"] as! String,
      publicKeys: c["publicKeys"] as! [String], signedAnswers: c["signedAnswers"] as? Bool ?? false,
      minStatementSeq: (c["minStatementSeq"] as? NSNumber)?.int64Value ?? 0)
    config = cfg
    let fonts = Set(request["fonts"] as? [String] ?? [])
    let version = (request["hermesVersion"] as? Int).map { UInt32($0) }
    let today = request["today"] as! String
    // `onStoreThread` keeps its default: this program calls the store synchronously from one thread.
    var environment = TorqEnvironment(
      directory: URL(fileURLWithPath: request["dir"] as! String), config: cfg,
      binaryKey: request["binaryKey"] as! String,
      embeddedBytecodeVersion: { version }, hasFont: { fonts.contains($0) }, today: { today },
      newUUID: { UUID().uuidString.lowercased() },
      nowMs: { clockMs ?? Int64(Date().timeIntervalSince1970 * 1000) },
      framework: request["framework"] as? String ?? "nitro-ui")
    environment.fetchObject = fetchObject
    environment.fetchRequest = fetchRequest
    store = TorqStore(environment: environment)
    return true
  case "verify":
    // Checks one bundle the way stageUpdate does, one check at a time.
    let manifest = Data((request["manifest"] as! String).utf8)
    let bundle = Data(base64Encoded: request["bundleBase64"] as? String ?? "") ?? Data()
    return [
      "signature": TorqVerify.verifySignature(
        manifest: manifest, signature: request["signature"] as! String, spkiBase64: request["spki"] as! String),
      "sha256": TorqVerify.sha256Hex(bundle),
      "hermesVersion": TorqVerify.hermesVersion(of: bundle).map { Int($0) } as Any? ?? NSNull(),
    ] as [String: Any]
  default:
    break
  }
  guard let store else { throw NSError(domain: "torq-device", code: 1, userInfo: [NSLocalizedDescriptionKey: "not initialised"]) }
  switch request["op"] as! String {
  case "beginLaunch": return store.beginLaunch(counted: request["counted"] as? Bool ?? true) as Any? ?? NSNull()
  case "countLaunch": return store.countLaunch()
  case "loadFailed": return store.loadFailed(request["id"] as! String) as Any? ?? NSNull()
  case "markHealthy":
    // The answer is whether the state was saved: false during a load that shows no screen (R9).
    return store.markHealthy(ranUpdateId: string(request["ranUpdateId"]), frameworkId: request["frameworkId"] as! String)
  case "reportFailure": return store.reportFailure(reason: request["reason"] as! String)
  case "rejectUpdate":
    store.rejectUpdate(manifest: request["manifest"] as! String, reason: request["reason"] as! String)
    return NSNull()
  case "reportEvent": store.reportEvent(request["json"] as! String); return NSNull()
  case "dropEvents": store.dropEvents(request["json"] as! String); return NSNull()
  case "resetToEmbedded": store.resetToEmbedded(); return NSNull()
  case "stageUpdate":
    let bundle = Data(base64Encoded: request["bundleBase64"] as! String) ?? Data()
    return store.stageUpdate(
      manifest: request["manifest"] as! String, signature: request["signature"] as! String, bundle: bundle,
      frameworkId: request["frameworkId"] as! String)
  case "fetchAssets":
    // Blocks until the download answers, as the SDKs' `fetchAssets` does on its background queue.
    return TorqAssets.fetch(
      store: store, manifest: request["manifest"] as! String, signature: request["signature"] as! String,
      frameworkId: request["frameworkId"] as! String)
  case "fetchLaunch":
    // Blocks until the answer is read, as the SDKs' `fetchLaunch` does on its background queue.
    return TorqAssets.fetchLaunch(
      store.env, url: request["url"] as! String, body: request["body"] as! String,
      deadlineMs: (request["deadlineMs"] as! NSNumber).intValue)
  case "downloadUpdate":
    return TorqAssets.downloadUpdate(
      store: store, manifest: request["manifest"] as! String, signature: request["signature"] as! String,
      url: request["url"] as! String, frameworkId: request["frameworkId"] as! String,
      deadlineMs: (request["deadlineMs"] as! NSNumber).intValue)
  case "getAnnouncements": return store.announcementsJson()
  case "setAnnouncements": store.setAnnouncements(request["json"] as! String); return NSNull()
  case "dismissAnnouncement": store.dismissAnnouncement(request["id"] as! String); return NSNull()
  case "setInstallReport": store.setInstallReport(request["json"] as! String); return NSNull()
  case "getInstallReport": return store.installReportJson()
  case "queueFeedback":
    return store.queueFeedback(request["json"] as! String, screenshotPath: request["screenshotPath"] as! String)
  case "getQueuedFeedback": return store.queuedFeedbackJson()
  case "dropQueuedFeedback":
    store.dropQueuedFeedback(
      id: request["id"] as! String, number: (request["number"] as! NSNumber).intValue,
      replyToken: request["replyToken"] as! String)
    return NSNull()
  case "readQueuedScreenshot": return store.readQueuedScreenshot(request["id"] as! String).base64EncodedString()
  case "getSentFeedback": return store.sentFeedbackJson()
  case "recordFeedbackReplies":
    store.recordFeedbackReplies(
      replyToken: request["replyToken"] as! String, state: request["state"] as! String,
      seen: (request["seen"] as! NSNumber).intValue, checkedAt: (request["checkedAt"] as! NSNumber).int64Value)
    return NSNull()
  case "writeCapture":
    // What `captureScreenshot` does on a phone: write the picture where the store takes it from.
    let url = store.screenshotCaptureURL
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try (Data(base64Encoded: request["bytesBase64"] as! String) ?? Data()).write(to: url)
    return url.path
  case "newLaunchNonce": return TorqVerify.newLaunchNonce() as Any? ?? NSNull()
  case "verifyLaunchAnswer":
    return store.verifyLaunchAnswer(
      requestBody: request["requestBody"] as! String, status: (request["status"] as! NSNumber).intValue,
      responseBody: request["responseBody"] as! String)
  case "getState": return store.stateJson()
  // Notifications: the real store keeps the install secret and the install id the JavaScript above it registered.
  case "setInstallSecret": store.setInstallSecret(request["secret"] as! String); return NSNull()
  case "resetInstallId": return store.resetInstallId()
  case "inspect": return ["loaded": store.loaded as Any? ?? NSNull(), "launchRan": store.launchRan] as [String: Any]
  default: throw NSError(domain: "torq-device", code: 2, userInfo: [NSLocalizedDescriptionKey: "unknown op"])
  }
}

var buffer: UnsafeMutablePointer<CChar>?
var capacity = 0
while true {
  let length = getline(&buffer, &capacity, requests)
  if length < 0 { break }
  let line = String(cString: buffer!).trimmingCharacters(in: .whitespacesAndNewlines)
  if line.isEmpty { continue }
  do {
    let request = try JSONSerialization.jsonObject(with: Data(line.utf8)) as! [String: Any]
    if request["op"] as? String == "quit" { reply(["ok": true, "result": NSNull()]); break }
    reply(["ok": true, "result": try handle(request)])
  } catch {
    reply(["ok": false, "error": "\(error)"])
  }
}
