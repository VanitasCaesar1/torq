import { nitroProxy } from './proxy'

/** Reloads the JavaScript runtime now, so a staged update (or a rollback) loads without a cold launch. */
export function reload(): void {
  nitroProxy().getHybridClass('renderer.Application').reloadRuntime()
}
