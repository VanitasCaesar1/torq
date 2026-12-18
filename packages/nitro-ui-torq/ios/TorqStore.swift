// Generated from packages/torq-native-core/ios/TorqStore.swift. Edit it there.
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
  /// The framework this SDK runs, which a manifest's `framework` must equal: `nitro-ui` or `react-native`.
  var framework: String = "nitro-ui"
  /// Writes `state.json`. Tests replace it with one that throws, to see what happens when a save fails.
  var writeState: (Data, URL) throws -> Void = { data, url in try data.write(to: url, options: .atomic) }
  /// Runs `block` on the native store's thread and returns when it has run. The default runs it inline.
  var onStoreThread: (_ block: () -> Void) -> Void = { block in block() }
  /// Whether the binary holds `key` with this content. Called off the native store's thread by `fetchAssets`, and by
  /// `stageUpdate` on it, where an SDK's answers are cached from the download.
  var binaryHas: (_ key: String, _ sha256: String) -> Bool = { _, _ in false }
  /// One GET. Throws on a connection failure. Called off the native store's thread.
  var fetchObject: (_ url: URL) throws -> TorqFetched = TorqAssets.httpFetch
  /// One request with a method, a body and a deadline, whose body is readable for every status. Throws
  /// `TorqFetchError.timeout` when the deadline passes before the answer arrives, and again from `TorqFetched.next` when
  /// it passes while the body is read; any other failure throws what the connection gave. Called off the native store's
  /// thread, by the launch request and the bundle download.
  var fetchRequest: (_ request: TorqRequest) throws -> TorqFetched = TorqAssets.httpRequest
  /// Bytes free on the volume that holds `directory`. Nil (the default) means `TorqAssets.freeBytes(in: directory)`; a
  /// stored property's default cannot read `directory`, hence the optional.
  var freeBytes: (() -> Int64)? = nil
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

/// A release the device refused, a transfer whose hash did not match, or a file the server lacked. `rejected` holds
/// refusals, hash mismatches and missing files, and JavaScript sends their ids as failed for 24 hours. A release that
/// ran and failed is in `failed` instead.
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

/// A feedback report that has not reached the server. `report` holds the text fields the app sends (all strings), and
/// the screenshot, when there is one, waits in `feedback/<id>.jpg`.
struct QueuedFeedback: Codable, Equatable {
  var id: String
  /// Epoch milliseconds when it was queued.
  var at: Int64
  var report: [String: String]
  var screenshot: Bool
}

/// A report the server stored. The reply token reads its thread; nothing else of the report is kept.
struct SentFeedback: Codable, Equatable {
  var number: Int
  var replyToken: String
  /// `open`, `acknowledged`, `resolved`, or `gone` once the server no longer knows the report.
  var state: String
  /// How many team replies the user has seen.
  var seen: Int
  /// Epoch milliseconds of the last time the app asked for the replies; 0 for never.
  var checkedAt: Int64
}

/// Decodes one array element, or reads as nil when that element is malformed, so one bad entry does not drop the rest.
private struct Lossy<Value: Decodable>: Decodable {
  var value: Value?
  init(from decoder: Decoder) throws { value = try? Value(from: decoder) }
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
  /// Feedback reports waiting to be sent (oldest first), and the ones sent. Same rules as the announcements: left out
  /// of the file while empty, and a value that cannot be read counts as empty.
  var feedbackQueue: [QueuedFeedback]
  var sentFeedback: [SentFeedback]
  /// The highest statement `seq` a verified launch answer carried. Left out of the file while 0. The native config's
  /// `MinStatementSeq` is a floor on top of it: see `TorqStore.statementSeq`.
  var statementSeq: Int64
  /// The last install report, as the JSON text JavaScript gave. Native never parses it. Left out of the file while
  /// there is none, and a value that is not text counts as none.
  var installReport: String?
  /// The secret the notification server gave this install on its first registration (notifications.md, N16). Left out
  /// of the file while there is none, and a value that is not text counts as none. A new install id drops it.
  var installSecret: String?
  /// True once the app asked for notification permission or a push token. iOS registers for remote notifications on
  /// every launch after that, as Apple asks. Left out of the file while false.
  var pushOptIn: Bool

  enum CodingKeys: String, CodingKey {
    case v, installId, binaryKey, binaryFrameworkId, current, previous, pending, failed, rejected, events, lastActiveDay
    case announcements, dismissedAnnouncements, feedbackQueue, sentFeedback, statementSeq, installReport
    case installSecret, pushOptIn
  }

