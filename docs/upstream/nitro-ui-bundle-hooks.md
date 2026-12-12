# Proposal: bundle hooks for NitroUI Release builds

For the Torq maintainer to propose to NitroUI. It is written against the published 0.3.0 packages and the source checkout at commit `fb56dfe8`. File and line references are to that checkout.

## Summary

Tools that ship JavaScript updates need five things from a NitroUI Release build that it does not offer today:

1. a way to choose which bytecode file a Release build runs;
2. a way to try another file when evaluating the first one fails;
3. a way to observe uncaught errors in Release builds;
4. the source map of the app's chunk, so an error in an update can be traced to a file and line;
5. a framework chunk (and so a framework id) that does not depend on which exports the app imports.

Torq works around all five with NitroUI as published: the public `DevLoader` protocol on iOS, a call-order hook on Android, and JavaScript-side error capture. The workarounds depend on internals that can change. This proposal asks for small, explicit extension points that remove the dependence.

## What Torq does today

### iOS

`NitroUIAppDelegate.devLoader` is public and meant for dev tools. When it is set, cold launch and every `reloadRuntime()` go through `DevLoader.showLauncher(onAppLoaded:)`. Torq sets it in Release builds and runs the file it picked with `JSRuntime.runJavaScript(fromFileURL:sourceURL:)`. This works without changes to NitroUI. It relies on `DevLoader` staying public and on its four members staying as they are.

Gaps:

- `NitroUISceneDelegate.mountRoot(in:)` is internal and calls `fatalError` if mounting throws, so a root that fails to mount cannot fall back.
- `RegisterRootCallback`'s callback is static and is never cleared on reload, so after a failed reload it can point into a destroyed runtime.

### Android

`NitroActivity.startBundled()` is private. It reads `bundleAsset` twice, copies the asset to `filesDir/main.js`, creates a `JSRuntime` and evaluates the copy. `JSRuntime`'s constructor calls `context.applicationContext` (through `HybridNetworking.initialize`) after the copy and before the evaluation. Torq's `TorqActivity` overrides `bundleAsset` and `getApplicationContext()` and, when the call comes from `JSRuntime.<init>`, overwrites the copy with the update.

This depends on the read order of `bundleAsset`, on `JSRuntime.<init>` calling `getApplicationContext()` before evaluation, and on the ProGuard rules keeping the `JSRuntime` constructor name. If any of these change, the hook does not fire and the embedded bundle runs. An error thrown while evaluating the bundle cannot be caught from outside, so an update that throws at startup ends the process.

### Errors in Release builds

Errors from timers, callbacks and promise rejections go to `nitro::GlobalErrorHandler::reportError`, which logs only under `NITRO_DEBUG` and does nothing in Release (`nitro-core/native/cpp/src/GlobalErrorHandler.cpp`). There is no listener API in C++, Swift or Kotlin. Torq captures errors in JavaScript instead, following `nitro-ui-harness/src/uncaught.ts`, which only sees errors that pass through JavaScript guards.

## Proposed changes

### 1. Android: `bundleFile()` and `onBundleFailed()` on `NitroActivity`

```diff
-  private fun startBundled() {
-    session.close()
-    val source = filesDir.resolve(bundleAsset)
-    assets.open(bundleAsset).use { input ->
-      source.outputStream().use { output -> input.copyTo(output) }
-    }
-    val runtime = JSRuntime(this)
-    session.runtime = runtime
-    runtime.evaluateFile(source.absolutePath)
+  /** The file a Release runtime evaluates. Override to run a downloaded bundle. */
+  protected open fun bundleFile(): File {
+    val source = filesDir.resolve(bundleAsset)
+    assets.open(bundleAsset).use { input -> source.outputStream().use { output -> input.copyTo(output) } }
+    return source
+  }
+
+  /** Called when evaluating [file] throws. Return another file to try, or null to rethrow. */
+  protected open fun onBundleFailed(file: File, error: Throwable): File? = null
+
+  private fun startBundled() {
+    session.close()
+    var source = bundleFile()
+    while (true) {
+      val runtime = JSRuntime(this)
+      session.runtime = runtime
+      try {
+        runtime.evaluateFile(source.absolutePath)
+        break
+      } catch (error: CppException) {
+        session.close()
+        source = onBundleFailed(source, error) ?: throw error
+      }
+    }
     val window = HybridApplication.createWindow()
```

Default behavior is unchanged. A subclass returns its own file from `bundleFile()` and a fallback from `onBundleFailed()`, with no call-order assumptions, and load errors become recoverable.

### 2. iOS: an overridable bundle URL on `NitroUIAppDelegate`

`DevLoader` already works, but it is a dev tool protocol whose name and shape may change. Add two open methods to the Release path of `NitroUIAppDelegate.runJavaScript()`:

```swift
/// The file a Release runtime runs. Override to run a downloaded bundle.
open func bundleURL() -> URL {
  Bundle.main.bundleURL.appendingPathComponent("main.hbc")
}

/// Called when running [url] throws. Return another file to try, or nil to stop.
open func javaScriptDidFail(_ error: Error, at url: URL) -> URL? { nil }
```

