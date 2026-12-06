import Foundation

struct TorqEnvironment {
  var directory: URL
  var config: TorqConfig
  var binaryKey: String
  var embeddedBytecodeVersion: () -> UInt32?
  var hasFont: (String) -> Bool
  var today: () -> String
  var newUUID: () -> String
  /// Epoch milliseconds, for `rejected` entries.
  var nowMs: () -> Int64
}

struct BundleRef: Codable, Equatable {
  var id: String
  var frameworkId: String
}

struct CurrentBundle: Codable, Equatable {
  var id: String
  var frameworkId: String
  var confirmed: Bool
  var attempts: Int
}

/// An update whose download failed its hash check. JavaScript sends its id as failed for 24 hours.
struct RejectedUpdate: Codable, Equatable {
  var id: String
  var at: Int64
}

struct TorqEvent: Codable, Equatable {
  var id: String
  var type: String
  var updateId: String
  var reason: String?
  var day: String
}

/// A message from a launch response. `endsAt` is the text the server sent; JavaScript compares it with the clock.
struct Announcement: Codable, Equatable {
  var id: String
  var title: String
  var body: String
  var url: String?
  var endsAt: String?
}

/// `state.json`. Nullable fields are written as explicit nulls.
struct TorqState: Codable, Equatable {
  var v: Int
  var installId: String
  var binaryKey: String
  var binaryFrameworkId: String?
  var current: CurrentBundle?
  var previous: BundleRef?
  var pending: BundleRef?
  var failed: [String]
  var rejected: [RejectedUpdate]
  var events: [TorqEvent]
  var lastActiveDay: String?
  /// The announcements of the last launch response, and the ids the user dismissed. Both are left out of the file
  /// while empty, and a value that cannot be read counts as empty: they never decide whether the update fields load.
  var announcements: [Announcement]
  var dismissedAnnouncements: [String]

  enum CodingKeys: String, CodingKey {
    case v, installId, binaryKey, binaryFrameworkId, current, previous, pending, failed, rejected, events, lastActiveDay
    case announcements, dismissedAnnouncements
  }

  init(
    v: Int, installId: String, binaryKey: String, binaryFrameworkId: String?, current: CurrentBundle?,
    previous: BundleRef?, pending: BundleRef?, failed: [String], rejected: [RejectedUpdate] = [],
    events: [TorqEvent], lastActiveDay: String?, announcements: [Announcement] = [],
    dismissedAnnouncements: [String] = []
  ) {
    self.v = v
    self.installId = installId
    self.binaryKey = binaryKey
    self.binaryFrameworkId = binaryFrameworkId
    self.current = current
    self.previous = previous
    self.pending = pending
    self.failed = failed
    self.rejected = rejected
    self.events = events
    self.lastActiveDay = lastActiveDay
    self.announcements = announcements
    self.dismissedAnnouncements = dismissedAnnouncements
  }

  /// A state file written before `rejected` existed has no such key: it reads as empty.
  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    v = try container.decode(Int.self, forKey: .v)
    installId = try container.decode(String.self, forKey: .installId)
    binaryKey = try container.decode(String.self, forKey: .binaryKey)
    binaryFrameworkId = try container.decodeIfPresent(String.self, forKey: .binaryFrameworkId)
    current = try container.decodeIfPresent(CurrentBundle.self, forKey: .current)
    previous = try container.decodeIfPresent(BundleRef.self, forKey: .previous)
    pending = try container.decodeIfPresent(BundleRef.self, forKey: .pending)
    failed = try container.decode([String].self, forKey: .failed)
    rejected = try container.decodeIfPresent([RejectedUpdate].self, forKey: .rejected) ?? []
    events = try container.decode([TorqEvent].self, forKey: .events)
    lastActiveDay = try container.decodeIfPresent(String.self, forKey: .lastActiveDay)
    // `try?`: a malformed announcements value must not make the whole file unreadable, which would drop the updates.
    announcements = (try? container.decodeIfPresent([Announcement].self, forKey: .announcements)) ?? []
    announcements = Array(announcements.prefix(TorqStore.maxAnnouncements))
    dismissedAnnouncements = (try? container.decodeIfPresent([String].self, forKey: .dismissedAnnouncements)) ?? []
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(v, forKey: .v)
    try container.encode(installId, forKey: .installId)
    try container.encode(binaryKey, forKey: .binaryKey)
    try container.encode(binaryFrameworkId, forKey: .binaryFrameworkId)
    try container.encode(current, forKey: .current)
    try container.encode(previous, forKey: .previous)
    try container.encode(pending, forKey: .pending)
    try container.encode(failed, forKey: .failed)
    try container.encode(rejected, forKey: .rejected)
    try container.encode(events, forKey: .events)
    try container.encode(lastActiveDay, forKey: .lastActiveDay)
    if !announcements.isEmpty { try container.encode(announcements, forKey: .announcements) }
    if !dismissedAnnouncements.isEmpty { try container.encode(dismissedAnnouncements, forKey: .dismissedAnnouncements) }
  }
}

