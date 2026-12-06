import Foundation
import NitroModules

// JSRuntime runs JavaScript on the main thread, so Nitro calls these synchronous methods there.
final class HybridTorq: HybridTorqSpec {
  static func getState() throws -> String {
    MainActor.assumeIsolated { TorqRuntime.store?.stateJson() ?? "{}" }
  }

  static func markHealthy(ranUpdateId: String?, frameworkId: String) throws {
    MainActor.assumeIsolated { TorqRuntime.store?.markHealthy(ranUpdateId: ranUpdateId, frameworkId: frameworkId) }
  }

  static func reportFailure(reason: String) throws {
    MainActor.assumeIsolated { TorqRuntime.store?.reportFailure(reason: reason) }
  }

  static func rejectUpdate(manifest: String, reason: String) throws {
    MainActor.assumeIsolated { TorqRuntime.store?.rejectUpdate(manifest: manifest, reason: reason) }
  }

  static func reportEvent(eventJson: String) throws {
    MainActor.assumeIsolated { TorqRuntime.store?.reportEvent(eventJson) }
  }

  static func dropEvents(idsJson: String) throws {
    MainActor.assumeIsolated { TorqRuntime.store?.dropEvents(idsJson) }
  }

  static func stageUpdate(manifest: String, signature: String, bundle: ArrayBuffer, frameworkId: String) throws -> String {
    let data = bundle.toData(copyIfNeeded: true)
    return MainActor.assumeIsolated {
      TorqRuntime.store?.stageUpdate(manifest: manifest, signature: signature, bundle: data, frameworkId: frameworkId)
        ?? "invalid"
    }
  }

  static func resetToEmbedded() throws {
    MainActor.assumeIsolated { TorqRuntime.store?.resetToEmbedded() }
  }

  static func hasFont(name: String) throws -> Bool {
    MainActor.assumeIsolated { TorqRuntime.store?.env.hasFont(name) ?? false }
  }

  static func getAnnouncements() throws -> String {
    MainActor.assumeIsolated { TorqRuntime.store?.announcementsJson() ?? "[]" }
  }

  static func setAnnouncements(json: String) throws {
    MainActor.assumeIsolated { TorqRuntime.store?.setAnnouncements(json) }
  }

  static func dismissAnnouncement(id: String) throws {
    MainActor.assumeIsolated { TorqRuntime.store?.dismissAnnouncement(id) }
  }
}
