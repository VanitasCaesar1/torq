// Generated from packages/torq-native-core/ios/TorqNotifications.swift. Edit it there.
import Foundation
import UserNotifications

#if canImport(UIKit)
  import UIKit
#endif

/// Calls into JavaScript for one kind of event (notifications.md, section 7, "Native callbacks"). Events that arrive while
/// no listener is added wait in a short queue, and the next listener gets them first. JavaScript removes its listener
/// when the runtime reloads (an update applying), so the queue also covers the gap until the new runtime adds one.
///
/// A hub has one listener: each JavaScript runtime adds one of each kind. A runtime that goes away without removing its
/// listener (a development reload, a reload native started) would otherwise keep the seat, and taps would go to its dead
/// callback and never queue. So a new listener replaces the old one.
final class TorqEventHub: @unchecked Sendable {
  /// The most events kept while no listener exists. A push that arrives later than this many forgets the oldest.
  static let maxQueued = 50

  private let lock = NSLock()
  private var listeners: [Int: (String) -> Void] = [:]
  private var counter = 0
  private var queue: [String] = []

  /// Adds the listener (it replaces any earlier one), gives it the queued events, and returns the function that removes it.
  func add(_ listener: @escaping (String) -> Void) -> () -> Void {
    lock.lock()
    counter += 1
    let id = counter
    listeners = [id: listener]
    let waiting = queue
    queue = []
    lock.unlock()
    for json in waiting { listener(json) }
    return { [weak self] in
      guard let self else { return }
      self.lock.lock()
      self.listeners[id] = nil
      self.lock.unlock()
    }
  }

  func emit(_ json: String) {
    lock.lock()
    let current = Array(listeners.values)
    if current.isEmpty {
      queue.append(json)
      if queue.count > Self.maxQueued { queue.removeFirst() }
    }
    lock.unlock()
    for listener in current { listener(json) }
  }

  var listenerCount: Int {
    lock.lock()
    defer { lock.unlock() }
    return listeners.count
  }
}

/// The APNs environment this build registers with (notifications.md, section 7, "APNs environment").
enum TorqApnsEnvironment {
  /// `development` or `production`. A build with an `embedded.mobileprovision` (development, Ad Hoc and Enterprise) says
  /// in its `aps-environment` entitlement; a parse failure falls back to `production`. A build without one is signed by
  /// Apple for the App Store or TestFlight, which is `production`. A simulator is `development`.
  static func environment(profile: Data?, isSimulator: Bool) -> String {
    if isSimulator { return "development" }
    guard let profile else { return "production" }
    return entitlement(in: profile) ?? "production"
  }

  /// The profile is a signed (CMS) file with an XML property list inside. Reading it is not a documented API: find the
  /// list by its markers rather than parsing the signature.
  static func entitlement(in profile: Data) -> String? {
    let start = Data("<?xml".utf8)
    let end = Data("</plist>".utf8)
    guard let from = profile.range(of: start),
      let to = profile.range(of: end, in: from.lowerBound..<profile.endIndex)
    else { return nil }
    let plist = profile.subdata(in: from.lowerBound..<to.upperBound)
    // `PropertyListDecoder` rather than `PropertyListSerialization`: under C++ interop (NitroUI) the SDK imports that
    // type's `ReadOptions` as `Int`, so the call would not compile in both modes.
    guard let value = (try? PropertyListDecoder().decode(Profile.self, from: plist))?.entitlements.apsEnvironment
    else { return nil }
    return value == "development" || value == "production" ? value : nil
  }

  /// The part of a provisioning profile this reads. A profile has many other keys; they are ignored.
  private struct Profile: Decodable {
    let entitlements: Entitlements

    enum CodingKeys: String, CodingKey { case entitlements = "Entitlements" }

    struct Entitlements: Decodable {
      let apsEnvironment: String?

      enum CodingKeys: String, CodingKey { case apsEnvironment = "aps-environment" }
    }
  }

