// swift-tools-version: 6.0
import PackageDescription

// A device for the end-to-end test: the real TorqStore and TorqVerify (symlinked from the iOS module)
// behind a line-based JSON protocol on two named pipes. CryptoKit needs macOS.
let package = Package(
  name: "TorqDevice",
  platforms: [.macOS(.v13)],
  targets: [
    .executableTarget(
      name: "torq-device",
      path: "Sources/torq-device",
      swiftSettings: [.swiftLanguageMode(.v5)]
    )
  ]
)
