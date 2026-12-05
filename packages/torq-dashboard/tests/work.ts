import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Where the screens server keeps its database and logs. Another checkout can run its own server at the same time:
 * give it its own `TORQ_SCREENS_WORK` and `TORQ_SCREENS_PORT`.
 */
export const SCREENS_WORK = process.env.TORQ_SCREENS_WORK ?? join(tmpdir(), 'torq-screens')
