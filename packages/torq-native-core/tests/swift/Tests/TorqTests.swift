import CryptoKit
import XCTest

@testable import TorqCore

private let vectorsDirectory = URL(fileURLWithPath: #filePath)
  .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
  .appendingPathComponent("vectors")

private func readJSON(_ url: URL) throws -> Any {
  try JSONSerialization.jsonObject(with: Data(contentsOf: url))
}

/// Removes nulls, so a missing key and an explicit null compare equal.
private func normalized(_ value: Any) -> Any {
  if let dictionary = value as? [String: Any] {
    return dictionary.filter { !($0.value is NSNull) }.mapValues(normalized)
  }
  if let array = value as? [Any] { return array.map(normalized) }
  return value
}

/// The paths the fake server was asked for, in order, and how many requests were open at once. Downloads run on four
/// threads, so every change is under a lock.
private final class RequestLog {
  private let lock = NSLock()
  private var served: [String: Any]
  private var recorded: [String] = []
  private var bodies: [String] = []
  private var contentTypes: [String] = []
  private var open = 0
  private var most = 0

  init(served: [String: Any]) { self.served = served }

  var mostOpen: Int {
    lock.lock()
    defer { lock.unlock() }
    return most
  }

  var paths: [String] {
    lock.lock()
    defer { lock.unlock() }
    return recorded
  }

  /// The body and content type of each request that went through `fetchRequest`, "" when it had none.
  var requestBodies: [String] {
    lock.lock()
    defer { lock.unlock() }
    return bodies
  }

  var requestContentTypes: [String] {
    lock.lock()
    defer { lock.unlock() }
    return contentTypes
  }

  func note(body: String, contentType: String) {
    lock.lock()
    bodies.append(body)
    contentTypes.append(contentType)
    lock.unlock()
  }

  /// Records a request, and answers the response to give: the next one of a list, or the one.
  func begin(_ path: String) -> Any? {
    lock.lock()
    defer { lock.unlock() }
    recorded.append(path)
    open += 1
    most = max(most, open)
    var response = served[path]
    if let turns = response as? [[String: Any]], let first = turns.first {
      served[path] = Array(turns.dropFirst())
      response = first
    }
    return response
  }

  func end() {
    lock.lock()
    open -= 1
    lock.unlock()
  }
}

/// Makes `writeState` throw while a step runs with `saveFails`.
private final class SaveSwitch {
  var failing = false
}

final class VectorTests: XCTestCase {
  func testBeginLaunchVectors() throws { try run("begin-launch") }
  func testOperationVectors() throws { try run("operations") }
  func testStageUpdateVectors() throws { try run("stage-update") }
  func testAssetFetchVectors() throws { try run("asset-fetch") }
  func testDownloadVectors() throws { try run("download") }
  func testCleanupVectors() throws { try run("cleanup") }
  func testAnnouncementVectors() throws { try run("announcements") }
  func testFeedbackVectors() throws { try run("feedback") }
  func testInstallReportVectors() throws { try run("install-report") }
  func testErrorReasonVectors() throws { try run("error-reasons") }
  func testLaunchAnswerVectors() throws { try run("launch-answer") }

  func testLaunchRuleVectors() throws {
    let file = try XCTUnwrap(readJSON(vectorsDirectory.appendingPathComponent("launch-rule.json")) as? [String: Any])
    let cases = try XCTUnwrap(file["ios"] as? [[String: Any]])
    XCTAssertFalse(cases.isEmpty)
    for vector in cases {
      let counts = TorqLaunchRule.counts(
        foregroundScenes: (vector["foregroundScenes"] as! NSNumber).intValue,
        applicationState: vector["applicationState"] as! String)
      XCTAssertEqual(counts, vector["counts"] as? Bool, vector["name"] as! String)
    }
  }

  /// The iOS fatal handler's decision (R10): the cases of `TorqFatal.respond()`, in the order it takes them.
  func testFatalActionCases() {
    func decide(
      loaded: String? = "u1", failureSaved: String? = nil, counted: Bool = true, currentId: String? = "u1",
      confirmed: Bool = false, loadFailureSeen: Bool = false
    ) -> TorqFatalAction {
      TorqFatalAction.decide(
        loaded: loaded, failureSaved: failureSaved, counted: counted, currentId: currentId,
        currentConfirmed: confirmed, loadFailureSeen: loadFailureSeen)
    }
    // Case 1: the failure was saved, so a reload is on its way.
    XCTAssertEqual(decide(failureSaved: "u1"), .swallow)
    XCTAssertEqual(decide(failureSaved: "u1", counted: false), .swallow)
    XCTAssertEqual(decide(failureSaved: "u1", currentId: nil), .swallow)
    // After a failed save the store has already moved `current` off `loaded` (to the previous bundle, or to nil), and
    // failureSaved is nil. Nothing is rolled back again; the error is handed on. FailureSavedTests feeds `decide` from
    // a real store for this state.
    XCTAssertEqual(decide(failureSaved: nil, currentId: "u0", confirmed: true), .handOn, "after a failed save")
    XCTAssertEqual(decide(failureSaved: nil, currentId: nil), .handOn, "after a failed save, no previous")
    // A saved failure of another update (an earlier load) does not swallow this one.
    XCTAssertEqual(decide(failureSaved: "u0"), .rollBack(reason: "js_error"))
    // hook_miss never sets failureSaved, and it rolls `current` back to another bundle, so a later fatal error is
    // handed on, not swallowed.
    XCTAssertEqual(decide(failureSaved: nil, currentId: "u0"), .handOn, "after a hook_miss")
    // Case 2: counted, loaded is the unconfirmed current.
    XCTAssertEqual(decide(), .rollBack(reason: "js_error"))
    XCTAssertEqual(decide(loadFailureSeen: true), .rollBack(reason: "load_error"))
    // Case 3: everything else.
    XCTAssertEqual(decide(loaded: nil, currentId: nil), .handOn, "embedded bundle")
    XCTAssertEqual(decide(loaded: nil, failureSaved: "u1"), .handOn, "embedded bundle")
    XCTAssertEqual(decide(counted: false), .handOn, "an uncounted load always hands on (R9)")
    XCTAssertEqual(decide(currentId: "u2"), .handOn, "loaded is no longer current")
    XCTAssertEqual(decide(currentId: nil), .handOn, "no current")
    XCTAssertEqual(decide(confirmed: true), .handOn, "healthy: its window has passed")
  }

  func testBinaryVectors() throws {
    let cases = try XCTUnwrap(readJSON(vectorsDirectory.appendingPathComponent("binary.json")) as? [[String: Any]])
    XCTAssertFalse(cases.isEmpty)
    for vector in cases {
      let name = vector["name"] as! String
      let parsed = TorqBinary.parse(Data((vector["text"] as! String).utf8), platform: vector["platform"] as! String)
      if let expected = vector["parsed"] as? [String: Any] {
        let binary = try XCTUnwrap(parsed, name)
        XCTAssertEqual(binary.framework, expected["framework"] as? String, name)
        XCTAssertEqual(binary.platform, expected["platform"] as? String, name)
        XCTAssertEqual(binary.frameworkId, expected["frameworkId"] as? String, name)
        XCTAssertEqual(binary.engine, expected["engine"] as? String, name)
      } else {
        XCTAssertNil(parsed, name)
      }
    }
  }

  private func run(_ name: String) throws {
    let file = try XCTUnwrap(readJSON(vectorsDirectory.appendingPathComponent("\(name).json")) as? [String: Any])
    let defaults = try XCTUnwrap(file["defaults"] as? [String: Any])
    let cases = try XCTUnwrap(file["cases"] as? [[String: Any]])
    XCTAssertFalse(cases.isEmpty)
    for vector in cases {
      try runCase(vector, defaults: defaults)
    }
  }

  private func runCase(_ vector: [String: Any], defaults: [String: Any]) throws {
    let name = vector["name"] as! String
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("torq-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: directory) }
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)

    for id in vector["files"] as? [String] ?? [] {
      let url = directory.appendingPathComponent("updates/\(id)/main.hbc")
      try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      try Data("x".utf8).write(to: url)
    }
    for (path, text) in vector["preFiles"] as? [String: String] ?? [:] {
      let url = directory.appendingPathComponent(path)
      try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      try Data(text.utf8).write(to: url)
    }
    // Every asset store file is modified at `nowMs` unless the case says how much earlier.
    let nowMs = Int64((vector["nowMs"] as? NSNumber ?? defaults["nowMs"] as! NSNumber).int64Value)
    let ages = vector["assetAges"] as? [String: NSNumber] ?? [:]
    for (name, base64) in vector["assetFiles"] as? [String: String] ?? [:] {
      let url = directory.appendingPathComponent("assets/\(name)")
      try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      try XCTUnwrap(Data(base64Encoded: base64)).write(to: url)
      TorqAssets.setModificationTime(url, nowMs - (ages[name]?.int64Value ?? 0))
    }
    for (path, text) in vector["feedbackFiles"] as? [String: String] ?? [:] {
      let url = directory.appendingPathComponent(path)
      try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      try Data(text.utf8).write(to: url)
    }
    let stateURL = directory.appendingPathComponent("state.json")
    if let stateFile = vector["stateFile"] as? [String: Any] {
      if let json = stateFile["json"] {
        try JSONSerialization.data(withJSONObject: json).write(to: stateURL)
      } else if let raw = stateFile["raw"] as? String {
        try Data(raw.utf8).write(to: stateURL)
      }
      // An update the state names has its file, unless the case lists it in `omitFiles` or expects it missing.
      let omitted =
        (vector["omitFiles"] as? [String] ?? []) + ((vector["expected"] as? [String: Any])?["missingFiles"] as? [String] ?? [])
      let named = stateFile["json"] as? [String: Any]
      for slot in ["current", "previous", "pending"] {
        guard let id = (named?[slot] as? [String: Any])?["id"] as? String, !omitted.contains(id) else { continue }
        let url = directory.appendingPathComponent("updates/\(id)/main.hbc")
        if FileManager.default.fileExists(atPath: url.path) { continue }
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("x".utf8).write(to: url)
      }
    }

    // A case's `config` is merged over the defaults.
    var configJSON = defaults["config"] as! [String: Any]
    for (key, value) in vector["config"] as? [String: Any] ?? [:] { configJSON[key] = value }
    let config = TorqConfig(
      server: configJSON["server"] as! String, appId: configJSON["appId"] as! String,
      channel: configJSON["channel"] as! String, platform: configJSON["platform"] as! String,
      binaryVersion: configJSON["binaryVersion"] as! String, publicKeys: configJSON["publicKeys"] as! [String],
      signedAnswers: configJSON["signedAnswers"] as? Bool ?? false,
      minStatementSeq: (configJSON["minStatementSeq"] as? NSNumber)?.int64Value ?? 0)
    let fonts = Set(defaults["fonts"] as! [String])
    let embeddedVersion = UInt32(defaults["embeddedBytecodeVersion"] as! Int)
    var counter = 0
    let failSaves = SaveSwitch()
    // The generated files for the update store set `freeBytes` in their defaults; the others never ask for it.
    let freeBytes = (vector["freeBytes"] as? NSNumber ?? defaults["freeBytes"] as? NSNumber)?.int64Value ?? Int64.max
    let delays = vector["delays"] as? [String: NSNumber] ?? [:]
    let delayAll = (vector["delayAll"] as? NSNumber)?.doubleValue ?? 0
    // The binary's held files, and the fake server: a path maps to a response, or to responses used in turn.
    let held = vector["binaryHeld"] as? [String: String] ?? [:]
    let requests = RequestLog(served: vector["server"] as? [String: Any] ?? [:])
    var environment = TorqEnvironment(
      directory: directory, config: config,
      binaryKey: (vector["binaryKey"] as? String) ?? (defaults["binaryKey"] as! String),
      embeddedBytecodeVersion: { embeddedVersion },
      hasFont: { fonts.contains($0) },
      today: { (vector["today"] as? String) ?? (defaults["today"] as! String) },
      newUUID: {
        counter += 1
        return "00000000-0000-4000-8000-" + String(format: "%012d", counter)
      },
      nowMs: { nowMs },
      framework: (vector["framework"] as? String) ?? "nitro-ui",
      writeState: { data, url in
        if failSaves.failing { throw CocoaError(.fileWriteUnknown) }
        try data.write(to: url, options: .atomic)
      })
    environment.binaryHas = { key, sha256 in held[key] == sha256 }
    environment.freeBytes = { freeBytes }
    environment.fetchObject = { url in
      let response = requests.begin(url.path)
      // The server takes its time when the case says so, with the request still open.
      let delay = delays[url.path]?.doubleValue ?? delayAll
      if delay > 0 { Thread.sleep(forTimeInterval: delay / 1000) }
      guard let response = response as? [String: Any] else {
        requests.end()
        return TorqFetched(status: 404, next: { nil }, close: {})
      }
      if response["network"] as? Bool == true {
        requests.end()
        throw URLError(.notConnectedToInternet)
      }
      var data = Data(base64Encoded: response["bodyBase64"] as? String ?? "") ?? Data()
      // The body arrives in two pieces, as a real one does.
      return TorqFetched(
        status: (response["status"] as! NSNumber).intValue,
        next: {
          if data.isEmpty { return nil }
          let piece = data.prefix(max(1, data.count / 2))
          data = data.dropFirst(piece.count)
          return Data(piece)
        },
        close: { requests.end() })
    }
    environment.fetchRequest = { request in
      let key = "\(request.method) \(request.url.path)"
      let response = requests.begin(key)
      requests.note(
        body: request.body.map { String(decoding: $0, as: UTF8.self) } ?? "", contentType: request.contentType ?? "")
      guard let response = response as? [String: Any] else {
        requests.end()
        return TorqFetched(status: 404, next: { nil }, close: {})
      }
      if response["network"] as? Bool == true {
        requests.end()
        throw URLError(.notConnectedToInternet)
      }
      if response["timeout"] as? Bool == true {
        requests.end()
        throw TorqFetchError.timeout
      }
      var data =
        (response["bodyLength"] as? NSNumber).map { Data(repeating: 0x78, count: $0.intValue) }
        ?? Data(base64Encoded: response["bodyBase64"] as? String ?? "") ?? Data()
      let stalls = response["timeoutInBody"] as? Bool == true
      var served = false
      // The body arrives in two pieces, as a real one does; a stall serves the first and then runs out of time.
      return TorqFetched(
        status: (response["status"] as! NSNumber).intValue,
        next: {
          if stalls && served { throw TorqFetchError.timeout }
          if data.isEmpty { return nil }
          served = true
          let piece = data.prefix(max(1, data.count / 2))
          data = data.dropFirst(piece.count)
          return Data(piece)
        },
        close: { requests.end() })
    }
    var store = TorqStore(environment: environment)

    for step in vector["steps"] as! [[String: Any]] {
      if step["op"] as! String == "restart" {
        // A new process reads what the last one saved.
        store = TorqStore(environment: environment)
        continue
      }
      failSaves.failing = step["saveFails"] as? Bool ?? false
      let result: Any? = perform(step, on: store)
      failSaves.failing = false
      if let expected = step["returnsJson"] {
        let text = try XCTUnwrap(result as? String, "\(name): \(step["op"]!) should return text")
        let actual = try JSONSerialization.jsonObject(with: Data(text.utf8))
        XCTAssertEqual(actual as? NSObject, expected as? NSObject, "\(name): \(step["op"]!) return value")
      }
      if let length = step["returnsBodyLength"] as? NSNumber {
        let text = try XCTUnwrap(result as? String, "\(name): \(step["op"]!) should return text")
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
        XCTAssertEqual((object["status"] as? NSNumber)?.intValue, (step["returnsStatus"] as? NSNumber)?.intValue, "\(name): status")
        XCTAssertEqual((object["body"] as? String)?.utf8.count, length.intValue, "\(name): body length")
      }
      if let expected = step["returns"] {
        if expected is NSNull {
          XCTAssertNil(result, "\(name): \(step["op"]!) should return nil")
        } else if let flag = expected as? Bool {
          XCTAssertEqual(result as? Bool, flag, "\(name): \(step["op"]!) return value")
        } else {
          XCTAssertEqual(result as? String, expected as? String, "\(name): \(step["op"]!) return value")
        }
      }
    }

    let expected = vector["expected"] as! [String: Any]
    let onDisk = try readJSON(stateURL)
    XCTAssertEqual(
      normalized(onDisk) as? NSDictionary, normalized(expected["state"]!) as? NSDictionary,
      "\(name): state.json")
    XCTAssertEqual(store.loaded, expected["loaded"] as? String, "\(name): loaded")
    XCTAssertEqual(store.launchRan, expected["launchRan"] as? Bool, "\(name): launchRan")
    for id in expected["files"] as? [String] ?? [] {
      XCTAssertTrue(
        FileManager.default.fileExists(atPath: directory.appendingPathComponent("updates/\(id)/main.hbc").path),
        "\(name): update \(id) should exist")
    }
    for id in expected["missingFiles"] as? [String] ?? [] {
      XCTAssertFalse(
        FileManager.default.fileExists(atPath: directory.appendingPathComponent("updates/\(id)").path),
        "\(name): update \(id) should be gone")
    }
    if let names = expected["feedbackDir"] as? [String] {
      let listing = (try? FileManager.default.contentsOfDirectory(atPath: directory.appendingPathComponent("feedback").path)) ?? []
      XCTAssertEqual(listing.sorted(), names.sorted(), "\(name): feedback directory")
    }
    for (path, text) in expected["files2"] as? [String: String] ?? [:] {
      let data = try? Data(contentsOf: directory.appendingPathComponent(path))
      XCTAssertEqual(data.map { String(decoding: $0, as: UTF8.self) }, text, "\(name): \(path)")
    }
    if let names = expected["assetFiles"] as? [String] {
      let listing = (try? FileManager.default.contentsOfDirectory(atPath: directory.appendingPathComponent("assets").path)) ?? []
      XCTAssertEqual(listing.sorted(), names.sorted(), "\(name): asset store")
    }
    if let paths = expected["requests"] as? [String] {
      XCTAssertEqual(requests.paths, paths, "\(name): requests")
    }
    if let paths = expected["requestsAnyOrder"] as? [String] {
      XCTAssertEqual(requests.paths.sorted(), paths.sorted(), "\(name): requests, in any order")
    }
    if let bodies = expected["requestBodies"] as? [String] {
      XCTAssertEqual(requests.requestBodies, bodies, "\(name): request bodies")
    }
    if let types = expected["requestContentTypes"] as? [String] {
      XCTAssertEqual(requests.requestContentTypes, types, "\(name): request content types")
    }
    if let names = expected["updatesDir"] as? [String] {
      let listing = (try? FileManager.default.contentsOfDirectory(atPath: directory.appendingPathComponent("updates").path)) ?? []
      XCTAssertEqual(listing.sorted(), names.sorted(), "\(name): updates folder")
    }
    if let most = expected["maxInFlight"] as? NSNumber {
      XCTAssertEqual(requests.mostOpen, most.intValue, "\(name): most requests open at once")
    }
    for (assetName, modified) in expected["assetMtimes"] as? [String: NSNumber] ?? [:] {
      let date = (try? FileManager.default.attributesOfItem(atPath: directory.appendingPathComponent("assets/\(assetName)").path))?[.modificationDate] as? Date
      XCTAssertEqual(date.map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) }, modified.int64Value, "\(name): \(assetName) modification time")
    }
    for (id, record) in expected["placements"] as? [String: Any] ?? [:] {
      let url = directory.appendingPathComponent("updates/\(id)/.torq-assets.json")
      if record is NSNull {
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path), "\(name): no placement record for \(id)")
      } else {
        let actual = try readJSON(url)
        XCTAssertEqual(actual as? NSObject, record as? NSObject, "\(name): placement record of \(id)")
      }
    }
    // Staging writes through a temp file and a rename: nothing is left behind.
    let leftovers = FileManager.default.enumerator(atPath: directory.path)?.allObjects as? [String] ?? []
    XCTAssertEqual(leftovers.filter { $0.hasSuffix(".tmp") }, [], "\(name): temp files left behind")
    // The state file never carries in-memory fields.
    let keys = Set((onDisk as! [String: Any]).keys)
    XCTAssertFalse(keys.contains("loaded") || keys.contains("launchRan"), "\(name): in-memory fields leaked")
  }

  private func perform(_ step: [String: Any], on store: TorqStore) -> Any? {
    switch step["op"] as! String {
    case "beginLaunch":
      return store.beginLaunch(counted: step["counted"] as? Bool ?? true)
    case "countLaunch":
      return store.countLaunch()
    case "loadFailed":
      return store.loadFailed(step["id"] as! String)
    case "markHealthy":
      return store.markHealthy(ranUpdateId: step["ranUpdateId"] as? String, frameworkId: step["frameworkId"] as! String)
    case "reportFailure":
      return store.reportFailure(reason: step["reason"] as! String)
    case "rejectUpdate":
      store.rejectUpdate(manifest: step["manifest"] as! String, reason: step["reason"] as! String)
    case "reportEvent":
      let data = try! JSONSerialization.data(withJSONObject: step["event"]!)
      store.reportEvent(String(decoding: data, as: UTF8.self))
    case "dropEvents":
      let data = try! JSONSerialization.data(withJSONObject: step["ids"]!)
      store.dropEvents(String(decoding: data, as: UTF8.self))
    case "resetToEmbedded":
      store.resetToEmbedded()
    case "setAnnouncements":
      if let text = step["json"] as? String {
        store.setAnnouncements(text)
      } else {
        let data = try! JSONSerialization.data(withJSONObject: step["items"]!, options: [.fragmentsAllowed])
        store.setAnnouncements(String(decoding: data, as: UTF8.self))
      }
    case "dismissAnnouncement":
      store.dismissAnnouncement(step["id"] as! String)
    case "getAnnouncements":
      return store.announcementsJson()
    case "writeCapture":
      let url = store.screenshotCaptureURL
      try! FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      try! Data((step["text"] as! String).utf8).write(to: url)
    case "queueFeedback":
      let text: String
      if let raw = step["json"] as? String {
        text = raw
      } else {
        text = String(decoding: try! JSONSerialization.data(withJSONObject: step["report"]!), as: UTF8.self)
      }
      var path = ""
      if step["screenshot"] as? Bool == true { path = store.screenshotCaptureURL.path }
      if let file = step["screenshotFile"] as? String { path = store.env.directory.path + "/" + file }
      return store.queueFeedback(text, screenshotPath: path)
    case "getQueuedFeedback":
      return store.queuedFeedbackJson()
    case "dropQueuedFeedback":
      store.dropQueuedFeedback(
        id: step["id"] as! String, number: (step["number"] as! NSNumber).intValue, replyToken: step["replyToken"] as! String)
    case "readQueuedScreenshot":
      return String(decoding: store.readQueuedScreenshot(step["id"] as! String), as: UTF8.self)
    case "getSentFeedback":
      return store.sentFeedbackJson()
    case "recordFeedbackReplies":
      store.recordFeedbackReplies(
        replyToken: step["replyToken"] as! String, state: step["state"] as! String,
        seen: (step["seen"] as! NSNumber).intValue, checkedAt: (step["checkedAt"] as! NSNumber).int64Value)
    case "setInstallReport":
      store.setInstallReport(step["json"] as! String)
    case "getInstallReport":
      return store.installReportJson()
    case "stateJsonHas":
      let state = try! JSONSerialization.jsonObject(with: Data(store.stateJson().utf8)) as! [String: Any]
      return state[step["key"] as! String] == nil ? "no" : "yes"
    case "verifyLaunchAnswer":
      return store.verifyLaunchAnswer(
        requestBody: step["requestBody"] as! String, status: (step["status"] as! NSNumber).intValue,
        responseBody: step["responseBody"] as! String)
    case "stateConfig":
      let state = try! JSONSerialization.jsonObject(with: Data(store.stateJson().utf8)) as! [String: Any]
      return String(decoding: try! JSONSerialization.data(withJSONObject: state["config"]!), as: UTF8.self)
    case "stageUpdate":
      let bundle = Data(base64Encoded: step["bundleBase64"] as! String) ?? Data()
      return store.stageUpdate(
        manifest: step["manifest"] as! String, signature: step["signature"] as! String, bundle: bundle,
        frameworkId: step["frameworkId"] as! String)
    case "fetchAssets":
      return TorqAssets.fetch(
        store: store, manifest: step["manifest"] as! String, signature: step["signature"] as! String,
        frameworkId: step["frameworkId"] as! String)
    case "downloadUpdate":
      return TorqAssets.downloadUpdate(
        store: store, manifest: step["manifest"] as! String, signature: step["signature"] as! String,
        url: store.env.config.server + (step["path"] as! String), frameworkId: step["frameworkId"] as! String,
        deadlineMs: (step["deadlineMs"] as! NSNumber).intValue)
    case "fetchLaunch":
      return TorqAssets.fetchLaunch(
        store.env, url: store.env.config.server + (step["path"] as! String), body: step["body"] as! String,
        deadlineMs: (step["deadlineMs"] as! NSNumber).intValue)
    case "writeFile":
      let url = store.env.directory.appendingPathComponent(step["path"] as! String)
      try! FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      try! Data((step["text"] as! String).utf8).write(to: url)
    case "removeAsset":
      try? FileManager.default.removeItem(at: store.assetsDirectory.appendingPathComponent(step["name"] as! String))
    case "ageAsset":
      // Sets the file's time to `ageMs` before now (the case's `nowMs`).
      TorqAssets.setModificationTime(
        store.assetsDirectory.appendingPathComponent(step["name"] as! String),
        store.env.nowMs() - (step["ageMs"] as! NSNumber).int64Value)
    case "writeAsset":
      try! FileManager.default.createDirectory(at: store.assetsDirectory, withIntermediateDirectories: true)
      try! Data(base64Encoded: step["base64"] as! String)!.write(to: store.assetsDirectory.appendingPathComponent(step["name"] as! String))
    case "readAssetFile":
      return store.readAssetFile(step["key"] as! String).map { String(decoding: $0, as: UTF8.self) }
    default:
      XCTFail("unknown op \(step["op"]!)")
    }
    return nil
  }
}

