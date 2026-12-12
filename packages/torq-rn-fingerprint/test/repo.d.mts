export function git(root: string, ...args: string[]): string
export function makeRepo(
  name: 'bare-088' | 'bare-089' | 'expo-58-cng' | 'expo-59-cng' | 'expo-59-bare',
  options?: { autolinking?: Record<string, unknown> | null; commit?: boolean },
): string
export function stubReactNativeCli(root: string, dependencies?: Record<string, unknown>): void
export function write(root: string, path: string, text: string): void
export function removeAll(): void
export function commitAll(root: string, message?: string): void
