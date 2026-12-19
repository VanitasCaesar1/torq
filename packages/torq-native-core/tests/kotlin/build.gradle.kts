plugins {
  kotlin("jvm") version "2.2.0"
}

// Compiles the Android-free Kotlin sources of the module on the JVM and runs the shared vectors.
// A plain JVM has no org.json, so the tests bring it.
val androidSources = layout.projectDirectory.dir("../../android")

repositories {
  mavenCentral()
}

dependencies {
  implementation("org.json:json:20250517")
  testImplementation("junit:junit:4.13.2")
}

sourceSets {
  main {
    kotlin {
      srcDir(androidSources)
      include("TorqStore.kt", "TorqAssets.kt", "TorqVerify.kt", "TorqBase64.kt", "TorqScreenshotMath.kt", "TorqLaunchRule.kt", "TorqBinary.kt", "TorqPushPayload.kt")
    }
  }
}

tasks.test {
  useJUnit()
  // The vectors live next to the module, shared with the Swift tests.
  systemProperty("torq.vectors", layout.projectDirectory.dir("../vectors").asFile.absolutePath)
  systemProperty("torq.signingVectors", layout.projectDirectory.dir("../../../torq-protocol/test/vectors/signing.json").asFile.absolutePath)
  systemProperty("torq.launchVectors", layout.projectDirectory.dir("../../../torq-protocol/test/vectors/launch.json").asFile.absolutePath)
  systemProperty("torq.assetListVectors", layout.projectDirectory.dir("../../../torq-protocol/test/vectors/asset-list.json").asFile.absolutePath)
  testLogging {
    events("failed")
    exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
  }
}