/// The launch answer check, against the vectors `torq-protocol`'s `verifyLaunchEnvelope` is tested with.
final class LaunchEnvelopeVectorTests: XCTestCase {
  func testSharedLaunchVectors() throws {
    let url = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("torq-protocol/test/vectors/launch.json")
    let file = try XCTUnwrap(readJSON(url) as? [String: Any])
    let vectors = try XCTUnwrap(file["vectors"] as? [[String: Any]])
    XCTAssertGreaterThanOrEqual(vectors.count, 25)
    for vector in vectors {
      let name = vector["name"] as! String
      let expected = vector["expected"] as! [String: Any]
      let result = TorqVerify.verifyLaunchEnvelope(
        releasePublicKeys: vector["releasePublicKeys"] as! [String], appId: vector["appId"] as! String,
        server: vector["server"] as! String, statementSeq: (vector["statementSeq"] as! NSNumber).int64Value,
        status: (vector["status"] as! NSNumber).intValue, requestBytes: Data((vector["request"] as! String).utf8),
        envelopeText: vector["envelope"] as! String)
      if expected["ok"] as! Bool {
        XCTAssertEqual(
          result, .ok(answer: expected["answer"] as! String, seq: (expected["seq"] as! NSNumber).int64Value), name)
      } else {
        XCTAssertEqual(result, .rejected(reason: expected["reason"] as! String), name)
      }
    }
  }

