import type { TorqNative } from '../src/nitroNative'
import {
  fakeNative as fakeLaunchNative,
  makeState,
  type FakeNative as FakeLaunchNative,
} from '../../torq-native-core/js/fakes'
import type { TorqState } from '../src/types'

export * from '../../torq-native-core/js/fakes'

/** The core's fake plus the NitroUI methods: announcements, fonts, placed assets, device info, screenshots and feedback. */
export type FakeNative = FakeLaunchNative & TorqNative

export function fakeNative(state: TorqState = makeState()): FakeNative {
  const native = fakeLaunchNative(state)
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      native.calls.push({ name, args })
    }
  return Object.assign(native, {
    hasFont: () => true,
    getLoadedAssets: () => '',
    readAssetFile: () => new ArrayBuffer(0),
    getAnnouncements: () => '[]',
    dismissAnnouncement: record('dismissAnnouncement'),
    getDeviceInfo: () => '{}',
    captureScreenshot: () => '',
    queueFeedback: () => '',
    getQueuedFeedback: () => '[]',
    dropQueuedFeedback: record('dropQueuedFeedback'),
    readQueuedScreenshot: () => new ArrayBuffer(0),
    getSentFeedback: () => '[]',
    recordFeedbackReplies: record('recordFeedbackReplies'),
  }) as FakeNative
}
