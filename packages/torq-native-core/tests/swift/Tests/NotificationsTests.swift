import UserNotifications
import XCTest

@testable import TorqCore

private let vectorsDirectory = URL(fileURLWithPath: #filePath)
  .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
  .appendingPathComponent("vectors")

private func vectors() throws -> [String: Any] {
  let data = try Data(contentsOf: vectorsDirectory.appendingPathComponent("notifications.json"))
  return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
}

/// Removes nulls, so a missing key and an explicit null compare equal.
private func normalized(_ value: Any) -> Any {
  if let dictionary = value as? [String: Any] {
    return dictionary.filter { !($0.value is NSNull) }.mapValues(normalized)
  }
  if let array = value as? [Any] { return array.map(normalized) }
  return value
}

private func same(_ a: Any, _ b: Any) -> Bool {
  (normalized(a) as? NSObject) == (normalized(b) as? NSObject)
}

final class PushPayloadVectorTests: XCTestCase {
  func testEveryIosCaseParsesToTheSamePushMessage() throws {
    let cases = try XCTUnwrap(try vectors()["ios"] as? [[String: Any]])
    XCTAssertFalse(cases.isEmpty)
    for item in cases {
      let name = item["name"] as? String ?? "?"
      let userInfo = try XCTUnwrap(item["userInfo"] as? [String: Any])
      let parsed = TorqPushPayload.parse(userInfo: userInfo)
      if item["expected"] is NSNull {
        XCTAssertNil(parsed, name)
        continue
      }
      let message = try XCTUnwrap(parsed, name)
      let json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(message.json.utf8)), name)
      XCTAssertTrue(same(json, try XCTUnwrap(item["expected"])), "\(name): \(message.json)")
    }
  }

  func testTheRingDropsARepeatAndForgetsThe201stOldest() throws {
    let cases = try XCTUnwrap(try vectors()["ring"] as? [[String: Any]])
    XCTAssertFalse(cases.isEmpty)
    for item in cases {
      let name = item["name"] as? String ?? "?"
      let adds = try XCTUnwrap(item["adds"] as? [String])
      let expected = try XCTUnwrap(item["expected"] as? [Bool])
      var ring = TorqMessageRing()
      XCTAssertEqual(adds.map { ring.add($0) }, expected, name)
    }
  }
}

final class NotificationsStoreTests: XCTestCase {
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

  private func temporaryDirectory() -> URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("torq-\(UUID().uuidString)")
  }

  func testTheInstallSecretSurvivesASaveAndLoadAndIsInWhatJavaScriptReads() throws {
    let directory = temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let first = makeStore(directory)
    first.setInstallSecret("s3cret-value")
    let second = makeStore(directory)
    let state = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(second.stateJson().utf8)) as? [String: Any])
    XCTAssertEqual(state["installSecret"] as? String, "s3cret-value")
    XCTAssertEqual(state["installId"] as? String, first.state.installId)
  }

  func testAnEmptySecretClearsIt() throws {
    let directory = temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let store = makeStore(directory)
    store.setInstallSecret("abc")
    store.setInstallSecret("")
    let onDisk = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(contentsOf: directory.appendingPathComponent("state.json"))) as? [String: Any])
    XCTAssertNil(onDisk["installSecret"])
  }

  func testANewInstallIdDropsTheSecret() throws {
    let directory = temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let store = makeStore(directory)
    let old = store.state.installId
    store.setInstallSecret("abc")
    let fresh = store.resetInstallId()
    XCTAssertNotEqual(fresh, old)
    XCTAssertEqual(makeStore(directory).state.installId, fresh)
    XCTAssertNil(makeStore(directory).state.installSecret)
  }

  func testTheOptInSurvivesARestartAndAFileWithoutItReadsAsOff() throws {
    let directory = temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let store = makeStore(directory)
    XCTAssertFalse(store.pushOptedIn)
    store.setPushOptIn(true)
    XCTAssertTrue(makeStore(directory).pushOptedIn)
  }

  func testAnUnreadableSecretOrFlagDoesNotDropTheUpdateFields() throws {
    let directory = temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let store = makeStore(directory)
    let id = store.state.installId
    store.setInstallSecret("x")
    let file = directory.appendingPathComponent("state.json")
    var object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
    object["installSecret"] = 5
    object["pushOptIn"] = "yes"
    try JSONSerialization.data(withJSONObject: object).write(to: file)
    let reloaded = makeStore(directory)
    XCTAssertEqual(reloaded.state.installId, id)
    XCTAssertNil(reloaded.state.installSecret)
    XCTAssertFalse(reloaded.pushOptedIn)
  }
}