  func testTheNonceIs22Base64URLCharactersAndFresh() throws {
    let first = try XCTUnwrap(TorqVerify.newLaunchNonce())
    let second = try XCTUnwrap(TorqVerify.newLaunchNonce())
    XCTAssertNotEqual(first, second)
    for nonce in [first, second] {
      XCTAssertNotNil(nonce.range(of: "^[A-Za-z0-9_-]{22}$", options: .regularExpression))
      XCTAssertEqual(TorqVerify.base64URLDecode(nonce)?.count, 16)
    }
  }

  func testAStatementWithABooleanOrFractionalNumberIsNotAStatement() {
    let key = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE63lwCPxC3pjn3piNgstPfevk36fk9QEFjTlNp0HEbwhCoPMBcvtThkb6wmFz1VLOW0DA65IQJmiWtt3CK6jQTA=="
    func text(seq: String, v: String = "1") -> String {
      #"{"appId":"my-app","key":"\#(key)","seq":\#(seq),"server":"https://x.example","v":\#(v)}"#
    }
    XCTAssertEqual(TorqVerify.parseStatement(text(seq: "1790000000"))?.seq, 1_790_000_000)
    XCTAssertNil(TorqVerify.parseStatement(text(seq: "true")))
    XCTAssertNil(TorqVerify.parseStatement(text(seq: "1.5")))
    XCTAssertNil(TorqVerify.parseStatement(text(seq: "0")))
    XCTAssertNil(TorqVerify.parseStatement(text(seq: "2147483648")))
    XCTAssertNil(TorqVerify.parseStatement(text(seq: "1790000000", v: "true")))
    XCTAssertNil(TorqVerify.parseStatement(text(seq: "1790000000", v: "2")))
  }
}

