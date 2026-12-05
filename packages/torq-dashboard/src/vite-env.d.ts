/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "1" builds the /_kit route into a test-only build (`vite build --mode kit`). Never set for the shipped build. */
  readonly VITE_KIT?: string
}
