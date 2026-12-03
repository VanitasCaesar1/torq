export interface TorqInfo {
  currentUpdateId: string | null
  isEmbedded: boolean
}

/** The update this runtime runs, or the embedded bundle when `currentUpdateId` is null. */
export function useTorq(): TorqInfo {
  const currentUpdateId = globalThis.__torqUpdateId ?? null
  return { currentUpdateId, isEmbedded: currentUpdateId === null }
}