final class SigningVectorTests: XCTestCase {
  func testSigningVectorsFromTheProtocolPackage() throws {
    let url = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("torq-protocol/test/vectors/signing.json")
    let vectors = try XCTUnwrap(readJSON(url) as? [[String: Any]])
    XCTAssertGreaterThanOrEqual(vectors.count, 23)
    for vector in vectors {
      let valid = vector["valid"] as! Bool
      let result = TorqVerify.verifySignature(
        manifest: Data((vector["manifest"] as! String).utf8), signature: vector["signature"] as! String,
        spkiBase64: vector["publicSpkiBase64"] as! String)
      XCTAssertEqual(result, valid, vector["name"] as! String)
    }
  }

  func testHermesVersionReadsLittleEndianAtOffset8() {
    var bytes = Data(TorqVerify.hermesMagic)
    bytes.append(contentsOf: [0x60, 0x01, 0x00, 0x00])
    XCTAssertEqual(TorqVerify.hermesVersion(of: bytes), 0x160)
    XCTAssertNil(TorqVerify.hermesVersion(of: Data(repeating: 0, count: 12)))
    XCTAssertNil(TorqVerify.hermesVersion(of: Data(TorqVerify.hermesMagic)))
  }

  func testPublicKeyEntriesAreParsed() {
    XCTAssertEqual(TorqVerify.parsePublicKeys(["a1b2c3d4:AAA=", "bad", "e5f6a7b8: BBB="]), ["a1b2c3d4": "AAA=", "e5f6a7b8": "BBB="])
  }
}

final class ScreenshotMathTests: XCTestCase {
  func testFittedScalesTheLongEdgeAndKeepsTheRatio() {
    XCTAssertTrue(TorqScreenshotMath.fitted(width: 3000, height: 2000, maxEdge: 1600) == (1600, 1067))
    XCTAssertTrue(TorqScreenshotMath.fitted(width: 1170, height: 2532, maxEdge: 1600) == (739, 1600))
    XCTAssertTrue(TorqScreenshotMath.fitted(width: 2000, height: 2000, maxEdge: 1600) == (1600, 1600))
  }

