import Foundation
import NitroModules
import UIKit
import os

/// The store for this process, built from `Info.plist` and the app's own files. Nil when `Info.plist` has no `Torq` block.
@MainActor
enum TorqRuntime {
  static let store: TorqStore? = {
    guard let config = TorqConfig.load() else { return nil }
    let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    let utc = ISO8601DateFormatter()
    utc.formatOptions = [.withFullDate]
    utc.timeZone = TimeZone(identifier: "UTC")
    // NitroUI stores fonts as asset-catalog datasets.
    let hasFont: (String) -> Bool = { NSDataAsset(name: $0) != nil }
    let built = TorqStore(
      environment: TorqEnvironment(
        directory: support.appendingPathComponent("torq", isDirectory: true),
        config: config,
        binaryKey: TorqConfig.binaryKey(),
        embeddedBytecodeVersion: {
          Bundle.main.url(forResource: "main", withExtension: "hbc").flatMap { TorqVerify.hermesVersion(ofFile: $0) }
        },
        hasFont: hasFont,
        today: { utc.string(from: Date()) },
        newUUID: { UUID().uuidString.lowercased() },
        nowMs: { Int64(Date().timeIntervalSince1970 * 1000) },
        // The asset download runs its store steps on the main thread, where JavaScript and the store live.
        onStoreThread: { block in
          if Thread.isMainThread { block() } else { DispatchQueue.main.sync(execute: block) }
        },
        // Only a font can be in the binary: a `fonts/<name>.<format>` key is held when the binary has `<name>`.
        binaryHas: { key, _ in
          guard let name = TorqAssets.fontName(ofKey: key) else { return false }
          return hasFont(name)
        }))
    // `state.json` exists and cannot be read (a launch before the first unlock): Torq is off for this process.
    return built.unavailable ? nil : built
  }()
}

extension TorqRuntime {
  private static let log = OSLog(subsystem: "dev.torq", category: "launch")

  /// Counts this load when NitroUI reports a screen, and holds the callback JavaScript registered with `onCounted`.
  /// Nil when Torq is off. The log lines show that a load began uncounted (a check proves a background launch by them).
  static let counting: TorqCountedLaunch? = store.map { store in
    TorqCountedLaunch(
      countLaunch: { store.countLaunch() },
      isCounted: { store.launchRan && store.counted },
      log: { os_log("%{public}@", log: log, type: .default, $0) })
  }
}