  /// The running app's environment.
  static var current: String {
    #if targetEnvironment(simulator)
      return "development"
    #else
      let url = Bundle.main.bundleURL.appendingPathComponent("embedded.mobileprovision")
      return environment(profile: try? Data(contentsOf: url), isSimulator: false)
    #endif
  }
}

/// Holds `willPresent` as the system calls it, in a class that does not declare `UNUserNotificationCenterDelegate`.
///
/// The method is written with the option bits as a `UInt` and an explicit selector, not as the protocol's own
/// requirement: NitroUI builds Swift with C++ interop, where the SDK imports `UNNotificationPresentationOptions` as `Int`,
/// so a method typed with it would not match the requirement there and the system would never find it. The system looks
/// the selector up at run time, and an options value is an `NSUInteger` in both modes, so one method serves both. The
/// selector is the SDK's own, `userNotificationCenter:willPresentNotification:withCompletionHandler:`; the Swift label
/// `willPresent` is not part of it, and a wrong name here means the system never calls the delegate (a test compares it
/// with the protocol's).
///
/// It sits in a base class because Swift refuses an `@objc` method whose selector is an optional requirement of a
/// protocol the same class declares but does not satisfy. A subclass inherits the method, so the system still finds it,
/// and `TorqNotifications` answers it by overriding `present`.
class TorqNotificationsBase: NSObject {
  @objc(userNotificationCenter:willPresentNotification:withCompletionHandler:)
  func torqWillPresent(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping @Sendable (UInt) -> Void
  ) {
    present(center, notification, completionHandler)
  }

  /// What `torqWillPresent` does. The base class shows nothing.
  func present(
    _ center: UNUserNotificationCenter, _ notification: UNNotification,
    _ completionHandler: @escaping @Sendable (UInt) -> Void
  ) {
    completionHandler(0)
  }
}

/// Permission, the push token, the notification-center delegate, taps and silent pushes (notifications.md, section 7).
///
/// The app delegate calls `install()` in `application(_:didFinishLaunchingWithOptions:)` before `super`, in every build
/// configuration, so a tap that launched the app is not missed. The class also takes the app delegate's token and
/// background-fetch callbacks. Every method is safe to call from any thread.
final class TorqNotifications: TorqNotificationsBase, UNUserNotificationCenterDelegate, @unchecked Sendable {
  static let shared = TorqNotifications()

  /// The store, for the opt-in flag. Each SDK sets it once it has one.
  nonisolated(unsafe) static var storeProvider: () -> TorqStore? = { nil }

  /// Runs a block where the store may be used: React Native's store queue. The default runs it at once, for an SDK whose
  /// store is used from the thread it is called on (NitroUI's main thread).
  nonisolated(unsafe) static var onStoreThread: (_ body: () -> Void) -> Void = { $0() }

  /// Reads or writes the store on its own thread. Nil when there is no store.
  @discardableResult
  private func withStore<T>(_ body: (TorqStore) -> T) -> T? {
    var result: T?
    Self.onStoreThread {
      if let store = Self.storeProvider() { result = body(store) }
    }
    return result
  }

  /// How long a silent push's background-fetch completion may wait. iOS allows 30 seconds.
  static let backgroundDeadline: TimeInterval = 25

  /// How long `registerForPush` waits for the system's answer before it fails the callers. Android gives up at 30 seconds.
  nonisolated(unsafe) static var registerDeadline: TimeInterval = 30

  /// The system's authorization status. A seam for the tests.
  nonisolated(unsafe) static var authorizationStatus: (@escaping @Sendable (UNAuthorizationStatus) -> Void) -> Void = {
    done in
    UNUserNotificationCenter.current().getNotificationSettings { done($0.authorizationStatus) }
  }

  let tokenEvents = TorqEventHub()
  let receivedEvents = TorqEventHub()
  let openedEvents = TorqEventHub()

  private let lock = NSLock()
  private var installed = false
  /// The delegate that was set before Torq's. Held strongly: `UNUserNotificationCenter` keeps only a weak reference,
  /// so a delegate nobody else owns would be gone as soon as Torq took the seat.
  private var previous: UNUserNotificationCenterDelegate?
  private var token: String?
  private var waiting: [(Result<String, Error>) -> Void] = []
  private var ring = TorqMessageRing()
  private var cachedPermission: String?
  private var foregroundObserver: NSObjectProtocol?