  func testFittedNeverScalesUpAndNeverReturnsAnEmptySide() {
    XCTAssertTrue(TorqScreenshotMath.fitted(width: 1200, height: 800, maxEdge: 1600) == (1200, 800))
    XCTAssertTrue(TorqScreenshotMath.fitted(width: 1600, height: 900, maxEdge: 1600) == (1600, 900))
    XCTAssertTrue(TorqScreenshotMath.fitted(width: 10000, height: 1, maxEdge: 1600) == (1600, 1))
    XCTAssertTrue(TorqScreenshotMath.fitted(width: 0, height: 0, maxEdge: 1600) == (1, 1))
    XCTAssertTrue(TorqScreenshotMath.fitted(width: 100, height: 50, maxEdge: 0) == (100, 50))
  }

  func testTheByteLimitIsUnderWhatTheServerTakes() {
    XCTAssertEqual(TorqScreenshotMath.maxBytes, 1_500_000)
    XCTAssertLessThan(TorqScreenshotMath.maxBytes, 1_572_864)
  }

  /// A picture is its size; its JPEG is `width * height * quality` bytes.
  private func run(width: Int, height: Int, quality: Double, maxBytes: Int) -> (data: Data?, sizes: [[Int]], levels: [Double]) {
    var sizes: [[Int]] = []
    var levels: [Double] = []
    let data = TorqScreenshotMath.encode(
      width: width, height: height, maxEdge: 1600, quality: quality, maxBytes: maxBytes,
      render: { w, h -> [Int]? in sizes.append([w, h]); return [w, h] },
      jpeg: { picture, level in levels.append(level); return Data(count: Int(Double(picture[0] * picture[1]) * level)) })
    return (data, sizes, levels)
  }

  func testAPictureThatFitsIsEncodedOnceAtTheAskedQuality() {
    let result = run(width: 3000, height: 2000, quality: 0.8, maxBytes: 10_000_000)
    XCTAssertEqual(result.sizes, [[1600, 1067]])
    XCTAssertEqual(result.levels, [0.8])
    XCTAssertEqual(result.data?.count, Int(Double(1600 * 1067) * 0.8))
  }

  func testAPictureThatIsTooBigTriesLowerQualitiesBeforeSmallerSizes() {
    let result = run(width: 3000, height: 2000, quality: 1, maxBytes: 1_200_000)
    XCTAssertEqual(result.sizes, [[1600, 1067]])
    XCTAssertEqual(result.levels.count, 3)
    for (level, want) in zip(result.levels, [1.0, 0.8, 0.6]) { XCTAssertEqual(level, want, accuracy: 1e-9) }
    XCTAssertLessThanOrEqual(result.data?.count ?? .max, 1_200_000)
  }

  func testThenItShrinksBySteps() {
    let result = run(width: 3000, height: 2000, quality: 1, maxBytes: 300_000)
    XCTAssertEqual(result.sizes, [[1600, 1067], [1200, 800], [900, 600]])
    XCTAssertLessThanOrEqual(result.data?.count ?? .max, 300_000)
  }

  func testNothingThatFitsIsNil() {
    let result = run(width: 3000, height: 2000, quality: 1, maxBytes: 10)
    XCTAssertNil(result.data)
    XCTAssertEqual(result.sizes.count, TorqScreenshotMath.shrinkSteps + 1)
  }

  func testTheQualityStaysBetweenTheFloorAndOne() {
    // At the floor every share gives the same level, so each size is tried once.
    XCTAssertEqual(run(width: 100, height: 100, quality: 0.01, maxBytes: 0).levels, Array(repeating: TorqScreenshotMath.qualityFloor, count: TorqScreenshotMath.shrinkSteps + 1))
    XCTAssertEqual(run(width: 100, height: 100, quality: 7, maxBytes: 1_000_000).levels, [1.0])
  }

  func testAFailedStepIsNil() {
    XCTAssertNil(TorqScreenshotMath.encode(width: 10, height: 10, maxEdge: 1600, quality: 0.8, render: { _, _ -> Int? in nil }, jpeg: { _, _ in Data() }))
    XCTAssertNil(TorqScreenshotMath.encode(width: 10, height: 10, maxEdge: 1600, quality: 0.8, render: { _, _ in 1 }, jpeg: { _, _ in nil }))
  }
}

final class FeedbackStoreTests: XCTestCase {
  private func makeStore(_ directory: URL) -> TorqStore {
    var counter = 0
    return TorqStore(
      environment: TorqEnvironment(
        directory: directory,
        config: TorqConfig(
          server: "https://torq.example.workers.dev", appId: "my-app", channel: "production", platform: "ios",
          binaryVersion: "1.0.0", publicKeys: []),
        binaryKey: "1.0.0/1/100", embeddedBytecodeVersion: { 96 }, hasFont: { _ in false }, today: { "2026-12-03" },
        newUUID: {
          counter += 1
          return "00000000-0000-4000-8000-" + String(format: "%012d", counter)
        },
        nowMs: { 1_796_292_000_000 }))
  }

  func testWhatJavaScriptReadsHasNoFeedbackInIt() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("torq-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: directory) }
    let store = makeStore(directory)
    XCTAssertFalse(store.queueFeedback(#"{"message":"private words"}"#, screenshotPath: "").isEmpty)
    store.dropQueuedFeedback(id: "x", number: 3, replyToken: "secret-token")
    XCTAssertFalse(store.queueFeedback(#"{"message":"more private words"}"#, screenshotPath: "").isEmpty)

    let state = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(store.stateJson().utf8)) as? [String: Any])
    XCTAssertNil(state["feedbackQueue"])
    XCTAssertNil(state["sentFeedback"])
    XCTAssertNotNil(state["config"])
    XCTAssertFalse(store.stateJson().contains("private words"))
    XCTAssertFalse(store.stateJson().contains("secret-token"))
    // They are on disk, apart from the update fields.
    let onDisk = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(contentsOf: directory.appendingPathComponent("state.json"))) as? [String: Any])
    XCTAssertNotNil(onDisk["feedbackQueue"])
    XCTAssertNotNil(onDisk["sentFeedback"])
  }

  func testAReportSurvivesARestart() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("torq-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: directory) }
    let first = makeStore(directory)
    let capture = first.screenshotCaptureURL
    try FileManager.default.createDirectory(at: capture.deletingLastPathComponent(), withIntermediateDirectories: true)
    try Data("jpeg".utf8).write(to: capture)
    let id = first.queueFeedback(#"{"message":"hello"}"#, screenshotPath: capture.path)
    XCTAssertFalse(id.isEmpty)

    let second = makeStore(directory)
    XCTAssertEqual(String(decoding: second.readQueuedScreenshot(id), as: UTF8.self), "jpeg")
    XCTAssertTrue(second.queuedFeedbackJson().contains("hello"))
  }
}

/// The asset list rules, against the vectors `torq-protocol`'s `parseAssetList` is tested with. A device ignores other
/// top-level keys, so it checks the vectors' `device` expectation.
final class AssetListVectorTests: XCTestCase {
  func testSharedAssetListVectors() throws {
    let url = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("torq-protocol/test/vectors/asset-list.json")
    let file = try XCTUnwrap(readJSON(url) as? [String: Any])
    let vectors = try XCTUnwrap(file["vectors"] as? [[String: Any]])
    XCTAssertGreaterThanOrEqual(vectors.count, 50)
    for vector in vectors {
      let name = vector["name"] as! String
      let parsed = TorqAssets.parseList(Data((vector["list"] as! String).utf8))
      XCTAssertEqual(parsed != nil, vector["device"] as? String == "ok", name)
    }
  }
}

/// `loadedAssets()` and the process-wide lock of `TorqAssets.fetch`.
final class AssetStoreTests: XCTestCase {
  private let updateId = "0193a5c0-0000-7000-8000-000000000001"

