// Moving mode (move-to-docker.md, MD5): while a server moves to Docker, each old Worker serves only the reads the move
// needs and refuses the rest, so the database stays still while it is copied. It is a Worker variable, `TORQ_MOVING=1`,
// that the CLI sets for the length of the move.
//
//   device Worker    `GET /v1/health` and `GET /v1/bundles/<sha>`
//   console Worker   `GET /v1/health`; its cron does nothing (its static files load without running the Worker)
//
// Each handler checks first and answers everything else with `movingResponse()`. A device does not read a 503, so a
// launch that gets one keeps its queued events and its installed bundle and is answered after cut-over.
import { errorResponse } from './http'

/** True when the variable is exactly `1`. Any other value, or none, is a server that is not moving. */
export function isMoving(env: { TORQ_MOVING?: string }): boolean {
  return env.TORQ_MOVING === '1'
}

/** The answer to every request moving mode does not serve: 503, code `moving`. */
export function movingResponse(): Response {
  return errorResponse('moving', 'This server is moving to Docker; try again after cut-over')
}
