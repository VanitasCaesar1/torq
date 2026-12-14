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
      include("TorqStore.kt", "TorqAssets.kt", "TorqVerify.kt", "TorqBase64.kt", "Main.kt")
      srcDir("src/main/kotlin")
    }
  }
}

application {
  mainClass.set("MainKt")
  // The run keeps a device program per phone: a capped heap and the cheap collector and compiler keep them light.
  // The cap is only a ceiling (a bundle arrives as one base64 line), so it leaves room for a real app's bundle.
  applicationDefaultJvmArgs = listOf("-Xmx256m", "-XX:+UseSerialGC", "-XX:TieredStopAtLevel=1", "-Xshare:auto")
}