private struct ParsedManifest {
  var id: String
  var keyId: String
  var appId: String
  var platform: String
  var channel: String
  var frameworkId: String
  var sha256: String
  var size: Int
  var fonts: [String]
}

/// Update state, staging and launch bookkeeping. Foundation only, so tests compile it on its own.
final class TorqStore {
  static let maxEvents = 200
  static let maxFailed = 50
  static let maxRejected = 10
  static let maxAnnouncements = 3
  static let maxDismissedAnnouncements = 50
  private static let uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"

  let env: TorqEnvironment
  private(set) var state: TorqState
  /// False until `beginLaunch()` has finished in this process.
  private(set) var launchRan = false
  /// The id native loaded in this process; nil for the embedded bundle. Never written to disk.
  private(set) var loaded: String?

  init(environment: TorqEnvironment) {
    env = environment
    let fresh = TorqState(
      v: 1, installId: "", binaryKey: environment.binaryKey, binaryFrameworkId: nil, current: nil,
      previous: nil, pending: nil, failed: [], rejected: [], events: [], lastActiveDay: nil)
    state = fresh
    if let data = try? Data(contentsOf: stateFile), let read = try? JSONDecoder().decode(TorqState.self, from: data),
      read.v == 1
    {
      state = read
    } else {
      // Missing, unreadable or unknown version: start over and drop any leftover updates.
      state = fresh
      state.installId = environment.newUUID()
      try? FileManager.default.removeItem(at: updatesDirectory)
    }
  }

  // MARK: Paths

  private var stateFile: URL { env.directory.appendingPathComponent("state.json") }
  private var updatesDirectory: URL { env.directory.appendingPathComponent("updates") }

  static func relativeFile(for id: String) -> String { "updates/\(id)/main.hbc" }

  func fileURL(forRelative path: String) -> URL { env.directory.appendingPathComponent(path) }

  private func save() {
    do {
      try FileManager.default.createDirectory(at: env.directory, withIntermediateDirectories: true)
      var directory = env.directory
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try? directory.setResourceValues(values)
      try JSONEncoder().encode(state).write(to: stateFile, options: .atomic)
    } catch {
      // A failed save leaves the previous state.json, which is still valid.
    }
  }

  // MARK: Launch

  /// Once per load, before any JavaScript. Returns the update file to load, relative to the directory, or nil for the embedded bundle.
  func beginLaunch() -> String? {
    if state.binaryKey != env.binaryKey {
      try? FileManager.default.removeItem(at: updatesDirectory)
      state.current = nil
      state.previous = nil
      state.pending = nil
      state.binaryFrameworkId = nil
      state.failed = []
      state.rejected = []
      state.binaryKey = env.binaryKey
    }
    if let pending = state.pending {
      if let current = state.current, current.confirmed {
        state.previous = BundleRef(id: current.id, frameworkId: current.frameworkId)
      }
      state.current = CurrentBundle(id: pending.id, frameworkId: pending.frameworkId, confirmed: false, attempts: 0)
      state.pending = nil
    }
    if let current = state.current, !current.confirmed, current.attempts >= 1 {
      markFailed(current.id, reason: "not_marked")
    }
    if let current = state.current, let known = state.binaryFrameworkId, known != current.frameworkId {
      markFailed(current.id, reason: "incompatible")
    }
    if var current = state.current, !current.confirmed {
      current.attempts += 1
      state.current = current
    }
    loaded = state.current?.id
    launchRan = true
    save()
    return state.current.map { Self.relativeFile(for: $0.id) }
  }

  /// The iOS fallback: the update that was just loaded threw. Returns the file to load next, or nil for the embedded bundle.
  func loadFailed(_ id: String) -> String? {
    markFailed(id, reason: "load_error")
    loaded = state.current?.id
    save()
    return state.current.map { Self.relativeFile(for: $0.id) }
  }

  private func queueEvent(_ type: String, updateId: String, reason: String? = nil) {
    state.events.append(TorqEvent(id: env.newUUID(), type: type, updateId: updateId, reason: reason, day: env.today()))
    if state.events.count > Self.maxEvents { state.events.removeFirst(state.events.count - Self.maxEvents) }
  }

  private func markFailed(_ id: String, reason: String) {
    if !state.failed.contains(id) { state.failed.append(id) }
    if state.failed.count > Self.maxFailed { state.failed.removeFirst(state.failed.count - Self.maxFailed) }
    queueEvent("failed", updateId: id, reason: reason)
    if let current = state.current, current.id == id {
      if let previous = state.previous {
        state.current = CurrentBundle(id: previous.id, frameworkId: previous.frameworkId, confirmed: true, attempts: 0)
      } else {
        state.current = nil
      }
      state.previous = nil
    }
    if state.pending?.id == id { state.pending = nil }
  }