final class EventHubTests: XCTestCase {
  func testEventsBeforeAListenerWaitAndReachTheNextOne() {
    let hub = TorqEventHub()
    hub.emit("a")
    hub.emit("b")
    var got: [String] = []
    _ = hub.add { got.append($0) }
    XCTAssertEqual(got, ["a", "b"])
    hub.emit("c")
    XCTAssertEqual(got, ["a", "b", "c"])
  }

  func testARemovedListenerGetsNothingAndEventsQueueAgainForTheNext() {
    let hub = TorqEventHub()
    var first: [String] = []
    let remove = hub.add { first.append($0) }
    hub.emit("a")
    remove()
    hub.emit("b")
    XCTAssertEqual(first, ["a"])
    var second: [String] = []
    _ = hub.add { second.append($0) }
    XCTAssertEqual(second, ["b"])
  }

  func testTheQueueKeepsTheNewest() {
    let hub = TorqEventHub()
    for n in 0..<(TorqEventHub.maxQueued + 5) { hub.emit("m\(n)") }
    var got: [String] = []
    _ = hub.add { got.append($0) }
    XCTAssertEqual(got.count, TorqEventHub.maxQueued)
    XCTAssertEqual(got.first, "m5")
  }
}

final class EventHubReplacementTests: XCTestCase {
  func testANewListenerReplacesTheOldOneAndTheOldRemoverLeavesTheNewOneAlone() {
    // A runtime that went away without removing its listener must not keep the seat.
    let hub = TorqEventHub()
    var dead: [String] = []
    let removeDead = hub.add { dead.append($0) }
    var live: [String] = []
    _ = hub.add { live.append($0) }
    hub.emit("a")
    removeDead()
    hub.emit("b")
    XCTAssertEqual(dead, [])
    XCTAssertEqual(live, ["a", "b"])
    XCTAssertEqual(hub.listenerCount, 1)
  }

  func testAfterTheLiveListenerIsRemovedEventsQueueAgain() {
    let hub = TorqEventHub()
    _ = hub.add { _ in }
    var live: [String] = []
    let remove = hub.add { live.append($0) }
    remove()
    hub.emit("tap")
    var next: [String] = []
    _ = hub.add { next.append($0) }
    XCTAssertEqual(next, ["tap"])
  }
}

final class PermissionAndRegistrationTests: XCTestCase {
  func testPermissionAsksTheSystemOnEveryCallSoAChangeInSettingsIsSeen() {
    let original = TorqNotifications.authorizationStatus
    defer { TorqNotifications.authorizationStatus = original }
    nonisolated(unsafe) var status: UNAuthorizationStatus = .notDetermined
    TorqNotifications.authorizationStatus = { done in done(status) }
    let center = TorqNotifications()
    XCTAssertEqual(center.permission(), "undetermined")
    status = .authorized
    XCTAssertEqual(center.permission(), "granted")
    status = .denied
    XCTAssertEqual(center.permission(), "denied")
  }

  func testPermissionFallsBackToTheLastAnswerWhenTheSystemDoesNotAnswerInTime() {
    let original = TorqNotifications.authorizationStatus
    defer { TorqNotifications.authorizationStatus = original }
    nonisolated(unsafe) var answers = true
    TorqNotifications.authorizationStatus = { done in if answers { done(.provisional) } }
    let center = TorqNotifications()
    XCTAssertEqual(center.permission(), "provisional")
    answers = false
    XCTAssertEqual(center.permission(), "provisional")
  }