  init(
    v: Int, installId: String, binaryKey: String, binaryFrameworkId: String?, current: CurrentBundle?,
    previous: BundleRef?, pending: BundleRef?, failed: [String], rejected: [RejectedUpdate] = [],
    events: [TorqEvent], lastActiveDay: String?, announcements: [Announcement] = [],
    dismissedAnnouncements: [String] = [], feedbackQueue: [QueuedFeedback] = [], sentFeedback: [SentFeedback] = [],
    statementSeq: Int64 = 0, installReport: String? = nil, installSecret: String? = nil, pushOptIn: Bool = false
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
    self.feedbackQueue = feedbackQueue
    self.sentFeedback = sentFeedback
    self.statementSeq = statementSeq
    self.installReport = installReport
    self.installSecret = installSecret
    self.pushOptIn = pushOptIn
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
    // The same for feedback. A malformed entry is skipped; the newest are kept when there are too many.
    let queued = (try? container.decodeIfPresent([Lossy<QueuedFeedback>].self, forKey: .feedbackQueue)) ?? []
    feedbackQueue = Array(queued.compactMap(\.value).suffix(TorqStore.maxFeedbackQueue))
    let sent = (try? container.decodeIfPresent([Lossy<SentFeedback>].self, forKey: .sentFeedback)) ?? []
    sentFeedback = Array(sent.compactMap(\.value).suffix(TorqStore.maxSentFeedback))
    // A missing or unreadable value is 0: it never decides whether the update fields load.
    statementSeq = max(0, (try? container.decodeIfPresent(Int64.self, forKey: .statementSeq)) ?? 0)
    let report = (try? container.decodeIfPresent(String.self, forKey: .installReport)) ?? nil
    installReport = report?.isEmpty == false ? report : nil
    let secret = (try? container.decodeIfPresent(String.self, forKey: .installSecret)) ?? nil
    installSecret = secret?.isEmpty == false ? secret : nil
    pushOptIn = (try? container.decodeIfPresent(Bool.self, forKey: .pushOptIn)) ?? false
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
    if !feedbackQueue.isEmpty { try container.encode(feedbackQueue, forKey: .feedbackQueue) }
    if !sentFeedback.isEmpty { try container.encode(sentFeedback, forKey: .sentFeedback) }
    if statementSeq > 0 { try container.encode(statementSeq, forKey: .statementSeq) }
    if let installReport { try container.encode(installReport, forKey: .installReport) }
    if let installSecret { try container.encode(installSecret, forKey: .installSecret) }
    if pushOptIn { try container.encode(pushOptIn, forKey: .pushOptIn) }
  }
}

/// The manifest's `assets`: the asset list it names.
struct TorqAssetRef: Equatable {
  var sha256: String
  var size: Int
}

struct ParsedManifest {
  var id: String
  var keyId: String
  var appId: String
  var platform: String
  var channel: String
  var frameworkId: String
  var sha256: String
  var size: Int
  var fonts: [String]
  /// The asset list the manifest names; nil when it names none.
  var assets: TorqAssetRef?
  /// `nitro-ui` when the manifest has no `framework` (the protocol default); `?` when it is not text.
  var framework: String
}

/// Update state, staging and launch bookkeeping. Foundation only, so tests compile it on its own.
final class TorqStore {
  static let maxEvents = 200
  static let maxFailed = 50
  static let maxRejected = 10
  static let maxAnnouncements = 3
  static let maxDismissedAnnouncements = 50
  static let maxFeedbackQueue = 5
  static let maxSentFeedback = 20
  /// A report that has waited this long is dropped with its screenshot: 30 days.
  static let maxFeedbackAgeMs: Int64 = 30 * 24 * 60 * 60 * 1000
  static let maxFeedbackMessage = 4000
  /// The text fields of a report, with the longest value the server takes. Anything else in a report is left out.
  static let feedbackFields: [String: Int] = [
    "appId": 64, "platform": 7, "channel": 64, "installId": 64, "binaryVersion": 64, "currentUpdateId": 64,
    "message": maxFeedbackMessage, "email": 254, "screen": 128, "locale": 35, "os": 64, "model": 64,
  ]
  static let feedbackStates: Set<String> = ["open", "acknowledged", "resolved", "gone"]
  private static let uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"

  let env: TorqEnvironment
  /// The embedded bundle's Hermes bytecode version, read once when the store is made: the stage check compares an
  /// update with it, and `stateJson` hands it to JavaScript for the launch request (reported-bytecode.md).
  let embeddedVersion: UInt32?
  private(set) var state: TorqState
  /// False until `beginLaunch()` has finished in this process.
  private(set) var launchRan = false
  /// True when `state.json` exists but could not be read (the device is locked). The store then does nothing for this
  /// process: it writes and deletes nothing, `beginLaunch()` answers nil, and the loaders treat it as Torq off.
  private(set) var unavailable = false
  /// The id native loaded in this process; nil for the embedded bundle. Never written to disk.
  private(set) var loaded: String?
  /// The id of the loaded update whose failure was written to `state.json` in this process: set by `reportFailure`
  /// only, and only when the save succeeded: JavaScript asked for a reload and it is on its way. `failed` is updated in
  /// memory first, so it says nothing about whether the rollback is on disk. A `hook_miss` from `markHealthy` does not
  /// set it: no reload follows that, so a later fatal error must not be swallowed. Never written to disk.
  private(set) var failureSaved: String?
  /// Whether this load counts as an attempt (R9). A load that shows no screen is not counted until `countLaunch()`.
  private(set) var counted = true
  private var sweptTemporaryAssets = false
  /// The asset store names a download in this process holds on to: the list's and the shipped files'. In memory only.
  private(set) var fetching: Set<String> = []

  init(environment: TorqEnvironment) {
    env = environment
    embeddedVersion = environment.embeddedBytecodeVersion()
    let fresh = TorqState(
      v: 1, installId: "", binaryKey: environment.binaryKey, binaryFrameworkId: nil, current: nil,
      previous: nil, pending: nil, failed: [], rejected: [], events: [], lastActiveDay: nil)
    state = fresh
    var bytes: Data?
    if FileManager.default.fileExists(atPath: stateFile.path) {
      do {
        bytes = try Data(contentsOf: stateFile)
      } catch {
        // The file is there and cannot be read: the device may be locked (data protection). It says nothing about
        // what the file holds, so touch nothing. This store is off for the process.
        unavailable = true
        return
      }
    }
    if let bytes, let read = try? JSONDecoder().decode(TorqState.self, from: bytes), read.v == 1 {
      state = read
    } else {
      // Missing, undecodable or unknown version: start over and drop any leftover updates.
      state = fresh
      state.installId = environment.newUUID()
      try? FileManager.default.removeItem(at: updatesDirectory)
    }
  }

  // MARK: Paths

