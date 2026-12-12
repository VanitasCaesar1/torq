// Generated from packages/torq-native-core/ios/TorqScreenshotMath.swift. Edit it there.
import Foundation

/// How a screenshot is sized and encoded. Foundation only, so tests compile it on its own; `TorqScreenshot` supplies
/// the UIKit parts.
enum TorqScreenshotMath {
  /// A screenshot's bytes stay under this. The server takes 1.5 MiB (1,572,864), which is more.
  static let maxBytes = 1_500_000
  /// The sizes tried after the first: each is this share of the one before it.
  static let shrinkSteps = 4
  static let shrinkFactor = 0.75
  /// JPEG qualities tried at one size, from the one asked for down to this share of it, and never below the floor.
  static let qualitySteps = [1.0, 0.8, 0.6, 0.45]
  static let qualityFloor = 0.3

  /// The size that fits `maxEdge` on its long edge, with the aspect ratio kept and no side under 1 px. A picture that
  /// already fits keeps its size: nothing is scaled up.
  static func fitted(width: Int, height: Int, maxEdge: Int) -> (width: Int, height: Int) {
    let width = max(width, 1)
    let height = max(height, 1)
    let longEdge = max(width, height)
    guard maxEdge >= 1, longEdge > maxEdge else { return (width, height) }
    let scale = Double(maxEdge) / Double(longEdge)
    return (max(Int((Double(width) * scale).rounded()), 1), max(Int((Double(height) * scale).rounded()), 1))
  }

  /// The JPEG of a picture of `width` x `height`, at most `maxEdge` px on its long edge and at most `maxBytes`.
  /// `render` draws the picture at a size; `jpeg` encodes it at a quality. It tries the asked quality, lower ones, and
  /// then smaller sizes. Nil when nothing fits or a step fails.
  static func encode<Picture>(
    width: Int, height: Int, maxEdge: Int, quality: Double, maxBytes: Int = maxBytes,
    render: (Int, Int) -> Picture?, jpeg: (Picture, Double) -> Data?
  ) -> Data? {
    var size = fitted(width: width, height: height, maxEdge: maxEdge)
    let start = min(max(quality, qualityFloor), 1)
    for step in 0...shrinkSteps {
      if step > 0 {
        size = (max(Int((Double(size.width) * shrinkFactor).rounded()), 1), max(Int((Double(size.height) * shrinkFactor).rounded()), 1))
      }
      guard let picture = render(size.width, size.height) else { return nil }
      var tried: [Double] = []
      for share in qualitySteps {
        let level = max(start * share, qualityFloor)
        if tried.contains(level) { continue }
        tried.append(level)
        guard let data = jpeg(picture, level) else { return nil }
        if data.count <= maxBytes { return data }
      }
    }
    return nil
  }
}