  /// What a foreground push shows. The Info.plist key `TorqForegroundPresentation` lists `banner`, `list`, `sound` and
  /// `badge`; the default is a banner, the list and a sound.
  var foregroundOptions: UNNotificationPresentationOptions = {
    let names = Bundle.main.object(forInfoDictionaryKey: "TorqForegroundPresentation") as? [String]
    guard let names else { return [.banner, .list, .sound] }
    var options: UNNotificationPresentationOptions = []
    for name in names {
      switch name {
      case "banner": options.insert(.banner)
      case "list": options.insert(.list)
      case "sound": options.insert(.sound)
      case "badge": options.insert(.badge)
      default: break
      }
    }
    return options
  }()

  // MARK: Install

  /// Sets Torq as the notification center's delegate and chains the one that was there. Call it once, before `super`.
  static func install() {
    shared.install(center: UNUserNotificationCenter.current())
  }

  func install(center: UNUserNotificationCenter) {
    lock.lock()
    if installed {
      lock.unlock()
      return
    }
    installed = true
    lock.unlock()
    let existing = center.delegate
    if existing !== self { previous = existing }
    center.delegate = self
    refreshPermission { _ in }
    // The user may change the permission in Settings while the app is away: look again when it comes back.
    #if canImport(UIKit) && !os(watchOS)
      foregroundObserver = NotificationCenter.default.addObserver(
        forName: UIApplication.willEnterForegroundNotification, object: nil, queue: nil
      ) { [weak self] _ in self?.refreshPermission { _ in } }
    #endif
    // Apple asks apps to register on every launch once they opted in. The store may not exist yet (the SDK makes it
    // when its loader starts), so the call waits for the next run loop turn and the SDK calls it again when it is ready.
    DispatchQueue.main.async { self.startIfOptedIn() }
  }

  /// Registers for remote notifications when the app opted in. Safe to call more than once.
  func startIfOptedIn() {
    guard withStore({ $0.pushOptedIn }) == true else { return }
    registerForRemoteNotifications()
  }

  private func registerForRemoteNotifications() {
    #if canImport(UIKit) && !os(watchOS)
      DispatchQueue.main.async { UIApplication.shared.registerForRemoteNotifications() }
    #endif
  }

  // MARK: Permission

  /// `granted`, `denied`, `provisional` or `undetermined`. `.ephemeral` (an App Clip) counts as granted.
  static func permissionName(_ status: UNAuthorizationStatus) -> String {
    switch status {
    case .authorized: return "granted"
    case .denied: return "denied"
    case .provisional: return "provisional"
    case .notDetermined: return "undetermined"
    default: return status.rawValue == 4 ? "granted" : "undetermined"
    }
  }

  private func refreshPermission(_ done: @escaping (String) -> Void) {
    Self.authorizationStatus { [self] status in
      let name = Self.permissionName(status)
      lock.lock()
      cachedPermission = name
      lock.unlock()
      done(name)
    }
  }

  /// The permission now: asks the system on every call (the answer is a local lookup) and waits up to a second for it. The
  /// user can change it in Settings at any time, so a copy from an earlier call would go stale. When the system does not
  /// answer in time, the last answer is used.
  func permission() -> String {
    let semaphore = DispatchSemaphore(value: 0)
    let box = TorqAnswerBox()
    refreshPermission {
      box.set($0)
      semaphore.signal()
    }
    if semaphore.wait(timeout: .now() + 1) == .success, let answer = box.value { return answer }
    lock.lock()
    defer { lock.unlock() }
    return cachedPermission ?? "undetermined"
  }