  func testRegisterForPushFailsWhenTheSystemNeverAnswers() {
    let original = TorqNotifications.registerDeadline
    TorqNotifications.registerDeadline = 0.05
    defer { TorqNotifications.registerDeadline = original }
    let center = TorqNotifications()
    let failed = expectation(description: "the caller is told")
    nonisolated(unsafe) var calls = 0
    center.registerForPush { result in
      calls += 1
      if case .failure(let error) = result, error is TorqNotificationsFailure { failed.fulfill() }
    }
    wait(for: [failed], timeout: 2)
    // A token that comes late does not answer the same caller twice.
    center.didRegister(deviceToken: Data([0xab, 0x01]))
    XCTAssertEqual(calls, 1)
  }

  func testATokenBeforeTheDeadlineAnswersOnceAndTheDeadlineSaysNothing() {
    let original = TorqNotifications.registerDeadline
    TorqNotifications.registerDeadline = 0.1
    defer { TorqNotifications.registerDeadline = original }
    let center = TorqNotifications()
    let answered = expectation(description: "the token")
    nonisolated(unsafe) var results: [String] = []
    center.registerForPush { result in
      if case .success(let json) = result { results.append(json) }
      if case .failure = result { results.append("failure") }
      answered.fulfill()
    }
    center.didRegister(deviceToken: Data([0xab, 0x01]))
    wait(for: [answered], timeout: 2)
    Thread.sleep(forTimeInterval: 0.3)
    XCTAssertEqual(results.count, 1)
    XCTAssertTrue(results[0].contains("ab01"))
  }

  func testASystemFailureBeatsTheDeadline() {
    let center = TorqNotifications()
    let failed = expectation(description: "the failure")
    nonisolated(unsafe) var seen: [String] = []
    center.registerForPush { result in
      if case .failure(let error) = result { seen.append("\(error)") }
      failed.fulfill()
    }
    struct Refused: Error {}
    center.didFail(error: Refused())
    wait(for: [failed], timeout: 2)
    XCTAssertEqual(seen.count, 1)
    XCTAssertTrue(seen[0].contains("Refused"))
  }
}

final class DelegateTests: XCTestCase {
  private let torqPush: [AnyHashable: Any] = [
    "aps": ["alert": ["title": "Hi"]], "torq": ["m": "01HZZZZZZZZZZZZZZZZZZZZZZZ"],
  ]
  private let foreignPush: [AnyHashable: Any] = ["aps": ["alert": ["title": "Other"]], "other": ["id": 1]]

  /// `willPresent` is written without the SDK's option type (it differs under C++ interop), so the compiler does not
  /// check it against the protocol. The system calls the delegate by the protocol's selector, so compare against the
  /// SDK's own, not a hand-typed string: a wrong `@objc` name would silently stop foreground pushes.
  func testTheSystemFindsWillPresentBySelector() {
    let sdk = #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:willPresent:withCompletionHandler:))
    XCTAssertEqual(NSStringFromSelector(sdk), "userNotificationCenter:willPresentNotification:withCompletionHandler:")
    XCTAssertTrue(TorqNotifications().responds(to: sdk))
    XCTAssertEqual(TorqNotifications.willPresentSelector, sdk)
  }

  func testTheSystemFindsDidReceiveBySelector() {
    let sdk = #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:didReceive:withCompletionHandler:))
    XCTAssertTrue(TorqNotifications().responds(to: sdk))
  }

