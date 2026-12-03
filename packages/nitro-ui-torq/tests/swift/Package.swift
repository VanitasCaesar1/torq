// swift-tools-version: 6.0
import PackageDescription

// Compiles the Foundation and CryptoKit parts of the iOS module on their own and runs the shared vectors.
// The sources in Sources/TorqCore are symlinks to ../../ios. CryptoKit needs macOS.
let package = Package(
  name: "TorqTests",
  platforms: [.macOS(.v13)],
  targets: [
    .target(
      name: "TorqCore",
      path: "Sources/TorqCore",
      swiftSettings: [.swiftLanguageMode(.v5)]
    ),
    .testTarget(
      name: "TorqTests",
      dependencies: ["TorqCore"],
      path: "Tests",
      swiftSettings: [.swiftLanguageMode(.v5)]
    ),
  ]
)
