# nitro-ui-torq

The app side of Torq: a NitroUI native module that verifies and stores over-the-air updates, picks which bundle to
load at launch, and goes back to the last good bundle when an update fails. See `docs/designs/torq.md` at the
repository root.

## Install

```sh
bun add nitro-ui-torq
bun run nitro-ui prepare   # also runs on `bun install`; links the native code into the Xcode and Gradle projects
```

A NitroUI app builds for iOS with Xcode 27 (the Swift package NitroUI generates uses Swift tools 6.4). This package
needs NitroUI 0.7.x (`nitro-ui-runtime >=0.7.0 <0.8.0`); `nitro-ui-torq` 0.6.x stays for NitroUI 0.3.x apps.

The package ships `src/`, `ios/`, `android/src/`, `nitrogen/generated/`, `nitro.json` and `Package.swift`, the same
layout as NitroUI's own modules. It has no `pod install` or Gradle step. `nitro-core` is a peer dependency pinned to
the nitro-core version NitroUI 0.7.x uses; NitroUI refuses a module that resolves another version. See the Torq
docs for the `Info.plist` and `AndroidManifest.xml` blocks.

## Development

```text
bun run test       # nitrogen codegen, then bun test
bun run specs      # regenerate nitrogen/generated after changing src/Torq.nitro.ts
```

The native store and verification code and the launch logic are shared with the React Native SDK. They live in
`packages/torq-native-core`; the copies here are generated (`bun run sync-core`), so edit them there. The native tests,
the vectors (`tests/vectors`) and the Swift and Kotlin test packages are in `packages/torq-native-core/tests`:

```text
swift test --package-path ../torq-native-core/tests/swift      # macOS only (CryptoKit)
cd ../torq-native-core/tests/kotlin && ./gradlew test          # JVM, Java 17
```

The load hook's test stays here: `cd tests/kotlin && ./gradlew test`.
