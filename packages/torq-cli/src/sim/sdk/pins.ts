// What `torq sim setup` downloads from Google, pinned (docs/designs/simulators.md, "The emulator"). A new version goes
// through the repeats of the check before a pin moves.

const REPOSITORY = 'https://dl.google.com/android/repository'

export interface Package {
  /** For messages, such as `the emulator 37.3.10`. */
  title: string
  url: string
  /** Bytes to download. */
  size: number
  /** The one Google publishes. */
  sha1: string
  /** Read from the same file, once its SHA-1 matched. */
  sha256: string
  /** The one folder the zip holds. */
  root: string
  /** Where that folder goes, under the SDK folder. */
  path: string
}

export interface ImagePackage extends Package {
  /** Google's name for the kind of image. */
  tag: string
  api: number
}

export const SIM_IMAGES = ['google_apis', 'plain'] as const
export type SimImage = (typeof SIM_IMAGES)[number]

export interface Pins {
  emulator: Package
  platformTools: Package
  images: Record<SimImage, ImagePackage>
  /** Where Google publishes the licence of these packages, and its id there. */
  licence: { url: string; id: string }
}

export const EMULATOR_VERSION = '37.3.10'

export const PINS: Pins = {
  emulator: {
    title: `the emulator ${EMULATOR_VERSION}`,
    url: `${REPOSITORY}/emulator-linux_x64-16970787.zip`,
    size: 350_068_887,
    sha1: '5f7314368fc6c05c937f6991bb4106214dc389e7',
    sha256: 'a4405349d8a9c52136ab7861e5331dc40e85574bd91cb8889a298a2ff4c52e26',
    root: 'emulator',
    path: 'emulator',
  },
  platformTools: {
    title: 'platform-tools 37.0.3',
    url: `${REPOSITORY}/platform-tools_r37.0.3-linux.zip`,
    size: 9_571_024,
    sha1: 'e1579b288a7ae4e9bc28dedec6a154d78b3c04ed',
    sha256: '214548146cadb2ca3508143d8a1d4be4c59de5bb837253e3ede89ed74cf450d1',
    root: 'platform-tools',
    path: 'platform-tools',
  },
  images: {
    google_apis: {
      title: 'the google_apis system image (Android API 35)',
      url: `${REPOSITORY}/sys-img/google_apis/x86_64-35_r09.zip`,
      size: 1_738_815_903,
      sha1: '0103e6dab21290c4b9d16550a3ce99476f884eef',
      sha256: 'c67b9ba0ff5bc0eb6d046871bfa228af14d4d47b02f0cdae94f048e511b7566e',
      root: 'x86_64',
      path: 'system-images/android-35/google_apis/x86_64',
      tag: 'google_apis',
      api: 35,
    },
    plain: {
      title: 'the plain system image (Android API 35)',
      url: `${REPOSITORY}/sys-img/android/x86_64-35_r02.zip`,
      size: 782_404_023,
      sha1: '2d857d170c0d1b827149565da34b3383e5306f7f',
      sha256: '6dd7de33e63ef105cf2fabea6badda1dbe7665c96d8908e5f6e1407e63ff4556',
      root: 'x86_64',
      path: 'system-images/android-35/default/x86_64',
      tag: 'default',
      api: 35,
    },
  },
  licence: { url: `${REPOSITORY}/repository2-3.xml`, id: 'android-sdk-license' },
}