  private func makeStore(
    _ directory: URL, current: Bool, onStoreThread: ((() -> Void) -> Void)? = nil
  ) throws -> TorqStore {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    if current {
      let state: [String: Any] = [
        "v": 1, "installId": "install-1", "binaryKey": "1.0.0/1/100", "binaryFrameworkId": NSNull(),
        "current": ["id": updateId, "frameworkId": String(repeating: "a", count: 64), "confirmed": true, "attempts": 0],
        "previous": NSNull(), "pending": NSNull(), "failed": [], "rejected": [], "events": [], "lastActiveDay": NSNull(),
      ]
      try JSONSerialization.data(withJSONObject: state).write(to: directory.appendingPathComponent("state.json"))
      let update = directory.appendingPathComponent("updates/\(updateId)/main.hbc")
      try FileManager.default.createDirectory(at: update.deletingLastPathComponent(), withIntermediateDirectories: true)
      try Data("x".utf8).write(to: update)
    }
    var environment = TorqEnvironment(
      directory: directory,
      config: TorqConfig(
        server: "https://torq.example.workers.dev", appId: "my-app", channel: "production", platform: "ios",
        binaryVersion: "1.0.0", publicKeys: []),
      binaryKey: "1.0.0/1/100", embeddedBytecodeVersion: { 96 }, hasFont: { _ in false }, today: { "2026-12-03" },
      newUUID: { UUID().uuidString.lowercased() }, nowMs: { 1_796_292_000_000 }, framework: "react-native")
    if let onStoreThread { environment.onStoreThread = onStoreThread }
    let store = TorqStore(environment: environment)
    _ = store.beginLaunch()
    return store
  }

  private func temporaryDirectory() -> URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("torq-\(UUID().uuidString)")
  }

  func testLoadedAssetsIsEmptyForTheEmbeddedBundleAndForAReleaseWithNoList() throws {
    let directory = temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    XCTAssertEqual(try makeStore(directory, current: false).loadedAssets(), "")
    let withRelease = try makeStore(directory, current: true)
    XCTAssertEqual(withRelease.loaded, updateId)
    XCTAssertEqual(withRelease.loadedAssets(), "")
  }

  func testLoadedAssetsIsThePlacementRecord() throws {
    let directory = temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let store = try makeStore(directory, current: true)
    let folder = directory.appendingPathComponent("updates/\(updateId)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let record = #"{"v":1,"list":"\#(String(repeating: "c", count: 64))","placed":{"assets/a.png":"\#(String(repeating: "d", count: 64)).png"}}"#
    try Data(record.utf8).write(to: folder.appendingPathComponent(".torq-assets.json"))
    let answer = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(store.loadedAssets().utf8)) as? [String: Any])
    XCTAssertEqual(answer["v"] as? Int, 1)
    XCTAssertEqual(answer["storeUrl"] as? String, directory.appendingPathComponent("assets", isDirectory: true).absoluteString)
    XCTAssertTrue((answer["storeUrl"] as? String)?.hasPrefix("file:///") == true)
    XCTAssertTrue((answer["storeUrl"] as? String)?.hasSuffix("/assets/") == true)
    XCTAssertTrue((answer["binaryDir"] as? String)?.hasSuffix("/") == true)
    XCTAssertEqual(
      answer["placed"] as? [String: String], ["assets/a.png": "\(String(repeating: "d", count: 64)).png"])
    // A record that cannot be read is no placement.
    try Data("not json".utf8).write(to: folder.appendingPathComponent(".torq-assets.json"))
    XCTAssertEqual(store.loadedAssets(), "")
  }

  /// A download whose bytes do not match its hash never reaches its final name, and a good one reaches it only after the
  /// check: the destination does not exist while the body is still being read.
  func testAWrongHashNeverReachesTheFinalName() throws {
    let directory = temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let store = try makeStore(directory, current: false)
    let good = Data("the right bytes".utf8)
    let sha = SHA256.hash(data: good).map { String(format: "%02x", $0) }.joined()
    let destination = store.assetsDirectory.appendingPathComponent("\(sha).png")
    let url = try XCTUnwrap(URL(string: "https://torq.example.workers.dev/v1/bundles/\(sha)"))
    var seen: [Bool] = []
    func serving(_ bytes: String) -> (URL) throws -> TorqFetched {
      { _ in
        var pieces = [Data(bytes.utf8.prefix(5)), Data(bytes.utf8.dropFirst(5))]
        return TorqFetched(
          status: 200,
          next: {
            seen.append(FileManager.default.fileExists(atPath: destination.path))
            return pieces.isEmpty ? nil : pieces.removeFirst()
          },
          close: {})
      }
    }
    var env = store.env

    env.fetchObject = serving("the wrong bytes")
    XCTAssertEqual(TorqAssets.download(env, url: url, sha256: sha, size: Int64(good.count), to: destination), .hash)
    XCTAssertFalse(FileManager.default.fileExists(atPath: destination.path))
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: store.assetsDirectory.path), [])

    env.fetchObject = serving("the right bytes")
    XCTAssertEqual(TorqAssets.download(env, url: url, sha256: sha, size: Int64(good.count), to: destination), .stored)
    XCTAssertEqual(try Data(contentsOf: destination), good)
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: store.assetsDirectory.path), ["\(sha).png"])
    XCTAssertFalse(seen.contains(true), "the final name appeared before the hash was checked")
  }

  /// Asset store names are a content hash and a lower-case extension, whatever the key's folders and capitals.
  func testAssetStoreNamesComeFromHashesOnly() {
    let sha = String(repeating: "e", count: 64)
    for (key, name) in [
      ("assets/src/a.png", "\(sha).png"), ("assets/Deep/Name.PNG", "\(sha).png"),
      ("fonts/My-Font@2x.OTF", "\(sha).otf"), ("a.b.c.jpeg", "\(sha).jpeg"),
    ] {
      XCTAssertEqual(TorqAssetEntry(key: key, sha256: sha, size: 1, from: "update").fileName, name)
      XCTAssertTrue(TorqAssets.isStoreName(name))
    }
    for key in ["../a.png", "assets/../a.png", "/abs.png", "a b.png", "./a.png", "main.hbc", "a/./b.png", "a/..", "a\n.png"] {
      XCTAssertFalse(TorqAssets.isValidKey(key), key)
    }
    for key in [".hidden.png", "a/.b.png", "assets/node_modules/.pnpm/p@1_q/node_modules/p/a@2x.png", "assets/node_modules/.pnpm/p@1_patch_hash=ab12_q/node_modules/p/a@2x.png", "assets/[metro-watchFolders]/0/node_modules/.pnpm/p@1_q/node_modules/p/a@2x.png", String(repeating: "a", count: 508) + ".png"] {
      XCTAssertTrue(TorqAssets.isValidKey(key), key)
    }
    XCTAssertFalse(TorqAssets.isValidKey(String(repeating: "a", count: 509) + ".png"))
    for name in ["a.png", "../\(sha).png", "\(sha)/x.png", "\(sha).PNG", "\(sha)", ".tmp-1"] {
      XCTAssertFalse(TorqAssets.isStoreName(name), name)
    }
  }

  func testTwoFetchesFromTwoThreadsRunOneAfterTheOther() throws {
    let directory = temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let log = NSMutableArray()
    let logLock = NSLock()
    // Every store step records its thread and waits, so a second fetch that did not wait would interleave.
    let store = try makeStore(directory, current: false) { block in
      logLock.lock()
      log.add(Thread.current.name ?? "?")
      logLock.unlock()
      Thread.sleep(forTimeInterval: 0.15)
      block()
    }
    let group = DispatchGroup()
    for name in ["one", "two"] {
      group.enter()
      let thread = Thread {
        // A manifest that does not parse: the call asks the store twice (the offer, then `endFetching`) and answers.
        XCTAssertEqual(TorqAssets.fetch(store: store, manifest: "nope", signature: "", frameworkId: ""), "invalid")
        group.leave()
      }
      thread.name = name
      thread.start()
    }
    group.wait()
    let names = log as! [String]
    XCTAssertEqual(names.count, 4)
    XCTAssertEqual(names[0], names[1])
    XCTAssertEqual(names[2], names[3])
    XCTAssertNotEqual(names[0], names[2])
  }
}

/// A `state.json` that exists but cannot be read (a locked device) leaves the store off and the files alone.
final class UnreadableStateTests: XCTestCase {
  private let updateId = "0193a5c0-0000-7000-8000-000000000001"