  // MARK: Calls from JavaScript

  func markHealthy(ranUpdateId: String?, frameworkId: String) {
    state.binaryFrameworkId = frameworkId
    guard launchRan else {
      queueEvent("hook_not_run", updateId: "embedded")
      save()
      return
    }
    if ranUpdateId != loaded {
      if let loaded { markFailed(loaded, reason: "hook_miss") }
    } else if var current = state.current, !current.confirmed {
      current.confirmed = true
      current.attempts = 0
      state.current = current
      queueEvent("applied", updateId: current.id)
    }
    removeUnusedUpdates()
    save()
  }

  func reportFailure(reason: String) {
    guard launchRan, let loaded else { return }
    markFailed(loaded, reason: reason)
    save()
  }

  func rejectUpdate(manifest: String, reason: String) {
    guard let id = Self.manifestId(manifest), id != state.current?.id else { return }
    markFailed(id, reason: reason)
    save()
  }

  func reportEvent(_ json: String) {
    guard let object = Self.jsonObject(json), let type = object["event"] as? String,
      ["downloaded", "applied", "active", "failed", "js_error", "hook_not_run"].contains(type)
    else { return }
    let today = env.today()
    if type == "active" {
      if state.lastActiveDay == today { return }
      state.lastActiveDay = today
    }
    let updateId = (object["updateId"] as? String) ?? loaded ?? "embedded"
    queueEvent(type, updateId: updateId, reason: object["reason"] as? String)
    save()
  }

  func dropEvents(_ idsJson: String) {
    guard let data = idsJson.data(using: .utf8), let ids = try? JSONSerialization.jsonObject(with: data) as? [String]
    else { return }
    let drop = Set(ids)
    state.events.removeAll { drop.contains($0.id) }
    save()
  }

  func resetToEmbedded() {
    state.current = nil
    state.previous = nil
    state.pending = nil
    save()
  }