  /// A delegate chained before Torq's implements the protocol's own method; Torq looks it up by the selector it
  /// forwards with, so that one must find it.
  func testAChainedDelegateIsFoundByTheForwardingSelector() {
    final class Chained: NSObject, UNUserNotificationCenterDelegate {
      func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
      ) { completionHandler([.badge]) }
    }
    XCTAssertTrue(Chained().responds(to: TorqNotifications.willPresentSelector))
  }

  func testAPushWithoutTorqMGoesToTheChainedDelegate() {
    let center = TorqNotifications()
    var forwarded = 0
    var answered: UNNotificationPresentationOptions?
    center.willPresent(
      userInfo: foreignPush,
      forward: { done in
        forwarded += 1
        done([.badge])
        return true
      }, completion: { answered = $0 })
    XCTAssertEqual(forwarded, 1)
    XCTAssertEqual(answered, [.badge])
    XCTAssertEqual(center.receivedEvents.listenerCount, 0)
  }

  func testAForeignPushWithNoChainedDelegateUsesTheConfiguredOptions() {
    let center = TorqNotifications()
    center.foregroundOptions = [.list]
    var answered: UNNotificationPresentationOptions?
    center.willPresent(userInfo: foreignPush, forward: { _ in false }, completion: { answered = $0 })
    XCTAssertEqual(answered, [.list])
  }

  func testATorqPushIsNotForwardedAndReachesJavaScriptOnce() {
    let center = TorqNotifications()
    var seen: [String] = []
    _ = center.receivedEvents.add { seen.append($0) }
    var forwarded = false
    var answered: UNNotificationPresentationOptions?
    for _ in 0..<2 {
      center.willPresent(
        userInfo: torqPush, forward: { _ in forwarded = true; return true }, completion: { answered = $0 })
    }
    XCTAssertFalse(forwarded)
    XCTAssertEqual(answered, center.foregroundOptions)
    XCTAssertEqual(seen.count, 1)
  }

  func testATapOnAForeignNotificationGoesToTheChainedDelegateAndATorqTapIsQueuedForJavaScript() {
    let center = TorqNotifications()
    var forwarded = 0
    center.didReceive(userInfo: foreignPush, forward: { done in forwarded += 1; done(); return true }, completion: {})
    XCTAssertEqual(forwarded, 1)
    XCTAssertEqual(center.openedEvents.listenerCount, 0)

    var completed = 0
    center.didReceive(userInfo: torqPush, forward: { _ in forwarded += 1; return true }, completion: { completed += 1 })
    XCTAssertEqual(forwarded, 1)
    XCTAssertEqual(completed, 1)
    // The tap arrived with no listener: it waits for the next one.
    var got: [String] = []
    _ = center.openedEvents.add { got.append($0) }
    XCTAssertEqual(got.count, 1)
    XCTAssertTrue(got[0].contains("01HZZZZZZZZZZZZZZZZZZZZZZZ"))
  }

  func testAForeignSilentPushIsLeftToTheApp() {
    let center = TorqNotifications()
    var called = false
    let handled = center.handleRemoteNotification(["aps": ["content-available": 1]]) { _ in called = true }
    XCTAssertFalse(handled)
    XCTAssertFalse(called)
  }

  func testASilentTorqPushCompletesOnceWithinTheDeadline() {
    let center = TorqNotifications()
    var seen: [String] = []
    _ = center.receivedEvents.add { seen.append($0) }
    let completed = expectation(description: "completion")
    var results: [Bool] = []
    let handled = center.handleRemoteNotification(
      ["aps": ["content-available": 1], "torq": ["m": "silent-1"]], deadline: 0.05
    ) { newData in
      results.append(newData)
      completed.fulfill()
    }
    XCTAssertTrue(handled)
    wait(for: [completed], timeout: 1)
    // The deadline fires after the completion ran: it must not run it again.
    let later = expectation(description: "deadline passed")
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { later.fulfill() }
    wait(for: [later], timeout: 1)
    XCTAssertEqual(results, [true])
    XCTAssertEqual(seen.count, 1)
    XCTAssertTrue(seen[0].contains("\"silent\":true"))
  }

  func testTheBackgroundDeadlineIsUnderIOSsThirtySeconds() {
    XCTAssertEqual(TorqNotifications.backgroundDeadline, 25)
  }

  func testPermissionNames() {
    XCTAssertEqual(TorqNotifications.permissionName(.authorized), "granted")
    XCTAssertEqual(TorqNotifications.permissionName(.denied), "denied")
    XCTAssertEqual(TorqNotifications.permissionName(.provisional), "provisional")
    XCTAssertEqual(TorqNotifications.permissionName(.notDetermined), "undetermined")
  }

  func testATokenIsHexAndReachesJavaScriptOnlyWhenItChanges() {
    let center = TorqNotifications()
    var seen: [String] = []
    _ = center.tokenEvents.add { seen.append($0) }
    center.didRegister(deviceToken: Data([0xab, 0x01, 0xff]))
    center.didRegister(deviceToken: Data([0xab, 0x01, 0xff]))
    center.didRegister(deviceToken: Data([0x00, 0x02]))
    XCTAssertEqual(seen.count, 2)
    XCTAssertTrue(seen[0].contains("\"token\":\"ab01ff\""))
    XCTAssertTrue(seen[0].contains("\"provider\":\"apns\""))
    XCTAssertTrue(seen[0].contains("\"kind\":\"token\""))
    XCTAssertTrue(seen[1].contains("\"token\":\"0002\""))
  }

  func testRegisterForPushAnswersWhenTheSystemHandsTheToken() {
    let center = TorqNotifications()
    var result: Result<String, Error>?
    center.registerForPush { result = $0 }
    XCTAssertNil(result)
    center.didRegister(deviceToken: Data([0x01]))
    XCTAssertTrue((try? result?.get())?.contains("\"token\":\"01\"") == true)
    var again: Result<String, Error>?
    center.registerForPush { again = $0 }
    XCTAssertNotNil(again)
  }

  func testAFailedRegistrationFailsTheWaitingCall() {
    let center = TorqNotifications()
    var result: Result<String, Error>?
    center.registerForPush { result = $0 }
    center.didFail(error: NSError(domain: "t", code: 1))
    if case .failure = result {} else { XCTFail("expected a failure") }
  }
}

