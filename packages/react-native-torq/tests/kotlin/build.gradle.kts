plugins {
  kotlin("jvm") version "2.2.0"
}

// Compiles the Android-free Kotlin of the module on the JVM: the store and its copies, the decisions of the
// launch gate, the rollback and the restart. The store's shared vectors run in packages/torq-native-core/tests/kotlin. A plain JVM has no
// org.json, so the tests bring it.
val androidSources = layout.projectDirectory.dir("../../android/src/main/java/com/margelo/nitro/torq/reactnative")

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
      include(
        "TorqStore.kt",
        "TorqAssets.kt",
        "TorqVerify.kt",
        "TorqBase64.kt",
        "TorqLaunchRule.kt",
        "TorqBinary.kt",
        "TorqLaunchGateState.kt",
        "TorqRollback.kt",
        "TorqRestartSteps.kt",
        "TorqPendingPrompt.kt",
      )
    }
  }
}

tasks.test {
  useJUnit()
  testLogging {
    events("failed")
    exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
  }
}
