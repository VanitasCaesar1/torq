import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sha256Hex } from 'torq-protocol'
import { ShipApi } from '../api'
import { platformOption, type ParsedCommand } from '../args'
import { readArtifact } from '../artifact/read'
import type { BuildDeps } from '../bundle/build'
import type { RnBuildDeps } from '../bundle/rn/build'
import { setupWarnings } from '../bundle/rn/setup'
import { detectFramework, otherUpdateSystem, otherUpdateSystemMessage, readCredential, readTorqConfig } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { headCommit } from '../git'
import { requireShipServer } from '../health'
import { checkSigner, checkToolchain, readAndroidKey, runGradle, safeName } from '../ship/build-android'
import { spawnRunner, type Runner } from '../ship/certs'
import { androidPackage, playStoreHighest, projectBuildNumber, takeBuildNumber, type NumberDeps } from '../ship/numbers'
import { prepareProject } from '../ship/project'
import { closeSession, openSession, recoverSessions, type Session } from '../ship/session'
import { spawnStream, type StreamRunner } from '../ship/stream'
import { connectPlay } from '../ship/stores/play'
import { binaryReport, proveArtifact, registerArtifact } from './binaries'
import { consoleUrl } from './console'
import { uploadFile } from './submit'

/** What `torq build` starts or reads on the machine. Tests replace each. */
export interface ShipBuildDeps {
  /** Expo, `nitro-ui` and Gradle: output goes to the person as it arrives. */
  run: StreamRunner
  /** `java`, `keytool`: short commands whose output is read. */
  tool: Runner
  /** The React Native setup checks of `torq doctor`. */
  setupWarnings: (root: string, expo: boolean, platform: 'ios' | 'android') => Promise<string[]>
}

export const realShipBuildDeps: ShipBuildDeps = { run: spawnStream, tool: spawnRunner, setupWarnings }

type Sleep = (ms: number) => Promise<void>