  private func makeStore(_ directory: URL) -> TorqStore {
    TorqStore(
      environment: TorqEnvironment(
        directory: directory,
        config: TorqConfig(
          server: "https://torq.example.workers.dev", appId: "my-app", channel: "production", platform: "ios",
          binaryVersion: "1.0.0", publicKeys: []),
        binaryKey: "1.0.0/1/100", embeddedBytecodeVersion: { 96 }, hasFont: { _ in false }, today: { "2026-12-03" },
        newUUID: { UUID().uuidString.lowercased() }, nowMs: { 1_796_292_000_000 }, framework: "react-native"))
  }

  private func directoryWithUpdate() throws -> URL {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("torq-\(UUID().uuidString)")
    let update = directory.appendingPathComponent("updates/\(updateId)/main.hbc")
    try FileManager.default.createDirectory(at: update.deletingLastPathComponent(), withIntermediateDirectories: true)
    try Data("x".utf8).write(to: update)
    return directory
  }

  private func writeState(_ directory: URL, current: Bool = true) throws {
    let state: [String: Any] = [
      "v": 1, "installId": "install-1", "binaryKey": "1.0.0/1/100", "binaryFrameworkId": NSNull(),
      "current": current
        ? ["id": updateId, "frameworkId": String(repeating: "a", count: 64), "confirmed": true, "attempts": 0]
        : NSNull(),
      "previous": NSNull(), "pending": NSNull(), "failed": ["0193a5c0-0000-7000-8000-000000000009"], "rejected": [],
      "events": [], "lastActiveDay": NSNull(),
    ]
    try JSONSerialization.data(withJSONObject: state).write(to: directory.appendingPathComponent("state.json"))
  }

  func testAnExistingFileThatCannotBeReadKeepsTheUpdatesAndTheStore() throws {
    let directory = try directoryWithUpdate()
    defer { try? FileManager.default.removeItem(at: directory) }
    try writeState(directory)
    let stateFile = directory.appendingPathComponent("state.json")
    let before = try Data(contentsOf: stateFile)
    // The file is there but not readable, as under data protection before the first unlock.
    try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: stateFile.path)
    defer { try? FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: stateFile.path) }
    try XCTSkipIf(FileManager.default.isReadableFile(atPath: stateFile.path), "this user can read a 000 file")

    let store = makeStore(directory)
    XCTAssertTrue(store.unavailable)
    XCTAssertNil(store.beginLaunch())
    XCTAssertFalse(store.launchRan)
    XCTAssertTrue(
      FileManager.default.fileExists(atPath: directory.appendingPathComponent("updates/\(updateId)/main.hbc").path))
    try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: stateFile.path)
    XCTAssertEqual(try Data(contentsOf: stateFile), before)
  }

  func testAStateFileThatIsNotAFileKeepsTheUpdates() throws {
    let directory = try directoryWithUpdate()
    defer { try? FileManager.default.removeItem(at: directory) }
    // A directory in the place of state.json exists and cannot be read as data, with no permission trick.
    try FileManager.default.createDirectory(
      at: directory.appendingPathComponent("state.json"), withIntermediateDirectories: true)
    let store = makeStore(directory)
    XCTAssertTrue(store.unavailable)
    XCTAssertNil(store.beginLaunch())
    XCTAssertFalse(store.markHealthy(ranUpdateId: nil, frameworkId: String(repeating: "a", count: 64)))
    XCTAssertTrue(
      FileManager.default.fileExists(atPath: directory.appendingPathComponent("updates/\(updateId)/main.hbc").path))
    var isDirectory: ObjCBool = false
    XCTAssertTrue(
      FileManager.default.fileExists(
        atPath: directory.appendingPathComponent("state.json").path, isDirectory: &isDirectory))
    XCTAssertTrue(isDirectory.boolValue, "nothing was written over it")
  }

  func testAMissingFileResetsAndDeletesTheUpdates() throws {
    let directory = try directoryWithUpdate()
    defer { try? FileManager.default.removeItem(at: directory) }
    let store = makeStore(directory)
    XCTAssertFalse(store.unavailable)
    XCTAssertNil(store.beginLaunch())
    XCTAssertTrue(store.launchRan)
    XCTAssertFalse(FileManager.default.fileExists(atPath: directory.appendingPathComponent("updates").path))
  }

  func testBytesThatDoNotDecodeResetAndDeleteTheUpdates() throws {
    let directory = try directoryWithUpdate()
    defer { try? FileManager.default.removeItem(at: directory) }
    try Data("{not json".utf8).write(to: directory.appendingPathComponent("state.json"))
    let store = makeStore(directory)
    XCTAssertFalse(store.unavailable)
    XCTAssertNil(store.beginLaunch())
    XCTAssertFalse(FileManager.default.fileExists(atPath: directory.appendingPathComponent("updates").path))
  }

  func testACurrentUpdateWithNoFileFallsBackAndIsNotFailed() throws {
    let directory = try directoryWithUpdate()
    defer { try? FileManager.default.removeItem(at: directory) }
    try writeState(directory)
    try FileManager.default.removeItem(at: directory.appendingPathComponent("updates/\(updateId)/main.hbc"))
    let store = makeStore(directory)
    XCTAssertNil(store.beginLaunch())
    XCTAssertNil(store.loaded)
    let state = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(store.stateJson().utf8)) as? [String: Any])
    XCTAssertNil(state["current"] as? [String: Any])
    let onDisk = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(contentsOf: directory.appendingPathComponent("state.json"))) as? [String: Any])
    XCTAssertEqual(onDisk["failed"] as? [String], ["0193a5c0-0000-7000-8000-000000000009"])
    XCTAssertEqual((onDisk["events"] as? [Any])?.count, 0, "no failed event for the healthy release")
  }
}

/// `failureSaved` says a failure reached `state.json`; `failed` is updated in memory before the save.
final class FailureSavedTests: XCTestCase {
  private let updateId = "0193a5c0-0000-7000-8000-000000000001"
  private let frameworkId = String(repeating: "a", count: 64)

  private func makeStore(_ directory: URL, failing: SaveSwitch) throws -> TorqStore {
    let update = directory.appendingPathComponent("updates/\(updateId)/main.hbc")
    try FileManager.default.createDirectory(at: update.deletingLastPathComponent(), withIntermediateDirectories: true)
    try Data("x".utf8).write(to: update)
    let state: [String: Any] = [
      "v": 1, "installId": "install-1", "binaryKey": "1.0.0/1/100", "binaryFrameworkId": NSNull(),
      "current": ["id": updateId, "frameworkId": frameworkId, "confirmed": false, "attempts": 0],
      "previous": NSNull(), "pending": NSNull(), "failed": [], "rejected": [], "events": [], "lastActiveDay": NSNull(),
    ]
    try JSONSerialization.data(withJSONObject: state).write(to: directory.appendingPathComponent("state.json"))
    return TorqStore(
      environment: TorqEnvironment(
        directory: directory,
        config: TorqConfig(
          server: "https://torq.example.workers.dev", appId: "my-app", channel: "production", platform: "ios",
          binaryVersion: "1.0.0", publicKeys: []),
        binaryKey: "1.0.0/1/100", embeddedBytecodeVersion: { 96 }, hasFont: { _ in false }, today: { "2026-12-03" },
        newUUID: { UUID().uuidString.lowercased() }, nowMs: { 1_796_292_000_000 }, framework: "react-native",
        writeState: { data, url in
          if failing.failing { throw CocoaError(.fileWriteUnknown) }
          try data.write(to: url, options: .atomic)
        }))
  }

  private func withStore(failing: Bool, _ body: (TorqStore, SaveSwitch) throws -> Void) throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("torq-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: directory) }
    let save = SaveSwitch()
    let store = try makeStore(directory, failing: save)
    XCTAssertEqual(store.beginLaunch(), "updates/\(updateId)/main.hbc")
    save.failing = failing
    try body(store, save)
  }

  func testAFailedSaveLeavesTheFailureUnsaved() throws {
    try withStore(failing: true) { store, _ in
      XCTAssertFalse(store.reportFailure(reason: "js_error"))
      XCTAssertTrue(store.state.failed.contains(updateId), "marked in memory")
      XCTAssertNil(store.failureSaved)
    }
  }

