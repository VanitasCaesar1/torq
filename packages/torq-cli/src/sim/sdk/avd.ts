// The two files that describe the emulator's device. Torq writes them itself, new for each run, so every run starts with
// an empty data folder and `avdmanager`, which Google marks as deprecated, is not needed.
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ImagePackage } from './pins'

export const AVD_NAME = 'torq'

/** `<avd home>/torq.ini`: where the device's folder is. */
export function avdIni(avdHome: string, image: Pick<ImagePackage, 'api'>): string {
  return [
    'avd.ini.encoding=UTF-8',
    `path=${join(avdHome, `${AVD_NAME}.avd`)}`,
    `path.rel=avd/${AVD_NAME}.avd`,
    `target=android-${image.api}`,
    '',
  ].join('\n')
}

/**
 * `<avd home>/torq.avd/config.ini`: a 720x1520 phone with no camera and no sound. `hertz` is how often its screen is
 * drawn at most, 60 times a second when left out.
 */
export function avdConfig(image: Pick<ImagePackage, 'path' | 'tag'>, hertz?: number): string {
  const settings: Record<string, string> = {
    'avd.ini.encoding': 'UTF-8',
    AvdId: AVD_NAME,
    'avd.ini.displayname': AVD_NAME,
    'PlayStore.enabled': 'false',
    'abi.type': 'x86_64',
    'disk.dataPartition.size': '6G',
    'fastboot.forceColdBoot': 'yes',
    'hw.audioInput': 'no',
    'hw.audioOutput': 'no',
    'hw.camera.back': 'none',
    'hw.camera.front': 'none',
    'hw.cpu.arch': 'x86_64',
    'hw.cpu.ncore': '2',
    'hw.gpu.enabled': 'yes',
    'hw.keyboard': 'yes',
    'hw.lcd.density': '320',
    'hw.lcd.height': '1520',
    ...(hertz === undefined ? {} : { 'hw.lcd.vsync': String(hertz) }),
    'hw.lcd.width': '720',
    'hw.mainKeys': 'no',
    'hw.ramSize': '4096',
    // Relative to the SDK folder.
    'image.sysdir.1': `${image.path}/`,
    'tag.id': image.tag,
    'vm.heapSize': '256',
  }
  return Object.entries(settings)
    .map(([name, value]) => `${name}=${value}\n`)
    .join('')
}

/** Writes both into `<dir>/avd`, which it returns: the value of `ANDROID_AVD_HOME`. */
export async function writeAvd(dir: string, image: ImagePackage, hertz?: number): Promise<string> {
  const home = join(dir, 'avd')
  await mkdir(join(home, `${AVD_NAME}.avd`), { recursive: true })
  await writeFile(join(home, `${AVD_NAME}.ini`), avdIni(home, image))
  await writeFile(join(home, `${AVD_NAME}.avd`, 'config.ini'), avdConfig(image, hertz))
  return home
}