  /// Asks the system once, remembers that the app opted in, registers for remote notifications and answers the
  /// permission. `provisional` asks for quiet delivery with no prompt.
  func requestPermission(provisional: Bool, completion: @escaping (String) -> Void) {
    let center = UNUserNotificationCenter.current()
    var options: UNAuthorizationOptions = [.alert, .badge, .sound]
    if provisional { options.insert(.provisional) }
    withStore { $0.setPushOptIn(true) }
    center.requestAuthorization(options: options) { [self] _, _ in
      refreshPermission { name in
        self.registerForRemoteNotifications()
        completion(name)
      }
    }
  }

  // MARK: Token

  /// Registers for remote notifications and answers the token as `PushToken` JSON. A token and silent pushes need no
  /// permission. Fails when the system refuses (for example a build without the push entitlement).
  func registerForPush(completion: @escaping (Result<String, Error>) -> Void) {
    withStore { $0.setPushOptIn(true) }
    // Each caller is answered once: by the token, by the system's failure, or by the deadline, whichever comes first.
    let once = TorqOnceResult(completion)
    lock.lock()
    let known = token
    if known == nil { waiting.append { once.run($0) } }
    lock.unlock()
    if let known {
      once.run(.success(Self.tokenJson(known)))
      return
    }
    registerForRemoteNotifications()
    DispatchQueue.global().asyncAfter(deadline: .now() + Self.registerDeadline) {
      once.run(.failure(TorqNotificationsFailure.registrationTimedOut))
    }
  }

  static func tokenJson(_ token: String, environment: String = TorqApnsEnvironment.current) -> String {
    let object: [String: Any] = ["provider": "apns", "kind": "token", "token": token, "apnsEnvironment": environment]
    guard let bytes = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return "{}" }
    return String(decoding: bytes, as: UTF8.self)
  }

  /// The app delegate's `didRegisterForRemoteNotificationsWithDeviceToken`. The token is never treated as stable: it is
  /// remembered only to avoid telling JavaScript the same one twice in a process.
  func didRegister(deviceToken: Data) {
    let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
    lock.lock()
    let changed = token != hex
    token = hex
    let callbacks = waiting
    waiting = []
    lock.unlock()
    let json = Self.tokenJson(hex)
    for callback in callbacks { callback(.success(json)) }
    if changed { tokenEvents.emit(json) }
  }

  /// The app delegate's `didFailToRegisterForRemoteNotificationsWithError`.
  func didFail(error: Error) {
    lock.lock()
    let callbacks = waiting
    waiting = []
    lock.unlock()
    for callback in callbacks { callback(.failure(error)) }
  }

  // MARK: Pushes

  /// Handles `application(_:didReceiveRemoteNotification:fetchCompletionHandler:)`. Returns false for a push Torq did not
  /// send (`torq.m` missing) and touches nothing: the app handles it. For Torq's own push it records it, tells
  /// JavaScript, and calls `completion` once, within `deadline` seconds (iOS gives the app 30).
  @discardableResult
  func handleRemoteNotification(
    _ userInfo: [AnyHashable: Any], deadline: TimeInterval = TorqNotifications.backgroundDeadline,
    completion: @escaping (_ newData: Bool) -> Void
  ) -> Bool {
    guard let message = TorqPushPayload.parse(userInfo: userInfo) else { return false }
    let once = TorqOnce { completion(true) }
    DispatchQueue.main.asyncAfter(deadline: .now() + deadline) { once.run() }
    receive(message)
    once.run()
    return true
  }

  /// Tells JavaScript about a push that reached the app, once per message id.
  private func receive(_ message: TorqPushMessage) {
    lock.lock()
    let isNew = ring.add(message.messageId)
    lock.unlock()
    if isNew { receivedEvents.emit(message.json) }
  }

  /// `willPresent`: a push that arrives while the app is open. `forward` runs the chained delegate for a push Torq did not
  /// send and answers false when there is none.
  func willPresent(
    userInfo: [AnyHashable: Any],
    forward: (@escaping @Sendable (UNNotificationPresentationOptions) -> Void) -> Bool,
    completion: @escaping @Sendable (UNNotificationPresentationOptions) -> Void
  ) {
    if let message = TorqPushPayload.parse(userInfo: userInfo) {
      receive(message)
      completion(foregroundOptions)
    } else if !forward(completion) {
      completion(foregroundOptions)
    }
  }

  /// `didReceive`: the user tapped a notification. `forward` is as in `willPresent`.
  func didReceive(
    userInfo: [AnyHashable: Any], forward: (@escaping @Sendable () -> Void) -> Bool,
    completion: @escaping @Sendable () -> Void
  ) {
    if let message = TorqPushPayload.parse(userInfo: userInfo) {
      openedEvents.emit(message.json)
      completion()
    } else if !forward(completion) {
      completion()
    }
  }

  // MARK: UNUserNotificationCenterDelegate

  /// `willPresent` as `TorqNotificationsBase.torqWillPresent` hands it over (see there for why it is not the protocol's own
  /// method).
  override func present(
    _ center: UNUserNotificationCenter, _ notification: UNNotification,
    _ completionHandler: @escaping @Sendable (UInt) -> Void
  ) {
    willPresent(
      userInfo: notification.request.content.userInfo,
      forward: { done in
        // The delegate that was there before is called by the same selector. `AnyObject` looks the method up at run time,
        // so this does not name the options type either.
        guard let target = self.previous as AnyObject?, target.responds(to: Self.willPresentSelector) else { return false }
        target.torqWillPresent?(center, willPresent: notification) { done(UNNotificationPresentationOptions(rawValue: $0)) }
        return true
      }, completion: { completionHandler($0.rawValue) })
  }

  static let willPresentSelector = #selector(torqWillPresent(_:willPresent:withCompletionHandler:))

  func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping @Sendable () -> Void
  ) {
    didReceive(
      userInfo: response.notification.request.content.userInfo,
      forward: { done in
        guard let previous = self.previous,
          previous.responds(
            to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:didReceive:withCompletionHandler:)))
        else { return false }
        previous.userNotificationCenter?(center, didReceive: response, withCompletionHandler: done)
        return true
      }, completion: completionHandler)
  }

  // MARK: App delegate forwards

  static func didRegisterForRemoteNotifications(deviceToken: Data) { shared.didRegister(deviceToken: deviceToken) }
  static func didFailToRegisterForRemoteNotifications(error: Error) { shared.didFail(error: error) }

  #if canImport(UIKit) && !os(watchOS)
    /// For `application(_:didReceiveRemoteNotification:fetchCompletionHandler:)`. Returns true when the push was Torq's
    /// and the completion was taken; the app answers its own pushes.
    @discardableResult
    static func application(
      _ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
      fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) -> Bool {
      shared.handleRemoteNotification(userInfo) { newData in completionHandler(newData ? .newData : .noData) }
    }
  #endif
}