  /// state.json plus the native config, as JSON.
  func stateJson() -> String {
    guard let data = try? JSONEncoder().encode(state),
      var object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return "{}" }
    let config = env.config
    object["config"] = [
      "server": config.server, "appId": config.appId, "channel": config.channel,
      "platform": config.platform, "binaryVersion": config.binaryVersion,
    ]
    guard let out = try? JSONSerialization.data(withJSONObject: object) else { return "{}" }
    return String(decoding: out, as: UTF8.self)
  }

  // MARK: Announcements
  //
  // Apart from the update logic: nothing here reads or changes an update field, nothing throws, and a bad value is
  // ignored, so announcements can never affect an update check, verification or a rollback.

  /// Replaces the stored announcements with those of a launch response (a JSON array; the first 3 valid ones are kept).
  /// Dismissed ids whose announcement is no longer sent are dropped. Text that is not a JSON array changes nothing.
  func setAnnouncements(_ json: String) {
    guard let list = Self.parseAnnouncements(json) else { return }
    let ids = Set(list.map(\.id))
    let dismissed = state.dismissedAnnouncements.filter(ids.contains)
    guard list != state.announcements || dismissed != state.dismissedAnnouncements else { return }
    state.announcements = list
    state.dismissedAnnouncements = dismissed
    save()
  }

  /// The stored announcements that are not dismissed, as a JSON array.
  func announcementsJson() -> String {
    let shown = state.announcements.filter { !state.dismissedAnnouncements.contains($0.id) }
    guard let data = try? JSONEncoder().encode(shown) else { return "[]" }
    return String(decoding: data, as: UTF8.self)
  }

  /// Hides one announcement until the server stops sending it. At most 50 ids are kept, the oldest dropped.
  func dismissAnnouncement(_ id: String) {
    guard !id.isEmpty, !state.dismissedAnnouncements.contains(id) else { return }
    state.dismissedAnnouncements.append(id)
    let extra = state.dismissedAnnouncements.count - Self.maxDismissedAnnouncements
    if extra > 0 { state.dismissedAnnouncements.removeFirst(extra) }
    save()
  }

  /// Valid items of a JSON array, without repeated ids, at most 3. Nil when the text is not a JSON array.
  private static func parseAnnouncements(_ text: String) -> [Announcement]? {
    guard let data = text.data(using: .utf8), let items = (try? JSONSerialization.jsonObject(with: data)) as? [Any]
    else { return nil }
    var list: [Announcement] = []
    for case let item as [String: Any] in items {
      guard let id = item["id"] as? String, !id.isEmpty, let title = item["title"] as? String, !title.isEmpty,
        let body = item["body"] as? String, !body.isEmpty, !list.contains(where: { $0.id == id })
      else { continue }
      list.append(
        Announcement(id: id, title: title, body: body, url: item["url"] as? String, endsAt: item["endsAt"] as? String))
      if list.count == maxAnnouncements { break }
    }
    return list
  }

  // MARK: Staging

  /// Returns an empty string on success, or the first failing reason.
  func stageUpdate(manifest: String, signature: String, bundle: Data, frameworkId: String) -> String {
    if let id = Self.manifestId(manifest), id == state.current?.id {
      state.pending = nil
      save()
      return ""
    }
    guard let parsed = Self.parseManifest(manifest) else { return fail(manifest, "invalid") }
    let config = env.config
    guard let key = TorqVerify.parsePublicKeys(config.publicKeys)[parsed.keyId],
      TorqVerify.verifySignature(manifest: Data(manifest.utf8), signature: signature, spkiBase64: key)
    else { return fail(manifest, "signature") }
    guard parsed.appId == config.appId, parsed.platform == config.platform, parsed.channel == config.channel,
      parsed.frameworkId == frameworkId
    else { return fail(manifest, "incompatible") }
    guard parsed.size == bundle.count, parsed.sha256 == TorqVerify.sha256Hex(bundle) else {
      return rejectHash(parsed.id)
    }
    guard let version = TorqVerify.hermesVersion(of: bundle), version == env.embeddedBytecodeVersion() else {
      return fail(manifest, "bytecode")
    }
    guard parsed.fonts.allSatisfy(env.hasFont) else { return fail(manifest, "incompatible") }
    guard !state.failed.contains(parsed.id) else { return fail(manifest, "failed_before") }

    let target = fileURL(forRelative: Self.relativeFile(for: parsed.id))
    do {
      try FileManager.default.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
      try bundle.write(to: target, options: .atomic)
    } catch {
      return "write_failed"
    }
    state.pending = BundleRef(id: parsed.id, frameworkId: frameworkId)
    state.binaryFrameworkId = frameworkId
    queueEvent("downloaded", updateId: parsed.id)
    save()
    return ""
  }

  /// A hash mismatch is almost always a bad transfer, so it is not a permanent failure: the id goes into `rejected`
  /// (replacing an older entry of the same id, oldest dropped past 10) and JavaScript skips it for 24 hours.
  private func rejectHash(_ id: String) -> String {
    queueEvent("failed", updateId: id, reason: "hash")
    state.rejected.removeAll { $0.id == id }
    state.rejected.append(RejectedUpdate(id: id, at: env.nowMs()))
    if state.rejected.count > Self.maxRejected { state.rejected.removeFirst(state.rejected.count - Self.maxRejected) }
    if state.pending?.id == id { state.pending = nil }
    save()
    return "hash"
  }

  private func fail(_ manifest: String, _ reason: String) -> String {
    if let id = Self.manifestId(manifest) {
      markFailed(id, reason: reason)
      save()
    }
    return reason
  }

  /// Deletes update directories other than `current`, `previous` and `pending`.
  private func removeUnusedUpdates() {
    let keep = Set([state.current?.id, state.previous?.id, state.pending?.id].compactMap { $0 })
    let names = (try? FileManager.default.contentsOfDirectory(atPath: updatesDirectory.path)) ?? []
    for name in names where !keep.contains(name) {
      try? FileManager.default.removeItem(at: updatesDirectory.appendingPathComponent(name))
    }
  }

  // MARK: Manifest parsing

  private static func jsonObject(_ text: String) -> [String: Any]? {
    guard let data = text.data(using: .utf8) else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
  }

  private static func isUUID(_ text: String) -> Bool {
    text.range(of: uuidPattern, options: .regularExpression) != nil
  }

  /// The manifest's `id`, when the text is a JSON object with a valid id.
  private static func manifestId(_ manifest: String) -> String? {
    guard let id = jsonObject(manifest)?["id"] as? String, isUUID(id) else { return nil }
    return id
  }

  private static func parseManifest(_ text: String) -> ParsedManifest? {
    guard let object = jsonObject(text), (object["v"] as? Int) == 1,
      let id = object["id"] as? String, isUUID(id),
      let keyId = object["keyId"] as? String,
      let appId = object["appId"] as? String,
      let platform = object["platform"] as? String,
      let channel = object["channel"] as? String,
      let frameworkId = object["frameworkId"] as? String,
      let bundle = object["bundle"] as? [String: Any],
      let sha256 = bundle["sha256"] as? String, let size = bundle["size"] as? Int,
      let requires = object["requires"] as? [String: Any],
      requires["classes"] is [String], requires["images"] is [String],
      let fonts = requires["fonts"] as? [String]
    else { return nil }
    return ParsedManifest(
      id: id, keyId: keyId, appId: appId, platform: platform, channel: channel, frameworkId: frameworkId,
      sha256: sha256, size: size, fonts: fonts)
  }
}
