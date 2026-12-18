package com.margelo.nitro.torq

import com.margelo.nitroui.runtime.NitroActivity

/**
 * Deprecated: extend `NitroActivity`. [TorqInitializer] installs Torq without a base class, so this does nothing now.
 * It stays for one release so an app that still extends it compiles; remove it from `MainActivity`.
 */
@Deprecated("Extend NitroActivity; TorqInitializer installs Torq.")
open class TorqActivity : NitroActivity()