  private var stateFile: URL { env.directory.appendingPathComponent("state.json") }
  var updatesDirectory: URL { env.directory.appendingPathComponent("updates") }
  /// `torq/assets/`: asset lists and files, each named by its hash.
  var assetsDirectory: URL { env.directory.appendingPathComponent("assets", isDirectory: true) }
  private func placementURL(for id: String) -> URL {
    updatesDirectory.appendingPathComponent(id).appendingPathComponent(".torq-assets.json")
  }

  static func relativeFile(for id: String) -> String { "updates/\(id)/main.hbc" }

  func fileURL(forRelative path: String) -> URL { env.directory.appendingPathComponent(path) }

  /// Writes `state.json` and returns whether it was written.
  @discardableResult
  private func save() -> Bool {
    if unavailable { return false }
    do {
      try FileManager.default.createDirectory(at: env.directory, withIntermediateDirectories: true)
      var directory = env.directory
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try? directory.setResourceValues(values)
      try env.writeState(JSONEncoder().encode(state), stateFile)
      return true
    } catch {
      // A failed save leaves the previous state.json, which is still valid.
      return false
    }
  }

  // MARK: Launch

  /// Once per load, before any JavaScript. Returns the update file to load, relative to the directory, or nil for the embedded bundle.
  /// A load that shows no screen passes `counted: false`: it is not an attempt until `countLaunch()`.
  func beginLaunch(counted: Bool = true) -> String? {
    self.counted = counted
    if unavailable { return nil }
    if state.binaryKey != env.binaryKey {
      try? FileManager.default.removeItem(at: updatesDirectory)
      // The files were verified against an older binary's contents.
      try? FileManager.default.removeItem(at: assetsDirectory)
      state.current = nil
      state.previous = nil
      state.pending = nil
      state.binaryFrameworkId = nil
      state.failed = []
      state.rejected = []
      // The report is about an update of the old binary.
      state.installReport = nil
      state.binaryKey = env.binaryKey
    }
    // An update that ran and never became healthy fails before a staged one replaces it: the staged one would
    // otherwise overwrite `current`, and the crashed update would be neither failed nor reported.
    if state.pending != nil, let current = state.current, !current.confirmed, current.attempts >= 1 {
      markFailed(current.id, reason: "not_marked")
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
    dropMissingFiles()
    if let current = state.current, let known = state.binaryFrameworkId, known != current.frameworkId {
      markFailed(current.id, reason: "incompatible")
    }
    if counted, var current = state.current, !current.confirmed {
      current.attempts += 1
      state.current = current
    }
    loaded = state.current?.id
    launchRan = true
    // Only the first launch of the process: a later reload may run while a download is still writing its files.
    if !sweptTemporaryAssets {
      sweptTemporaryAssets = true
      removeTemporaryAssets()
    }
    // An attempt that could not be written would not be seen by the next start, and an update that crashes would load
    // again every time. Do not run an unconfirmed update this process: run the confirmed one before it, or the
    // embedded bundle. Nothing is failed, since nothing was recorded.
    if !save(), let current = state.current, !current.confirmed {
      if let previous = state.previous {
        state.current = CurrentBundle(id: previous.id, frameworkId: previous.frameworkId, confirmed: true, attempts: 0)
      } else {
        state.current = nil
      }
      state.previous = nil
      dropMissingFiles()
      loaded = state.current?.id
    }
    return state.current.map { Self.relativeFile(for: $0.id) }
  }

  /// A screen appeared in a load that began uncounted: from now on it is counted, and an unconfirmed update gets its
  /// attempt. Returns true when this call made the load counted.
  @discardableResult
  func countLaunch() -> Bool {
    if counted { return false }
    counted = true
    if launchRan, let loaded, var current = state.current, current.id == loaded, !current.confirmed {
      current.attempts += 1
      state.current = current
      save()
    }
    return true
  }

  /// The load-error fallback: the update that was just loaded threw, before or while its screen mounted. Returns the
  /// file to load next, or nil for the embedded bundle.
  /// During an uncounted load (R9) it fails nothing: the update stays as it is and this load runs the embedded bundle,
  /// so `loaded` becomes nil and a later `countLaunch()` counts no attempt for a bundle that did not run.
  func loadFailed(_ id: String) -> String? {
    guard counted else {
      loaded = nil
      return nil
    }
    markFailed(id, reason: "load_error")
    loaded = state.current?.id
    save()
    return state.current.map { Self.relativeFile(for: $0.id) }
  }

  /// A load error that is not the update's launch: NitroUI mounts a scene that connects later (a second iPad window, a
  /// scene the system discarded and brought back) and the update's code threw there, outside its health window or after
  /// it was confirmed. The update stays as it is, and a `js_error` event reports the error. NitroUI runs the embedded
  /// bundle for the rest of this process, so `loaded` becomes nil and the load is uncounted: the embedded bundle's
  /// `markHealthy` neither confirms nor fails an update that did not run. The next `beginLaunch()` counts again.
  func loadIgnored(_ id: String) {
    counted = false
    loaded = nil
    queueEvent("js_error", updateId: id)
    save()
  }

  private func queueEvent(_ type: String, updateId: String, reason: String? = nil) {
    state.events.append(TorqEvent(id: env.newUUID(), type: type, updateId: updateId, reason: reason, day: env.today()))
    if state.events.count > Self.maxEvents { state.events.removeFirst(state.events.count - Self.maxEvents) }
  }

  /// An update that has not run yet (attempts 0, or confirmed) and whose `main.hbc` is gone (a failed delete, a cleaned
  /// cache) cannot run and did nothing wrong: fall back to the previous update, or to the embedded bundle, without a
  /// `failed` event. One that already ran and never became healthy was failed by `not_marked` before this runs.
  private func dropMissingFiles() {
    func present(_ id: String) -> Bool {
      FileManager.default.fileExists(atPath: fileURL(forRelative: Self.relativeFile(for: id)).path)
    }
    guard let current = state.current, !present(current.id) else { return }
    if let previous = state.previous, present(previous.id) {
      state.current = CurrentBundle(id: previous.id, frameworkId: previous.frameworkId, confirmed: true, attempts: 0)
    } else {
      state.current = nil
    }
    state.previous = nil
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

  /// During an uncounted load this does nothing and returns false. Otherwise it returns whether the state was saved.
  @discardableResult
  func markHealthy(ranUpdateId: String?, frameworkId: String) -> Bool {
    guard counted else { return false }
    state.binaryFrameworkId = frameworkId
    guard launchRan else {
      queueEvent("hook_not_run", updateId: "embedded")
      return save()
    }
    if ranUpdateId != loaded {
      if let loaded { markFailed(loaded, reason: "hook_miss") }
    } else if var current = state.current, !current.confirmed {
      current.confirmed = true
      current.attempts = 0
      state.current = current
      queueEvent("applied", updateId: current.id)
    }
    cleanUp()
    return save()
  }

  /// Returns whether the failure was saved. False too during an uncounted load and with no loaded update.
  @discardableResult
  func reportFailure(reason: String) -> Bool {
    guard counted, launchRan, let loaded else { return false }
    markFailed(loaded, reason: reason)
    let saved = save()
    if saved { failureSaved = loaded }
    return saved
  }

  func rejectUpdate(manifest: String, reason: String) {
    guard let id = Self.manifestId(manifest), id != state.current?.id else { return }
    _ = fail(manifest, reason)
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

  /// Stores the install report JavaScript wrote. An empty string clears it.
  func setInstallReport(_ json: String) {
    state.installReport = json.isEmpty ? nil : json
    save()
  }

  /// The stored install report, or "" when there is none.
  func installReportJson() -> String { state.installReport ?? "" }

  // MARK: Notifications

  /// Stores the install secret the notification server gave. An empty string clears it.
  func setInstallSecret(_ secret: String) {
    state.installSecret = secret.isEmpty ? nil : secret
    save()
  }

  /// A new install id, with no secret: the recovery of `401 install_secret` (notifications.md, section 2). The server
  /// then sees a new install. Returns the new id.
  @discardableResult
  func resetInstallId() -> String {
    state.installId = env.newUUID()
    state.installSecret = nil
    save()
    return state.installId
  }

  /// Remembers that the app asked for permission or a push token, so every later launch registers for remote
  /// notifications.
  func setPushOptIn(_ optedIn: Bool) {
    if state.pushOptIn == optedIn { return }
    state.pushOptIn = optedIn
    save()
  }

  var pushOptedIn: Bool { state.pushOptIn }

  /// A placement record's `placed` map, or nil when the record is missing or malformed.
  private func placed(for id: String) -> [String: String]? {
    guard let data = try? Data(contentsOf: placementURL(for: id)),
      let record = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      (record["v"] as? Int) == 1, let placed = record["placed"] as? [String: String]
    else { return nil }
    return placed
  }

  /// The loaded release's placement, for the React Native resolver: `""` when the embedded bundle runs or the release has
  /// no list, else `{ v, storeUrl, binaryDir, placed }` (update-assets.md, "What JavaScript reads back").
  func loadedAssets() -> String {
    guard let loaded, let placed = placed(for: loaded) else { return "" }
    func folderURL(_ url: URL) -> String {
      let text = url.absoluteString
      return text.hasSuffix("/") ? text : text + "/"
    }
    let object: [String: Any] = [
      "v": 1, "storeUrl": folderURL(assetsDirectory), "binaryDir": folderURL(Bundle.main.bundleURL), "placed": placed,
    ]
    guard let out = try? JSONSerialization.data(withJSONObject: object) else { return "" }
    return String(decoding: out, as: UTF8.self)
  }

  /// The bytes of the loaded release's placed file for `key`, or nil when the embedded bundle runs, the key is not
  /// placed, or the file cannot be read. The name comes from the placement record and must be a store name.
  func readAssetFile(_ key: String) -> Data? {
    guard let loaded, let name = placed(for: loaded)?[key], TorqAssets.isStoreName(name) else { return nil }
    return try? Data(contentsOf: assetsDirectory.appendingPathComponent(name))
  }

  /// state.json plus the native config, as JSON.
  func stateJson() -> String {
    guard let data = try? JSONEncoder().encode(state),
      var object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return "{}" }
    // Feedback is the app user's own text: update checks have no use for it, so it stays out of what JavaScript reads.
    object["feedbackQueue"] = nil
    object["sentFeedback"] = nil
    object["statementSeq"] = nil
    object["installReport"] = nil
    let config = env.config
    var shared: [String: Any] = [
      "server": config.server, "appId": config.appId, "channel": config.channel,
      "platform": config.platform, "binaryVersion": config.binaryVersion,
      "signedAnswers": config.signedAnswers, "statementSeq": statementSeq,
    ]
    if let version = embeddedVersion { shared["bytecodeVersion"] = Int(version) }
    object["config"] = shared
    guard let out = try? JSONSerialization.data(withJSONObject: object) else { return "{}" }
    return String(decoding: out, as: UTF8.self)
  }

  // MARK: Signed launch answers
  //
  // The check lives in `TorqVerify.verifyLaunchEnvelope`. Here is what the device does with the result: it stores the
  // statement's `seq` and queues `answer_rejected`. It reads and changes no update field.

  /// The lowest statement `seq` this device accepts: the higher of the stored one and the config's `MinStatementSeq`.
  var statementSeq: Int64 { max(state.statementSeq, env.config.minStatementSeq) }

  /// Checks a launch answer for JavaScript. `requestBody` is the exact body that was sent. Returns
  /// `{"ok":true,"answer":"<string>"}` or `{"ok":false,"reason":"<reason>"}`. A binary without signed answers checks
  /// nothing: the answer is the envelope's `answer`, or the whole body when it is not an envelope (a v1 server).
  func verifyLaunchAnswer(requestBody: String, status: Int, responseBody: String) -> String {
    let config = env.config
    guard config.signedAnswers else {
      var answer = responseBody
      if let object = Self.jsonObject(responseBody), let inner = object["answer"] as? String { answer = inner }
      return Self.json(["ok": true, "answer": answer])
    }
    switch TorqVerify.verifyLaunchEnvelope(
      releasePublicKeys: config.publicKeys, appId: config.appId, server: config.server, statementSeq: statementSeq,
      status: status, requestBytes: Data(requestBody.utf8), envelopeText: responseBody)
    {
    case .ok(let answer, let seq):
      if seq > state.statementSeq {
        state.statementSeq = seq
        save()
      }
      return Self.json(["ok": true, "answer": answer])
    case .rejected(let reason):
      queueAnswerRejected(reason)
      save()
      return Self.json(["ok": false, "reason": reason])
    }
  }

  /// Queues `answer_rejected` for the bundle running now, unless one with the same reason, day and update id is already
  /// queued: a hostile network cannot fill the queue.
  private func queueAnswerRejected(_ reason: String) {
    let updateId = loaded ?? "embedded"
    let day = env.today()
    if state.events.contains(where: {
      $0.type == "answer_rejected" && $0.reason == reason && $0.day == day && $0.updateId == updateId
    }) { return }
    queueEvent("answer_rejected", updateId: updateId, reason: reason)
  }

  private static func json(_ object: [String: Any]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: object) else { return "{\"ok\":false,\"reason\":\"unsigned\"}" }
    return String(decoding: data, as: UTF8.self)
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

  // MARK: Feedback
  //
  // Apart from the update logic, like the announcements: nothing here reads or changes an update field, nothing
  // throws, and a bad value is ignored. What a person typed lives only in `feedbackQueue` until the server has it, and
  // is never logged. A screenshot lives in `feedback/<queue id>.jpg` until it is uploaded.

  private var feedbackDirectory: URL { env.directory.appendingPathComponent("feedback", isDirectory: true) }
  /// The one file `captureScreenshot` writes, and the only path `queueFeedback` takes a screenshot from.
  var screenshotCaptureURL: URL { feedbackDirectory.appendingPathComponent("capture.jpg") }
  private func screenshotURL(_ id: String) -> URL { feedbackDirectory.appendingPathComponent("\(id).jpg") }

  /// Queues a report. `reportJson` is an object of the fields in `feedbackFields`: other keys, values that are not
  /// text, empty values and optional values over the server's limit are left out. The message must be 1 to 4,000
  /// characters (UTF-16 units, as the server counts) and not blank. `screenshotPath` is `screenshotCaptureURL`'s path or
  /// empty; the file moves to the queue. Returns the queue id, or an empty string when the report is refused.
  /// The queue keeps 5 reports: the oldest is dropped with its screenshot.
  func queueFeedback(_ reportJson: String, screenshotPath: String) -> String {
    guard let object = Self.jsonObject(reportJson) else { return "" }
    var report: [String: String] = [:]
    for (key, limit) in Self.feedbackFields {
      guard let value = object[key] as? String, !value.isEmpty, value.utf16.count <= limit else { continue }
      report[key] = value
    }
    guard let message = report["message"], !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      return ""
    }
    let id = env.newUUID()
    var hasScreenshot = false
    if !screenshotPath.isEmpty, URL(fileURLWithPath: screenshotPath).standardizedFileURL == screenshotCaptureURL.standardizedFileURL {
      hasScreenshot = (try? FileManager.default.moveItem(at: screenshotCaptureURL, to: screenshotURL(id))) != nil
    }
    state.feedbackQueue.append(QueuedFeedback(id: id, at: env.nowMs(), report: report, screenshot: hasScreenshot))
    let extra = state.feedbackQueue.count - Self.maxFeedbackQueue
    if extra > 0 { state.feedbackQueue.removeFirst(extra) }
    removeUnusedFeedbackFiles()
    save()
    return id
  }

  /// The queued reports, oldest first, as `[{ id, report, screenshot }]`. Reports older than 30 days are dropped first,
  /// and `screenshot` is true only while the file is there.
  func queuedFeedbackJson() -> String {
    let now = env.nowMs()
    let live = state.feedbackQueue.filter { now - $0.at < Self.maxFeedbackAgeMs }
    if live.count != state.feedbackQueue.count {
      state.feedbackQueue = live
      save()
    }
    removeUnusedFeedbackFiles()
    let items: [[String: Any]] = live.map {
      ["id": $0.id, "report": $0.report, "screenshot": $0.screenshot && FileManager.default.fileExists(atPath: screenshotURL($0.id).path)]
    }
    guard let data = try? JSONSerialization.data(withJSONObject: items) else { return "[]" }
    return String(decoding: data, as: UTF8.self)
  }

  /// Removes a queued report and its screenshot. A positive `number` and a reply token also record the report as sent
  /// (20 are kept, the oldest dropped); the same token is recorded once.
  func dropQueuedFeedback(id: String, number: Int, replyToken: String) {
    if let index = state.feedbackQueue.firstIndex(where: { $0.id == id }) {
      state.feedbackQueue.remove(at: index)
    }
    if number > 0, !replyToken.isEmpty, !state.sentFeedback.contains(where: { $0.replyToken == replyToken }) {
      state.sentFeedback.append(SentFeedback(number: number, replyToken: replyToken, state: "open", seen: 0, checkedAt: 0))
      let extra = state.sentFeedback.count - Self.maxSentFeedback
      if extra > 0 { state.sentFeedback.removeFirst(extra) }
    }
    removeUnusedFeedbackFiles()
    save()
  }

  /// The bytes of a queued report's screenshot, or empty when there is none. Only the queue's own files are read.
  func readQueuedScreenshot(_ id: String) -> Data {
    guard let entry = state.feedbackQueue.first(where: { $0.id == id }), entry.screenshot,
      let data = try? Data(contentsOf: screenshotURL(id))
    else { return Data() }
    return data
  }

  /// The reports the server stored, oldest first, as `[{ number, replyToken, state, seen, checkedAt }]`.
  func sentFeedbackJson() -> String {
    let items: [[String: Any]] = state.sentFeedback.map {
      ["number": $0.number, "replyToken": $0.replyToken, "state": $0.state, "seen": $0.seen, "checkedAt": $0.checkedAt]
    }
    guard let data = try? JSONSerialization.data(withJSONObject: items) else { return "[]" }
    return String(decoding: data, as: UTF8.self)
  }

  /// What the app learned about a sent report. An unknown token or state changes nothing.
  func recordFeedbackReplies(replyToken: String, state newState: String, seen: Int, checkedAt: Int64) {
    guard Self.feedbackStates.contains(newState), seen >= 0, let index = state.sentFeedback.firstIndex(where: { $0.replyToken == replyToken })
    else { return }
    state.sentFeedback[index].state = newState
    state.sentFeedback[index].seen = seen
    state.sentFeedback[index].checkedAt = checkedAt
    save()
  }

  /// Deletes files in `feedback/` that no queued report owns: an unused capture, and a screenshot whose report is gone.
  private func removeUnusedFeedbackFiles() {
    let keep = Set(state.feedbackQueue.filter(\.screenshot).map { "\($0.id).jpg" })
    let names = (try? FileManager.default.contentsOfDirectory(atPath: feedbackDirectory.path)) ?? []
    for name in names where !keep.contains(name) {
      try? FileManager.default.removeItem(at: feedbackDirectory.appendingPathComponent(name))
    }
  }

  // MARK: Staging

  /// The checks every offer passes first: the manifest parses (`invalid`), its signature verifies (`signature`), and its
  /// app, platform, channel, framework id and framework match this binary (`incompatible`). A failure is recorded as
  /// `fail` records it. Both `stageUpdate` and the asset download call it.
  func checkOffer(manifest: String, signature: String, frameworkId: String) -> OfferCheck {
    guard let parsed = Self.parseManifest(manifest) else { return .refused(fail(manifest, "invalid")) }
    let config = env.config
    guard let key = TorqVerify.parsePublicKeys(config.publicKeys)[parsed.keyId],
      TorqVerify.verifySignature(manifest: Data(manifest.utf8), signature: signature, spkiBase64: key)
    else { return .refused(fail(manifest, "signature")) }
    guard parsed.appId == config.appId, parsed.platform == config.platform, parsed.channel == config.channel,
      parsed.frameworkId == frameworkId, parsed.framework == env.framework
    else { return .refused(fail(manifest, "incompatible")) }
    return .ok(parsed)
  }

  /// Returns an empty string on success, or the first failing reason. Whatever it answers, `fetching` is empty after. The
  /// bytes are checked as `downloadUpdate` checks a file: `beginBundleDownload` first, then size and SHA-256, then
  /// `stageFile`.
  func stageUpdate(manifest: String, signature: String, bundle: Data, frameworkId: String) -> String {
    let parsed: ParsedManifest
    switch beginBundleDownload(manifest: manifest, signature: signature, frameworkId: frameworkId) {
    case .answer(let reason): return reason == "same" ? "" : reason
    case .download(let offer): parsed = offer
    }
    guard parsed.size == bundle.count, parsed.sha256 == TorqVerify.sha256Hex(bundle) else {
      fetching = []
      return rejectHash(parsed.id)
    }
    let temporary = updatesDirectory.appendingPathComponent(".tmp-\(UUID().uuidString.lowercased())")
    do {
      try FileManager.default.createDirectory(at: updatesDirectory, withIntermediateDirectories: true)
      try bundle.write(to: temporary)
    } catch {
      try? FileManager.default.removeItem(at: temporary)
      fetching = []
      return "write_failed"
    }
    return stageFile(manifest: manifest, parsed: parsed, file: temporary)
  }

  enum BundleStart {
    /// The download is over: this is its answer. `same` is the release that is running.
    case answer(String)
    /// The offer passed every check that needs no bytes.
    case download(ParsedManifest)
  }

  /// The checks `downloadUpdate` runs before it asks for a byte. The running release: `fetching` is emptied, `pending`
  /// cleared and the answer is `same`. Then the offer checks and the `failed` check; a refusal empties `fetching` and
  /// answers the reason. Otherwise `fetching` stays as it is, so the asset files stay safe from `cleanUp` while the
  /// bundle downloads.
  func beginBundleDownload(manifest: String, signature: String, frameworkId: String) -> BundleStart {
    if let id = Self.manifestId(manifest), id == state.current?.id {
      fetching = []
      state.pending = nil
      save()
      return .answer("same")
    }
    let parsed: ParsedManifest
    switch checkOffer(manifest: manifest, signature: signature, frameworkId: frameworkId) {
    case .refused(let reason):
      fetching = []
      return .answer(reason)
    case .ok(let offer): parsed = offer
    }
    guard !state.failed.contains(parsed.id) else {
      fetching = []
      return .answer(fail(manifest, "failed_before"))
    }
    return .download(parsed)
  }

  /// What `stageUpdate` does after the size and SHA-256 check: the checks that read the file or the store, then the
  /// placement. `file` is a verified temporary file in `updates/`; a file that fails a check is deleted, and one that is
  /// placed is renamed into its release folder. Takes `fetching` and empties it, whatever it answers.
  func stageFile(manifest: String, parsed: ParsedManifest, file: URL) -> String {
    let held = fetching
    fetching = []
    func discard(_ reason: String) -> String {
      try? FileManager.default.removeItem(at: file)
      return reason
    }
    guard let version = TorqVerify.hermesVersion(ofFile: file), version == embeddedVersion else {
      return discard(fail(manifest, "bytecode"))
    }
    var placed: [String: String]?
    var shippedFonts: Set<String> = []
    if let assets = parsed.assets {
      switch presence(of: assets) {
      case .present(let map, let fonts): (placed, shippedFonts) = (map, fonts)
      case .missing:
        // A download for this list ran in this process, so the file vanished after it was checked. Otherwise no
        // download ran (an older caller): nothing here can supply the file.
        return discard(held.contains("\(assets.sha256).json") ? "write_failed" : fail(manifest, "incompatible"))
      }
    }
    // A font is held by the binary, or shipped as a `fonts/<name>.<ext>` entry of the list.
    guard parsed.fonts.allSatisfy({ env.hasFont($0) || shippedFonts.contains($0) }) else {
      return discard(fail(manifest, "incompatible"))
    }

    let target = fileURL(forRelative: Self.relativeFile(for: parsed.id))
    do {
      try FileManager.default.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
      guard rename(file.path, target.path) == 0 else { throw CocoaError(.fileWriteUnknown) }
      if let assets = parsed.assets, let placed {
        let record: [String: Any] = ["v": 1, "list": assets.sha256, "placed": placed]
        try JSONSerialization.data(withJSONObject: record).write(to: placementURL(for: parsed.id), options: .atomic)
      }
    } catch {
      return discard("write_failed")
    }
    state.pending = BundleRef(id: parsed.id, frameworkId: parsed.frameworkId)
    state.binaryFrameworkId = parsed.frameworkId
    queueEvent("downloaded", updateId: parsed.id)
    save()
    return ""
  }

  enum OfferCheck {
    case ok(ParsedManifest)
    /// The reason, already recorded.
    case refused(String)
  }

  private enum Presence {
    /// The list is stored and follows its rules, and the binary or the asset store holds every entry. `placed` maps
    /// each key the update supplies to its asset store file; `fonts` names the fonts it ships.
    case present(placed: [String: String], fonts: Set<String>)
    case missing
  }

  /// `stageUpdate`'s presence check: the list in the asset store, and every entry held by the binary or shipped with
  /// its file in the asset store.
  private func presence(of ref: TorqAssetRef) -> Presence {
    let listFile = assetsDirectory.appendingPathComponent("\(ref.sha256).json")
    guard let list = TorqAssets.readList(at: listFile, sha256: ref.sha256) else { return .missing }
    var placed: [String: String] = [:]
    var fonts: Set<String> = []
    for entry in list.files {
      if entry.isShipped, let name = TorqAssets.fontName(ofKey: entry.key) { fonts.insert(name) }
      if env.binaryHas(entry.key, entry.sha256) { continue }
      guard entry.isShipped,
        FileManager.default.fileExists(atPath: assetsDirectory.appendingPathComponent(entry.fileName).path)
      else { return .missing }
      placed[entry.key] = entry.fileName
    }
    return .present(placed: placed, fonts: fonts)
  }

  // MARK: Asset downloads
  //
  // `TorqAssets.fetch` runs these inside `env.onStoreThread`.

  enum AssetFetchStart {
    /// The download is over: this is its answer.
    case answer(String)
    case fetch(ParsedManifest, TorqAssetRef)
  }

  /// Steps 1 and 2's bookkeeping: the offer checks, the `failed` check, and `fetching` taking the list's name.
  func beginAssetFetch(manifest: String, signature: String, frameworkId: String) -> AssetFetchStart {
    let parsed: ParsedManifest
    switch checkOffer(manifest: manifest, signature: signature, frameworkId: frameworkId) {
    case .refused(let reason): return .answer(reason)
    case .ok(let offer): parsed = offer
    }
    guard !state.failed.contains(parsed.id) else { return .answer(fail(manifest, "failed_before")) }
    // A manifest that names no list has nothing to download.
    guard let assets = parsed.assets else { return .answer("") }
    fetching = ["\(assets.sha256).json"]
    return .fetch(parsed, assets)
  }

  func noteFetching(_ name: String) { fetching.insert(name) }

  enum AssetPlan {
    /// The download is over: this is its answer.
    case answer(String)
    /// The files to download, each once, in key order. Empty when nothing is needed.
    case download([TorqAssetDownload])
  }

  /// Step 4: for each entry the binary does not hold, a binary-only entry is `incompatible`; a shipped entry's file name
  /// goes into `fetching`, whether or not the file exists; an existing file gets its modification time set to now, so
  /// the 48-hour keep rule keeps it; a missing file is needed. Entries with the same bytes are one download, whose file
  /// is copied under each extension the list uses.
  func planAssetDownloads(manifest: String, list: TorqAssetList, held: [Bool]) -> AssetPlan {
    var downloads: [TorqAssetDownload] = []
    var position: [String: Int] = [:]
    for (entry, inBinary) in zip(list.files, held) where !inBinary {
      if !entry.isShipped { return .answer(fail(manifest, "incompatible")) }
      noteFetching(entry.fileName)
      let file = assetsDirectory.appendingPathComponent(entry.fileName)
      if FileManager.default.fileExists(atPath: file.path) {
        TorqAssets.setModificationTime(file, env.nowMs())
      } else if let at = position[entry.sha256] {
        if !downloads[at].names.contains(entry.fileName) { downloads[at].names.append(entry.fileName) }
      } else {
        position[entry.sha256] = downloads.count
        downloads.append(TorqAssetDownload(sha256: entry.sha256, size: entry.size, names: [entry.fileName]))
      }
    }
    return .download(downloads)
  }

  func endFetching() { fetching = [] }

  /// An asset list or file the server does not have: the id goes into `rejected`, with no event.
  func rejectMissing(_ id: String) -> String {
    addRejected(id)
    save()
    return "missing"
  }

  /// A hash mismatch is almost always a bad transfer, so it is not a permanent failure: the id goes into `rejected`
  /// (replacing an older entry of the same id, oldest dropped past 10) and JavaScript skips it for 24 hours.
  func rejectHash(_ id: String) -> String {
    queueEvent("failed", updateId: id, reason: "hash")
    addRejected(id)
    save()
    return "hash"
  }

  /// Puts `id` in `rejected` at the current time, replacing an older entry of the same id and dropping the oldest past
  /// 10. It leaves `pending` and `current` alone: a refusal is not a run outcome.
  private func addRejected(_ id: String) {
    state.rejected.removeAll { $0.id == id }
    state.rejected.append(RejectedUpdate(id: id, at: env.nowMs()))
    if state.rejected.count > Self.maxRejected { state.rejected.removeFirst(state.rejected.count - Self.maxRejected) }
  }

  /// The refusal path. The id goes into `rejected` (not for `failed_before`, whose id is already in `failed`), and a
  /// `failed` event is queued unless one with the same reason is already queued today, whatever the id: the id comes
  /// from the server. It never touches `failed`, `pending` or `current`.
  func fail(_ manifest: String, _ reason: String) -> String {
    if let id = Self.manifestId(manifest) {
      if reason != "failed_before" { addRejected(id) }
      let day = env.today()
      if !state.events.contains(where: { $0.type == "failed" && $0.reason == reason && $0.day == day }) {
        queueEvent("failed", updateId: id, reason: reason)
      }
      save()
    }
    return reason
  }

  /// `markHealthy`'s cleanup (update-assets.md, section 4, "Cleanup"). It deletes the update folders no kept release
  /// names, then the asset store files nothing keeps. Kept releases are `current`, `previous`, `pending` and `loaded`.
  /// When a kept release's placement record cannot be read, no asset store file is deleted in this run.
  private func cleanUp() {
    let keep = Set([state.current?.id, state.previous?.id, state.pending?.id, loaded].compactMap { $0 })
    let names = (try? FileManager.default.contentsOfDirectory(atPath: updatesDirectory.path)) ?? []
    // `.tmp-` names are a bundle that is downloading; `beginLaunch` removes what a dead process left.
    for name in names where !keep.contains(name) && !name.hasPrefix(".tmp-") {
      try? FileManager.default.removeItem(at: updatesDirectory.appendingPathComponent(name))
    }

    var kept: Set<String> = []
    for id in keep {
      let record = placementURL(for: id)
      // A release with no record has no list.
      guard FileManager.default.fileExists(atPath: record.path) else { continue }
      guard let named = Self.assetNames(inPlacementAt: record) else { return }
      kept.formUnion(named)
    }
    let now = env.nowMs()
    let files = (try? FileManager.default.contentsOfDirectory(atPath: assetsDirectory.path)) ?? []
    for name in files where !name.hasPrefix(".tmp-") && !kept.contains(name) && !fetching.contains(name) {
      let url = assetsDirectory.appendingPathComponent(name)
      guard let date = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.modificationDate] as? Date
      else { continue }
      let modified = Int64((date.timeIntervalSince1970 * 1000).rounded())
      // A time after now (the clock moved back) counts as old, so no file is kept forever.
      if modified > now || now - modified > Self.assetKeepMs { try? FileManager.default.removeItem(at: url) }
    }
  }

