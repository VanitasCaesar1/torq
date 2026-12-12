plugins {
  kotlin("jvm") version "2.2.0"
  application
}

// A device for the end-to-end test: the real TorqStore and TorqVerify from the Android module,
// compiled on the JVM, behind a line-based JSON protocol on two named pipes.
// A plain JVM has no org.json, so the build brings it.
val androidSources = layout.projectDirectory.dir("../../../packages/torq-native-core/android")

repositories {
  mavenCentral()
}

dependencies {
  implementation("org.json:json:20250517")
}

sourceSets {
  main {
    kotlin {
      srcDir(androidSources)
      include("TorqStore.kt", "TorqAssets.kt", "TorqVerify.kt", "Main.kt")
      srcDir("src/main/kotlin")
    }
  }
}

application {
  mainClass.set("MainKt")
}
