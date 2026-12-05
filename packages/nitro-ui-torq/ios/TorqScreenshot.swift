import Foundation
import UIKit

/// The UIKit side of feedback: a screenshot of the key window, and a few device fields.
@MainActor
enum TorqScreenshot {
  /// The window the user is looking at: the key window of the active scene, else of any scene.
  private static func keyWindow() -> UIWindow? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let active = scenes.filter { $0.activationState == .foregroundActive }
    for scene in active + scenes {
      if let window = scene.windows.first(where: \.isKeyWindow) ?? scene.windows.first { return window }
    }
    return nil
  }

  /// Draws the key window, scaled to at most `maxEdge` px on its long edge, and writes a JPEG under 1.5 MB to `file`.
  /// Returns the path, or an empty string when there is no window or the picture cannot be made small enough.
  static func capture(maxEdge: Int, quality: Double, to file: URL) -> String {
    guard let window = keyWindow(), window.bounds.width > 0, window.bounds.height > 0 else { return "" }
    let bounds = window.bounds
    let pixelScale = window.screen.scale
    let data = TorqScreenshotMath.encode(
      width: Int((bounds.width * pixelScale).rounded()), height: Int((bounds.height * pixelScale).rounded()),
      maxEdge: maxEdge, quality: quality,
      render: { (width: Int, height: Int) -> UIImage? in
        let format = UIGraphicsImageRendererFormat()
        // A scale of pixels per point that gives the size asked for.
        format.scale = CGFloat(width) / bounds.width
        format.opaque = true
        return UIGraphicsImageRenderer(bounds: bounds, format: format).image { _ in
          window.drawHierarchy(in: bounds, afterScreenUpdates: false)
        }
      },
      jpeg: { picture, level in picture.jpegData(compressionQuality: level) })
    guard let data else { return "" }
    do {
      try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
      try data.write(to: file, options: .atomic)
      return file.path
    } catch {
      return ""
    }
  }

  /// `{ os, model, locale }`: "iOS 18.2", the model identifier ("iPhone17,1"), and the language tag ("en-US").
  static func deviceInfoJson() -> String {
    var system = utsname()
    uname(&system)
    let model = withUnsafeBytes(of: &system.machine) { bytes in
      String(decoding: bytes.prefix(while: { $0 != 0 }), as: UTF8.self)
    }
    let info: [String: String] = [
      "os": "\(UIDevice.current.systemName) \(UIDevice.current.systemVersion)",
      "model": model,
      "locale": Locale.current.identifier.replacingOccurrences(of: "_", with: "-"),
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: info) else { return "{}" }
    return String(decoding: data, as: UTF8.self)
  }
}
