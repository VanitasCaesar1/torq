// swift-tools-version: 6.0
import PackageDescription

// Compiles the NitroUI-free launch chain and counting of the iOS module on its own. The sources in Sources/TorqChain are
// symlinks to ../../ios. TorqBundleProvider, which needs NitroUI, is compiled only inside an app. The store and its vectors are
// tested in packages/torq-native-core/tests/swift.
let package = Package(
  name: "TorqChainTests",
  platforms: [.macOS(.v13)],
  targets: [
    .target(
      name: "TorqChain",
      path: "Sources/TorqChain",
      swiftSettings: [.swiftLanguageMode(.v5)]
    ),
    .testTarget(
      name: "TorqChainTests",
      dependencies: ["TorqChain"],
      path: "Tests",
      swiftSettings: [.swiftLanguageMode(.v5)]
    ),
  ]
)