final class ApnsEnvironmentTests: XCTestCase {
  /// A provisioning profile is a signed blob with an XML property list inside. These stand in for one: binary bytes
  /// before and after the list, as the signature leaves them.
  private func profile(environment: String?) -> Data {
    let entitlements = environment.map { "<key>aps-environment</key><string>\($0)</string>" } ?? ""
    let plist = """
      <?xml version="1.0" encoding="UTF-8"?>
      <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
      <plist version="1.0"><dict><key>Name</key><string>Test</string>
      <key>Entitlements</key><dict>\(entitlements)<key>application-identifier</key><string>T.com.example</string></dict>
      </dict></plist>
      """
    return Data([0x30, 0x82, 0xff, 0x00, 0x01]) + Data(plist.utf8) + Data([0x00, 0x9f, 0x30, 0x82])
  }

  func testADevelopmentProfileReadsDevelopment() {
    XCTAssertEqual(TorqApnsEnvironment.environment(profile: profile(environment: "development"), isSimulator: false), "development")
  }

  func testAProductionProfileReadsProduction() {
    XCTAssertEqual(TorqApnsEnvironment.environment(profile: profile(environment: "production"), isSimulator: false), "production")
  }

  func testABuildWithNoProfileIsProduction() {
    XCTAssertEqual(TorqApnsEnvironment.environment(profile: nil, isSimulator: false), "production")
  }

  func testAProfileThatCannotBeParsedFallsBackToProduction() {
    XCTAssertEqual(TorqApnsEnvironment.environment(profile: Data([1, 2, 3]), isSimulator: false), "production")
    XCTAssertEqual(TorqApnsEnvironment.environment(profile: profile(environment: nil), isSimulator: false), "production")
    XCTAssertEqual(
      TorqApnsEnvironment.environment(profile: profile(environment: "elsewhere"), isSimulator: false), "production")
  }

  func testAnEnvironmentThatIsNotAStringFallsBackToProduction() {
    let plist = """
      <?xml version="1.0" encoding="UTF-8"?>
      <plist version="1.0"><dict><key>Entitlements</key><dict><key>aps-environment</key><true/></dict></dict></plist>
      """
    XCTAssertEqual(TorqApnsEnvironment.environment(profile: Data(plist.utf8), isSimulator: false), "production")
  }

  func testASimulatorIsDevelopment() {
    XCTAssertEqual(TorqApnsEnvironment.environment(profile: nil, isSimulator: true), "development")
    XCTAssertEqual(TorqApnsEnvironment.environment(profile: profile(environment: "production"), isSimulator: true), "development")
  }
}
