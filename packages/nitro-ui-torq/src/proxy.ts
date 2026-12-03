/** NitroUI's native class registry, reached through the global so Torq adds no framework imports. */
interface NitroProxy {
  buildType: 'debug' | 'release'
  hasHybridClass(key: string): boolean
  getHybridClass(key: string): any
}

export function nitroProxy(): NitroProxy {
  return (globalThis as any).NitroModulesProxy
}