  /// A file nothing keeps stays for this long, so a failed download's progress survives to the next try: 48 hours.
  /// It must outlast the 24 hours JavaScript skips a rejected release for, or an offline launch right after the
  /// skip ends deletes the files that did verify before the retry plans them.
  static let assetKeepMs: Int64 = 48 * 60 * 60 * 1000

  /// The asset store names a placement record keeps: its list and every placed file. Nil when it cannot be read.
  private static func assetNames(inPlacementAt url: URL) -> Set<String>? {
    guard let data = try? Data(contentsOf: url),
      let record = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      (record["v"] as? Int) == 1, let list = record["list"] as? String, TorqAssets.isHex64(list),
      let placed = record["placed"] as? [String: String]
    else { return nil }
    return Set(placed.values).union(["\(list).json"])
  }

  /// `beginLaunch`: a download that was running when the last process ended left a temporary file, in the asset store or
  /// in `updates/` (a bundle).
  private func removeTemporaryAssets() {
    for directory in [assetsDirectory, updatesDirectory] {
      let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
      for name in names where name.hasPrefix(".tmp-") {
        try? FileManager.default.removeItem(at: directory.appendingPathComponent(name))
      }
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
    // `assets` is optional, but a value that is present must be a list reference: a manifest this device cannot read
    // whole is not staged.
    var assets: TorqAssetRef?
    if let value = object["assets"] {
      guard let reference = value as? [String: Any], reference.count == 2,
        let listSha = reference["sha256"] as? String, TorqAssets.isHex64(listSha),
        let listSize = reference["size"] as? Int, listSize > 0
      else { return nil }
      assets = TorqAssetRef(sha256: listSha, size: listSize)
    }
    return ParsedManifest(
      id: id, keyId: keyId, appId: appId, platform: platform, channel: channel, frameworkId: frameworkId,
      sha256: sha256, size: size, fonts: fonts, assets: assets,
      framework: object["framework"] == nil ? "nitro-ui" : (object["framework"] as? String) ?? "?")
  }
}
