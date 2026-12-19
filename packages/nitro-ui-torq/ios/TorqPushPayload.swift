// Generated from packages/torq-native-core/ios/TorqPushPayload.swift. Edit it there.
import Foundation

/// A push Torq sent, as JavaScript sees it (`PushMessage` in `js/notifications.ts`).
struct TorqPushMessage: Equatable {
  var messageId: String
  var title: String?
  var body: String?
  var url: String?
  var data: [String: String]
  var silent: Bool

  /// The JSON text of the listener callbacks. Missing values are explicit nulls.
  var json: String {
    let object: [String: Any] = [
      "messageId": messageId,
      "title": title.map { $0 as Any } ?? NSNull(),
      "body": body.map { $0 as Any } ?? NSNull(),
      "url": url.map { $0 as Any } ?? NSNull(),
      "data": data,
      "silent": silent,
    ]
    guard let bytes = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return "{}" }
    return String(decoding: bytes, as: UTF8.self)
  }
}

/// Parses a push into a `TorqPushMessage`. Pure: no system types, so tests run it on any platform.
enum TorqPushPayload {
  /// The longest message id the server writes (a ULID is 26 characters).
  static let maxMessageIdLength = 64

  /// A push the Torq server sent has `torq.m` (the message id) and, when the step has a link, `torq.u`. Anything
  /// else answers nil: it is another sender's, and Torq leaves it alone.
  static func parse(userInfo: [AnyHashable: Any]) -> TorqPushMessage? {
    guard let torq = userInfo["torq"] as? [String: Any],
      let id = torq["m"] as? String, !id.isEmpty, id.count <= maxMessageIdLength
    else { return nil }
    var title: String?
    var body: String?
    var silent = false
    let aps = userInfo["aps"] as? [String: Any]
    if let alert = aps?["alert"] as? [String: Any] {
      title = alert["title"] as? String
      body = alert["body"] as? String
    } else if let alert = aps?["alert"] as? String {
      body = alert
    } else {
      // No alert: a push that wakes the app and shows nothing is silent when it asks for a background fetch.
      silent = (aps?["content-available"] as? NSNumber)?.intValue == 1
    }
    let url = (torq["u"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    return TorqPushMessage(messageId: id, title: title, body: body, url: url, data: [:], silent: silent)
  }
}

/// The last 200 message ids a process handled, so a message that arrives twice (a foreground push, then its tap; a retry
/// after a restart that sent again with the same collapse id) is handled once.
struct TorqMessageRing {
  static let capacity = 200
  private var order: [String] = []
  private var seen: Set<String> = []

  /// True when `id` is new (and now remembered), false when the ring already holds it.
  mutating func add(_ id: String) -> Bool {
    if seen.contains(id) { return false }
    seen.insert(id)
    order.append(id)
    if order.count > Self.capacity { seen.remove(order.removeFirst()) }
    return true
  }
}
