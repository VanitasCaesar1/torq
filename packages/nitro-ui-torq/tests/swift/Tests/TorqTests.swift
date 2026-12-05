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

final class VectorTests: XCTestCase {
  func testBeginLaunchVectors() throws { try run("begin-launch") }
  func testOperationVectors() throws { try run("operations") }
  func testStageUpdateVectors() throws { try run("stage-update") }
  func testAnnouncementVectors() throws { try run("announcements") }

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
    let stateURL = directory.appendingPathComponent("state.json")
    if let stateFile = vector["stateFile"] as? [String: Any] {
      if let json = stateFile["json"] {
        try JSONSerialization.data(withJSONObject: json).write(to: stateURL)
      } else if let raw = stateFile["raw"] as? String {
        try Data(raw.utf8).write(to: stateURL)
      }
    }

    let configJSON = defaults["config"] as! [String: Any]
    let config = TorqConfig(
      server: configJSON["server"] as! String, appId: configJSON["appId"] as! String,
      channel: configJSON["channel"] as! String, platform: configJSON["platform"] as! String,
      binaryVersion: configJSON["binaryVersion"] as! String, publicKeys: configJSON["publicKeys"] as! [String])
    let fonts = Set(defaults["fonts"] as! [String])
    let embeddedVersion = UInt32(defaults["embeddedBytecodeVersion"] as! Int)
    var counter = 0
    let nowMs = Int64((vector["nowMs"] as? NSNumber ?? defaults["nowMs"] as! NSNumber).int64Value)
    let environment = TorqEnvironment(
      directory: directory, config: config,
      binaryKey: (vector["binaryKey"] as? String) ?? (defaults["binaryKey"] as! String),
      embeddedBytecodeVersion: { embeddedVersion },
      hasFont: { fonts.contains($0) },
      today: { (vector["today"] as? String) ?? (defaults["today"] as! String) },
      newUUID: {
        counter += 1
        return "00000000-0000-4000-8000-" + String(format: "%012d", counter)
      },
      nowMs: { nowMs })
    let store = TorqStore(environment: environment)

    for step in vector["steps"] as! [[String: Any]] {
      let result: Any? = perform(step, on: store)
      if let expected = step["returnsJson"] {
        let text = try XCTUnwrap(result as? String, "\(name): \(step["op"]!) should return text")
        let actual = try JSONSerialization.jsonObject(with: Data(text.utf8))
        XCTAssertEqual(actual as? NSArray, expected as? NSArray, "\(name): \(step["op"]!) return value")
      }
      if let expected = step["returns"] {
        if expected is NSNull {
          XCTAssertNil(result, "\(name): \(step["op"]!) should return nil")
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
      return store.beginLaunch()
    case "loadFailed":
      return store.loadFailed(step["id"] as! String)
    case "markHealthy":
      store.markHealthy(ranUpdateId: step["ranUpdateId"] as? String, frameworkId: step["frameworkId"] as! String)
    case "reportFailure":
      store.reportFailure(reason: step["reason"] as! String)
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
    case "stageUpdate":
      let bundle = Data(base64Encoded: step["bundleBase64"] as! String) ?? Data()
      return store.stageUpdate(
        manifest: step["manifest"] as! String, signature: step["signature"] as! String, bundle: bundle,
        frameworkId: step["frameworkId"] as! String)
    default:
      XCTFail("unknown op \(step["op"]!)")
    }
    return nil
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