`runJavaScript()` calls `bundleURL()`, and on a thrown error calls `javaScriptDidFail` before it falls through to today's `fatalError`. Related small changes that remove the gaps above:

- make `NitroUISceneDelegate.mountRoot(in:)` `open`, or `public` and throwing;
- clear `RegisterRootCallback` before a reload;
- if `DevLoader` is meant to stay a dev-only protocol, rename it to something like `JavaScriptLoader` so that production tools do not depend on a name that suggests otherwise.

### 3. `nitro-core`: a Release error listener

Add `GlobalErrorHandler.setListener` in C++, with Swift and Kotlin wrappers, so native code can observe errors in Release builds:

```cpp
using ErrorListener = std::function<void(ErrorSource, const std::string& message)>;
static void setListener(ErrorListener listener) noexcept;
```

`reportError` calls the listener in Release builds as well, with the message already formatted. With no listener set, behavior is unchanged. This lets update tools and crash reporters count errors that never pass through JavaScript.

### 4. `nitro-ui-bundler`: a `sourcemap` option on `splitStaticFramework`

`splitStaticFramework` (`packages/bundler/src/staticFramework.ts`) sets Rolldown's `output` itself, with no `sourcemap`, and returns only `{ framework, app }`. A tool that ships updates cannot get the map of the app's chunk without changing the file it imports.

Proposed: a `sourcemap` option in `BundleOptions`. With `sourcemap: true` the function passes `sourcemap: 'hidden'` to Rolldown (no `sourceMappingURL` comment, so the code is byte for byte what it is today) and returns `appMap` beside `framework` and `app`: an index map over the `app` string, with one section for each chunk in it, placed at the line the chunk's code starts on. The framework chunks are native code and have no section. Sources stay as Rolldown writes them (relative to its output folder); the tool makes them relative to the app. With the option off, nothing changes.

Torq gets the same map today with an import redirect (error-reports.md, E1), which depends on the text of that file; with this option it would drop the redirect.

### 5. A "full framework" release option

`splitStaticFramework` (`packages/bundler/src/staticFramework.ts`) builds the framework chunk from the framework packages (`react`, `nitro-ui-core`, `-navigation`, `-renderer`, `-runtime`) after tree-shaking, so the chunk, and the id that is the SHA-256 of its code, depends on which exports the app imports. In Torq's measurement, 6 of 14 realistic app-only changes changed the id: importing an export the app did not use before (`useState`, `TextInput`, a new hook that uses `useEffect`) and turning the React Compiler off (compiled code imports `react/compiler-runtime`). Each of them forces a store build for what is otherwise a JavaScript-only change.

Torq's workaround is a generated file, `torq-framework-pin.ts`, imported first by the app entry. It imports every entry point of the five packages, and every runtime export of the ES-module ones, and keeps the references in a function that is never called. That made 14 of 14 changes keep the id, at the cost of about 4.5% more framework code (about 0.15 to 0.18 MB of arm64 code per binary, 2.4 KB more per update), and it has to be regenerated whenever a package adds or removes an export. Two details made it fragile: a namespace import is not enough (the app's own named import still adds an export to the chunk boundary), and the id also contains each module's path relative to the bundler's working directory.

Proposed: a release option, for example `nitro-ui.json` `"framework": "full"` or a flag on `bundleStaticFramework`, that

- adds every export of the framework packages to the chunk (the bundler already knows them, so no generated file is needed);
- adds `react/compiler-runtime` whether or not the React Compiler is on;
- computes the id from the code with module paths relative to the package root rather than the working directory, so moving the app does not change it.

The default stays as it is, because tree-shaking is a size win for apps that never ship updates. With the option, Torq would delete `torq pin` and `torq-framework-pin.ts`.

## Compatibility

- The first three changes and the `sourcemap` option add open or protected members with defaults that match today's behavior, so existing apps need no changes.
- Torq keeps working with NitroUI 0.3.x as published. If these changes ship, Torq adopts them in the next minor version and drops the `DevLoader` and call-order workarounds.

## What this removes from Torq

| Today | With the proposal |
| --- | --- |
| Android: `bundleAsset` read order and `getApplicationContext()` call-order hook | `bundleFile()` |
| Android: an update that throws at startup ends the process, and rollback waits for the next launch | `onBundleFailed()` rolls back in the same launch, with reason `load_error` |
| iOS: relies on `DevLoader` staying public | `bundleURL()` and `javaScriptDidFail()` |
| Errors counted only if they pass through JavaScript guards | `GlobalErrorHandler.setListener` |
| An import redirect in Torq's split child that reads `staticFramework.ts` and swaps its Rolldown import | `sourcemap: true` returns `appMap` |
| A generated `torq-framework-pin.ts` that must be regenerated on upgrades and adds unused code the app imports | the full-framework option |