/** `torq build --platform android [--submit] [--json]`. Returns the exit code. */
export async function runBuild(
  ctx: Context,
  parsed: ParsedCommand,
  deps: { build: BuildDeps; rnBuild: RnBuildDeps; numbers: NumberDeps; sleep: Sleep; ship: ShipBuildDeps },
): Promise<number> {
  const platform = platformOption(parsed.values.platform, 'all')
  if (platform === 'ios') throw new CliError('torq build --platform ios is not available yet')
  if (platform !== 'android') throw new CliError('--platform android is required')
  const json = parsed.values.json === true
  const submit = parsed.values.submit === true
  // Progress goes to standard error with `--json`, so standard output holds the one JSON object.
  const log = json ? ctx.err : ctx.out

  // 1. Sessions that a crashed run left.
  const recovered = await recoverSessions(ctx.env).catch(() => [])
  if (recovered.length > 0) ctx.err(`torq: removed ${recovered.length} temporary folder(s) left by an earlier run`)

  // 2. The project: set up by `torq init`, with no other update system.
  const { root, url } = await consoleUrl(ctx)
  const config = await readTorqConfig(root)
  const token = await readCredential(root, ctx)
  await requireShipServer(ctx, url)
  const { framework, expo } = detectFramework(root)
  const other = otherUpdateSystem(root)
  if (other !== null) throw new CliError(otherUpdateSystemMessage(other))
  if (framework === 'react-native') {
    const problems = await deps.ship.setupWarnings(root, expo, platform)
    if (problems.length > 0) throw new CliError(problems.map((text) => text.replace(/^warning: /, '')).join('\n'))
  }

  let session: Session | null = null
  try {
    // 3. The native project.
    await prepareProject({ root, framework, expo, platform, env: ctx.env, run: deps.ship.run, log: ctx.err })

    // 4. The toolchain.
    const toolchain = await checkToolchain(root, ctx.env, deps.ship.tool)

    // 5. The upload key.
    session = await openSession(ctx.env)
    const key = await readAndroidKey(root, ctx.env, session, (value) => ctx.registerSecret?.(value))

    // 6. With --submit, what the upload needs, before a number is spent.
    let storeHighest: number | null
    if (submit) {
      const play = await connectPlay(
        { root, env: ctx.env, fetch: ctx.fetch, registerSecret: ctx.registerSecret },
        deps.sleep,
      )
      if (play === null)
        throw new CliError('no Play key is stored. Run `torq credentials import-play-key --json-key <file>`')
      const packageName = await androidPackage(root, framework, deps.numbers)
      if (packageName === null) throw new CliError("the project's Android package could not be found")
      await play.client.canRelease(play.token, packageName)
      storeHighest = await play.client.highestVersionCode(play.token, packageName)
    } else {
      storeHighest = await playStoreHighest(ctx, root, framework, platform, deps.numbers, deps.sleep)
    }

    // 7. The number. Nothing above has used one.
    const floor = Math.max(await projectBuildNumber(root, framework, platform, deps.numbers), storeHighest ?? 0)
    const buildNumber = await takeBuildNumber(
      new ShipApi(url, token, ctx.fetch),
      config.appId,
      platform,
      floor,
      storeHighest,
    )
    log(`Building ${config.appId} for android, build ${buildNumber}`)

    // 8. Gradle.
    const made = await runGradle({
      toolchain,
      key,
      buildNumber,
      framework,
      session,
      env: ctx.env,
      run: deps.ship.run,
      log: ctx.err,
    })

    // 9, 10. The bundle's number and signer, then a copy in `.torq/builds/`.
    const info = await readArtifact(made, undefined, framework)
    const at = info.binaryVersion.lastIndexOf('/')
    const versionName = info.binaryVersion.slice(0, at)
    if (at < 0 || info.binaryVersion.slice(at + 1) !== String(buildNumber))
      throw new CliError(
        `the bundle has versionCode ${at < 0 ? 'none' : info.binaryVersion.slice(at + 1)}, not ${buildNumber}: Gradle did not use the injected version code. Check that android/app/build.gradle does not set its own versionCode in a way that overrides it`,
      )
    await checkSigner(made, key.sha256, ctx.env, deps.ship.tool)
    const builds = join(root, '.torq', 'builds')
    await mkdir(builds, { recursive: true })
    const artifact = join(builds, `android-${safeName(versionName)}-${buildNumber}.aab`)
    await copyFile(made, artifact)

    // 11. Register the file, as `torq binaries register` does.
    const proof =
      framework === 'react-native'
        ? await proveArtifact(
            {
              root,
              artifact,
              appId: config.appId,
              rn: { config, expo, deps: deps.rnBuild, skipBundleParity: false },
              progress: log,
            },
            deps.build,
          )
        : await proveArtifact(
            { root, artifact, appId: config.appId, nitro: await deps.build.resolve(root), progress: log },
            deps.build,
          )
    const git = await headCommit(root)
    const binary = binaryReport(proof, git?.commit ?? null)
    await registerArtifact(ctx, root, binary)
    const bytes = new Uint8Array(await readFile(artifact))
    const sha256 = await sha256Hex(bytes)
    log(`Built ${artifact}`)
    log(
      `  android ${versionName}, build ${buildNumber}, sha256 ${sha256.slice(0, 12)}…, framework id ${proof.frameworkId.slice(0, 6)}…`,
    )
    log('  registered on the server')

    // 12. With --submit, the upload of `torq submit upload`. With `--json` its report joins this one.
    let upload: unknown = null
    let code = 0
    if (submit) {
      const lines: string[] = []
      const uploadCtx: Context = json ? { ...ctx, out: (line) => void lines.push(line) } : ctx
      code = await uploadFile(
        uploadCtx,
        artifact,
        { track: 'internal', force: false, noWait: false, waitMinutes: undefined, json },
        deps.sleep,
      )
      if (json) upload = JSON.parse(lines[lines.length - 1] ?? 'null')
    }
    if (json) {
      ctx.out(
        JSON.stringify({
          platform,
          artifact,
          sha256,
          size: bytes.byteLength,
          version: versionName,
          buildNumber,
          frameworkId: proof.frameworkId,
          registered: true,
          upload,
        }),
      )
    }
    return code
  } finally {
    // 13.
    if (session !== null) await closeSession(session)
  }
}