  func testASavedFailureIsRecorded() throws {
    try withStore(failing: false) { store, _ in
      XCTAssertTrue(store.reportFailure(reason: "js_error"))
      XCTAssertEqual(store.failureSaved, updateId)
    }
  }

  /// What `TorqFatal.respond()` asks of the decision, read from the store's real fields.
  private func fatalAction(_ store: TorqStore, loadFailureSeen: Bool = false) -> TorqFatalAction {
    TorqFatalAction.decide(store: store, loadFailureSeen: loadFailureSeen)
  }

  func testAFatalErrorBeforeAnyReportRollsBack() throws {
    try withStore(failing: false) { store, _ in
      XCTAssertEqual(fatalAction(store), .rollBack(reason: "js_error"))
      XCTAssertEqual(fatalAction(store, loadFailureSeen: true), .rollBack(reason: "load_error"))
    }
  }

  func testAFatalErrorAfterASavedFailureIsSwallowed() throws {
    try withStore(failing: false) { store, _ in
      XCTAssertTrue(store.reportFailure(reason: "js_error"))
      XCTAssertEqual(fatalAction(store), .swallow)
    }
  }

  func testAFatalErrorAfterAFailedSaveIsHandedOn() throws {
    try withStore(failing: true) { store, _ in
      XCTAssertFalse(store.reportFailure(reason: "js_error"))
      XCTAssertNil(store.failureSaved)
      XCTAssertNotEqual(store.state.current?.id, updateId, "current moved off the loaded update in memory")
      XCTAssertEqual(fatalAction(store), .handOn)
    }
  }

  func testAFatalErrorAfterAHookMissIsHandedOn() throws {
    try withStore(failing: false) { store, _ in
      XCTAssertTrue(store.markHealthy(ranUpdateId: "other", frameworkId: frameworkId))
      XCTAssertNil(store.failureSaved)
      XCTAssertEqual(fatalAction(store), .handOn)
    }
  }

  func testALaterSuccessfulSaveDoesNotMakeAnUnsavedFailureSaved() throws {
    try withStore(failing: true) { store, save in
      XCTAssertFalse(store.reportFailure(reason: "js_error"))
      save.failing = false
      store.reportEvent("{\"event\":\"js_error\"}")
      XCTAssertNil(store.failureSaved)
    }
  }

  func testASavedHookMissDoesNotSetIt() throws {
    try withStore(failing: false) { store, _ in
      XCTAssertTrue(store.markHealthy(ranUpdateId: "other", frameworkId: frameworkId))
      XCTAssertTrue(store.state.failed.contains(updateId), "rolled back")
      XCTAssertNil(store.failureSaved, "no reload follows a hook miss")
    }
  }
}

/// What JavaScript reads for the launch request's `bytecodeVersion` (reported-bytecode.md).
final class ReportedBytecodeTests: XCTestCase {
  private func makeStore(_ directory: URL, version: @escaping () -> UInt32?) -> TorqStore {
    TorqStore(
      environment: TorqEnvironment(
        directory: directory,
        config: TorqConfig(
          server: "https://torq.example.workers.dev", appId: "my-app", channel: "production", platform: "ios",
          binaryVersion: "1.0.0", publicKeys: []),
        binaryKey: "1.0.0/1/100", embeddedBytecodeVersion: version, hasFont: { _ in false },
        today: { "2026-12-03" }, newUUID: { UUID().uuidString.lowercased() }, nowMs: { 1_796_292_000_000 }))
  }

  private func config(_ store: TorqStore) throws -> [String: Any] {
    let state = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(store.stateJson().utf8)) as? [String: Any])
    return try XCTUnwrap(state["config"] as? [String: Any])
  }

  func testTheConfigCarriesTheEmbeddedVersion() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("torq-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: directory) }
    XCTAssertEqual(try config(makeStore(directory, version: { 99 }))["bytecodeVersion"] as? Int, 99)
  }

  func testTheConfigLeavesItOutWithNoEmbeddedBundle() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("torq-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: directory) }
    XCTAssertNil(try config(makeStore(directory, version: { nil }))["bytecodeVersion"])
  }

  func testTheEmbeddedBundleIsReadOnce() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("torq-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: directory) }
    var reads = 0
    let store = makeStore(directory) {
      reads += 1
      return 99
    }
    _ = store.stateJson()
    _ = store.stateJson()
    XCTAssertEqual(store.embeddedVersion, 99)
    XCTAssertEqual(reads, 1)
  }
}


/// `loadIgnored`: a load error from a scene that connects later fails nothing (nitro-ui-torq's launch chain).
final class LoadIgnoredTests: XCTestCase {
  private let updateId = "0193a5c0-0000-7000-8000-000000000001"

  private func makeStore(_ directory: URL, confirmed: Bool) throws -> TorqStore {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let state: [String: Any] = [
      "v": 1, "installId": "install-1", "binaryKey": "1.0.0/1/100", "binaryFrameworkId": NSNull(),
      "current": ["id": updateId, "frameworkId": String(repeating: "a", count: 64), "confirmed": confirmed, "attempts": 0],
      "previous": NSNull(), "pending": NSNull(), "failed": [], "rejected": [], "events": [], "lastActiveDay": NSNull(),
    ]
    try JSONSerialization.data(withJSONObject: state).write(to: directory.appendingPathComponent("state.json"))
    let update = directory.appendingPathComponent("updates/\(updateId)/main.hbc")
    try FileManager.default.createDirectory(at: update.deletingLastPathComponent(), withIntermediateDirectories: true)
    try Data("x".utf8).write(to: update)
    let environment = TorqEnvironment(
      directory: directory,
      config: TorqConfig(
        server: "https://torq.example.workers.dev", appId: "my-app", channel: "production", platform: "ios",
        binaryVersion: "1.0.0", publicKeys: []),
      binaryKey: "1.0.0/1/100", embeddedBytecodeVersion: { 96 }, hasFont: { _ in false }, today: { "2026-12-03" },
      newUUID: { UUID().uuidString.lowercased() }, nowMs: { 1_796_292_000_000 }, framework: "nitroui")
    let store = TorqStore(environment: environment)
    _ = store.beginLaunch()
    return store
  }

  func testAConfirmedUpdateIsNotFailedAndTheErrorIsReported() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("torq-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: directory) }
    let store = try makeStore(directory, confirmed: true)
    XCTAssertEqual(store.loaded, updateId)
    store.loadIgnored(updateId)
    XCTAssertNil(store.loaded)
    XCTAssertEqual(store.state.current?.id, updateId)
    XCTAssertEqual(store.state.current?.confirmed, true)
    XCTAssertEqual(store.state.failed, [])
    XCTAssertEqual(store.state.events.map(\.type), ["js_error"])
    // The embedded bundle that runs now cannot confirm or fail the update.
    XCTAssertFalse(store.markHealthy(ranUpdateId: nil, frameworkId: String(repeating: "a", count: 64)))
    XCTAssertEqual(store.state.failed, [])
    // A reload counts again.
    XCTAssertEqual(store.beginLaunch(), "updates/\(updateId)/main.hbc")
    XCTAssertEqual(store.loaded, updateId)
  }

  func testAnUnconfirmedUpdateIsNeitherFailedNorConfirmed() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("torq-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: directory) }
    let store = try makeStore(directory, confirmed: false)
    store.loadIgnored(updateId)
    _ = store.markHealthy(ranUpdateId: nil, frameworkId: String(repeating: "a", count: 64))
    XCTAssertEqual(store.state.current?.confirmed, false)
    XCTAssertEqual(store.state.failed, [])
    // It never finished its health window, so the next launch fails it as not_marked.
    let next = TorqStore(environment: store.env)
    XCTAssertNil(next.beginLaunch())
    XCTAssertEqual(next.state.failed, [updateId])
    XCTAssertEqual(next.state.events.last?.type, "failed")
    XCTAssertEqual(next.state.events.last?.reason, "not_marked")
  }
}