/// A push registration the system never answered (no entitlement and no error, a missing network on first launch).
enum TorqNotificationsFailure: Error, LocalizedError {
  case registrationTimedOut

  var errorDescription: String? { "the system did not answer the request for a push token in time" }
}

/// Holds an answer that arrives on another thread.
final class TorqAnswerBox: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: String?

  func set(_ value: String) {
    lock.lock()
    stored = value
    lock.unlock()
  }

  var value: String? {
    lock.lock()
    defer { lock.unlock() }
    return stored
  }
}

/// Delivers one `Result` once, from any thread: the first of a push registration's answers.
final class TorqOnceResult: @unchecked Sendable {
  private let lock = NSLock()
  private var completion: ((Result<String, Error>) -> Void)?

  init(_ completion: @escaping (Result<String, Error>) -> Void) { self.completion = completion }

  func run(_ result: Result<String, Error>) {
    lock.lock()
    let current = completion
    completion = nil
    lock.unlock()
    current?(result)
  }
}

/// Runs its work once, from any thread: the first of a silent push's completion and its deadline.
final class TorqOnce: @unchecked Sendable {
  private let lock = NSLock()
  private var work: (() -> Void)?

  init(_ work: @escaping () -> Void) { self.work = work }

  func run() {
    lock.lock()
    let current = work
    work = nil
    lock.unlock()
    current?()
  }
}
