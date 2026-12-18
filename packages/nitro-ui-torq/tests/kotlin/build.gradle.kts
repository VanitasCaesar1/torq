plugins {
  kotlin("jvm") version "2.2.0"
}

// Compiles the Android-free launch chain on the JVM. The store and its vectors are tested in packages/torq-native-core/tests/kotlin.
// A plain JVM has no org.json, so the tests bring it.
val androidSources = layout.projectDirectory.dir("../../android/src/main/java/com/margelo/nitro/torq")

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
      include("TorqLaunchChain.kt")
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
