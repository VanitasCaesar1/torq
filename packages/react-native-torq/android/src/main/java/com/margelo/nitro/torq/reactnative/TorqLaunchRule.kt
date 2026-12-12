// Generated from packages/torq-native-core/android/TorqLaunchRule.kt. Edit it there.
package com.margelo.nitro.torq

/** When an Android load counts as an attempt (R9). A pure function, so the shared vectors test it. */
object TorqLaunchRule {
  /**
   * A load counts when the activity created for it is a `ReactActivity`. Another activity created first in a headless
   * process, such as a call screen, shows no React Native screen.
   */
  fun counts(activityIsReact: Boolean): Boolean = activityIsReact
}
