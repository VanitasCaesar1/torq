// The `sim` scenario's check, in a process of its own: `runCheck` from torq-cli, with its real `adb` calls, its real
// local server (the built `bun.js`) and a clock that runs fast. It takes a JSON file that describes a sim build and a
// signed update, prints the result as JSON and exits with the result's exit code. It is its own process because the
// harness's thread waits for the device, so a server on that thread could not answer it.
import { join } from 'node:path'
import { Adb, findAdb, spawnAdb } from '../../packages/torq-cli/src/sim/adb'
import type { SimBuildInfo } from '../../packages/torq-cli/src/sim/build'
import { runCheck, type Clock } from '../../packages/torq-cli/src/sim/check'
import type { LocalServerFiles } from '../../packages/torq-cli/src/sim/local-server'
import type { SignedPackage } from '../../packages/torq-cli/src/sim/types'
import { realStartServer } from '../../packages/torq-cli/src/commands/move-server'

export interface SimChildInput {
  id: string
  /** The project folder the check writes its `.torq` records in. */
  root: string
  out: string
  serial: string
  apk: string
  info: SimBuildInfo
  update: Omit<SignedPackage, 'bytecode' | 'assets'> & { bytecodeBase64: string }
  files: LocalServerFiles
  /** How many seconds of the check's clock pass in one real second. */
  speed: number
}

const input = (await Bun.file(process.argv[2] as string).json()) as SimChildInput

const began = Date.now()
const clock: Clock = {
  now: () => began + (Date.now() - began) * input.speed,
  sleep: (ms) => Bun.sleep(ms / input.speed),
}

const { bytecodeBase64, ...update } = input.update
const result = await runCheck(
  {
    id: input.id,
    borrowedDir: join(input.root, '.torq/sim/borrowed'),
    out: input.out,
    build: { dir: input.root, apk: input.apk, info: input.info },
    update: { ...update, bytecode: new Uint8Array(Buffer.from(bytecodeBase64, 'base64')), assets: null },
    git: { commit: null, dirty: false },
    nativeCode: 'unknown',
    adb: new Adb(input.serial, spawnAdb(findAdb(process.env), process.env)),
    sim: { kind: 'emulator', api: 35, abi: input.info.abi, image: null, emulator: null },
    bootMs: null,
    // As `torq sim check` has it: the sim is not Torq's, so the check puts everything back.
    borrowed: true,
    keep: false,
    replaceApp: false,
    also: [],
    broken: null,
  },
  { files: input.files, startServer: realStartServer, clock, log: (line) => console.error(line) },
)
process.stdout.write(`${JSON.stringify(result)}\n`)
process.exitCode = result.exitCode
