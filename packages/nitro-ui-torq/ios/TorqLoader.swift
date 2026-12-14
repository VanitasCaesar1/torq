import Foundation
import NitroModules
import NitroUIRuntime
import UIKit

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

/// Loads the bundle Torq picked, in place of NitroUI's own Release path. Cold launch and every `reloadRuntime()` come here.
@MainActor
public final class TorqLoader: DevLoader {
  public static let shared = TorqLoader()

  private var runtime: JSRuntime?
  private var lastError: Error?

  public func showLauncher(onAppLoaded: @escaping () -> Void) {
    // A Static Hermes compiled unit can belong to one runtime at a time: release the old one first.
    runtime = nil
    var file = TorqRuntime.store?.beginLaunch()
    while let relative = file, let store = TorqRuntime.store, let id = store.loaded {
      if load(store.fileURL(forRelative: relative)) { break }
      runtime = nil
      file = store.loadFailed(id)
    }
    if runtime == nil {
      let embedded = Bundle.main.bundleURL.appendingPathComponent("main.hbc")
      guard load(embedded) else { fatalError("Could not start NitroUI: \(String(describing: lastError))") }
    }
    onAppLoaded()
  }

  private func load(_ file: URL) -> Bool {
    let next = JSRuntime()
    do {
      _ = try next.runJavaScript(fromFileURL: file, sourceURL: file)
      runtime = next
      return true
    } catch {
      lastError = error
      return false
    }
  }

  public func handleMemoryPressure() {
    runtime?.handleMemoryPressure()
  }

  public func bind(to scene: UIWindowScene) {}

  public func unbind(from scene: UIWindowScene) {}
}

/// Call from `AppDelegate` before `super.application(_:didFinishLaunchingWithOptions:)`. Release builds only.
@MainActor
public func registerTorqLoader() {
  #if !DEBUG
  if NitroUIAppDelegate.devLoader == nil { NitroUIAppDelegate.devLoader = TorqLoader.shared }
  #endif
}
