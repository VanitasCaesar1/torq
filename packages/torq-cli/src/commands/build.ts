import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { sha256Hex, type Platform } from 'torq-protocol'
import { ShipApi } from '../api'
import { platformOption, stringOption, type ParsedCommand } from '../args'
import { readArtifact } from '../artifact/read'
import type { BuildDeps } from '../bundle/build'
import { preparedEnvFile, requireNoNitroOtaBuild } from '../bundle/nitro-config'
import { hasProviderBundler } from '../bundle/resolve'
import { checkRnJavaScript, NO_CLIENT, NO_PROVIDER, type RnBuildDeps } from '../bundle/rn/build'
import { setupWarnings } from '../bundle/rn/setup'
import {
  detectFramework,
  otherUpdateSystem,
  otherUpdateSystemMessage,
  readAppJson,
  readCredential,
  readTorqConfig,
} from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { headCommit } from '../git'
import { requireShipServer } from '../health'
import { checkSigner, checkToolchain, readAndroidKey, runGradle, safeName } from '../ship/build-android'
import {
  answersEncryption,
  checkIpa,
  findProject,
  mainTarget,
  planSigning,
  readIosCredentials,
  readTargets,
  runXcode,
} from '../ship/build-ios'
import { spawnRunner, type Runner } from '../ship/certs'
import {
  androidPackage,
  appleStoreHighest,
  iosIdentity,
  playStoreHighest,
  projectBuildNumber,
  takeBuildNumber,
  type NumberDeps,
} from '../ship/numbers'
import { prepareProject } from '../ship/project'
import { closeSession, openSession, recoverSessions, type Session } from '../ship/session'
import { spawnStream, type StreamRunner } from '../ship/stream'
import { connectApple } from '../ship/stores/apple'
import { connectPlay } from '../ship/stores/play'
import { checkXcode } from '../ship/xcode'
import { binaryReport, proveArtifact, registerArtifact } from './binaries'
import { consoleUrl } from './console'
import { ENCRYPTION_MESSAGE, explainApple, NO_ASC_KEY, uploadFile } from './submit'

/** What `torq build` starts or reads on the machine. Tests replace each. */
export interface ShipBuildDeps {
  /** Expo, `nitro-ui`, CocoaPods, Gradle and `xcodebuild archive`: output goes to the person as it arrives. */
  run: StreamRunner
  /** `java`, `keytool`, `security` and `xcodebuild -version`: short commands whose output is read. */
  tool: Runner
  /** The React Native setup checks of `torq doctor`. */
  setupWarnings: (root: string, expo: boolean, platform: 'ios' | 'android') => Promise<string[]>
}

export const realShipBuildDeps: ShipBuildDeps = { run: spawnStream, tool: spawnRunner, setupWarnings }

type Sleep = (ms: number) => Promise<void>

/** `torq build --platform ios|android [--scheme <name>] [--submit] [--json]`. Returns the exit code. */
export async function runBuild(
  ctx: Context,
  parsed: ParsedCommand,
  deps: { build: BuildDeps; rnBuild: RnBuildDeps; numbers: NumberDeps; sleep: Sleep; ship: ShipBuildDeps },
): Promise<number> {
  const choice = platformOption(parsed.values.platform, 'all')
  if (choice === 'all') throw new CliError('--platform ios or --platform android is required')
  const platform: Platform = choice
  const scheme = stringOption(parsed.values.scheme)
  if (scheme !== undefined && platform !== 'ios') throw new CliError('--scheme is for iOS builds')
  const json = parsed.values.json === true
  const submit = parsed.values.submit === true
  // Progress goes to standard error with `--json`, so standard output holds the one JSON object.
  const log = json ? ctx.err : ctx.out

  // 1. Sessions that a crashed run left.
  const recovered = await recoverSessions(ctx.env, deps.ship.tool).catch(() => [])
  if (recovered.length > 0) ctx.err(`torq: removed ${recovered.length} temporary folder(s) left by an earlier run`)

  // 2. The project: set up by `torq init`, with no other update system.
  const { root, url } = await consoleUrl(ctx)
  const config = await readTorqConfig(root)
  const token = await readCredential(root, ctx)
  await requireShipServer(ctx, url)
  const { framework, expo } = detectFramework(root)
  const other = otherUpdateSystem(root)
  if (other !== null) throw new CliError(otherUpdateSystemMessage(other))
  // NitroUI 0.7's env file: `nitro-ui prepare --env-file` records it for Xcode and Gradle, so the native build and the
  // proof read the same file. It comes from NITRO_ENV_FILE, as publish reads it. 0.3.x reads no env file.
  let nitroEnvFile: string | undefined
  if (framework === 'nitro-ui') {
    // An ota.enabled app is refused here, before Xcode or Gradle has run and a build number has been taken.
    const nitro = await deps.build.resolve(root)
    requireNoNitroOtaBuild(await readAppJson(root), nitro)
    const selected = ctx.env.NITRO_ENV_FILE
    if (hasProviderBundler(nitro.cliVersion) && selected !== undefined && selected !== '') {
      nitroEnvFile = isAbsolute(selected) ? selected : resolve(root, selected)
      if (!existsSync(nitroEnvFile)) throw new CliError(`NITRO_ENV_FILE names ${nitroEnvFile}, which does not exist`)
      if (platform === 'ios' && /[$\r\n]|^\s|\s$/.test(nitroEnvFile)) {
        throw new CliError(
          `NITRO_ENV_FILE (${nitroEnvFile}) has $, a line break or spaces at either end, which NitroUI's Xcode build settings cannot hold, so Xcode would build with the app root's .env files. Move the file or unset NITRO_ENV_FILE`,
        )
      }
    }
  }
  /** After `nitro-ui prepare`: the file it recorded is the one asked for, or Xcode and Gradle would use another. */
  const checkPreparedEnvFile = (): void => {
    if (nitroEnvFile === undefined) return
    const prepared = preparedEnvFile(root, platform)
    if (prepared !== nitroEnvFile) {
      throw new CliError(
        `nitro-ui prepare did not record NITRO_ENV_FILE (${nitroEnvFile}) for ${platform}${prepared === undefined ? '' : `; it recorded ${prepared}`}, so the native build would not use it. The proof of the build would then rebuild with another file`,
      )
    }
  }
  if (framework === 'react-native') {
    const problems = await deps.ship.setupWarnings(root, expo, platform)
    if (problems.length > 0) throw new CliError(problems.map((text) => text.replace(/^warning: /, '')).join('\n'))
    // The JavaScript, before any native step: a build without these never takes an update.
    log(`Checking the app's JavaScript for ${platform}`)
    const js = await checkRnJavaScript({ root, config, platform, expo }, deps.rnBuild)
    if (!js.hasClient) throw new CliError(NO_CLIENT)
    if (!js.rendersProvider) throw new CliError(NO_PROVIDER)
  }

  const held: { session: Session | null } = { session: null }
  const register = (value: string): void => ctx.registerSecret?.(value)
  type Built = { artifact: string; versionName: string; buildNumber: number }

  /** The iOS half: checks first, then the number, then Xcode (docs/designs/ship.md, "How a build runs"). */
  async function buildIos(): Promise<Built> {
    // 3. The session first: a second iOS build of this user is refused before anything is built or changed.
    const session = (held.session = await openSession(ctx.env, { ios: true }))
    await prepareProject({
      root,
      framework,
      expo,
      platform,
      env: ctx.env,
      nitroEnvFile,
      run: deps.ship.run,
      log: ctx.err,
    })
    checkPreparedEnvFile()

    // 4. Xcode, the project, and its targets.
    await checkXcode(framework, ctx.env, deps.ship.tool)
    const project = findProject(root, framework, scheme)
    const targets = await readTargets(project, ctx.env, deps.ship.tool)
    const main = mainTarget(targets)
    if (submit && !(await answersEncryption(main))) throw new CliError(ENCRYPTION_MESSAGE)

    // 5. The credentials: a profile for every target, trusting the stored certificate.
    const credentials = await readIosCredentials(root, ctx.env, register)
    const entries = planSigning(targets, credentials)

    // 6. With --submit, what the upload needs, before a number is spent.
    let storeHighest: number | null
    if (submit) {
      const apple = await connectApple(
        { root, env: ctx.env, fetch: ctx.fetch, registerSecret: ctx.registerSecret },
        deps.sleep,
      )
      if (apple === null) throw new CliError(NO_ASC_KEY)
      const version = main.marketingVersion ?? (await iosIdentity(root, framework, deps.numbers))?.version
      if (version === undefined) throw new CliError("the app's marketing version could not be found")
      let appId: string | null
      try {
        appId = await apple.client.appExists(main.bundleId)
      } catch (error) {
        throw explainApple(error, main.bundleId)
      }
      if (appId === null)
        throw new CliError(
          `App Store Connect has no app with bundle id ${main.bundleId} that this key can see. Create the app in App Store Connect (My Apps) first, and check the key's access`,
        )
      storeHighest = await apple.client.highestBuild(appId, version)
    } else {
      storeHighest = await appleStoreHighest(ctx, root, framework, platform, deps.numbers, deps.sleep)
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
    log(`Building ${config.appId} for ios, build ${buildNumber}`)

    // 8. Xcode: archive and export in a temporary keychain.
    const made = await runXcode({
      session,
      project,
      entries,
      credentials,
      buildNumber,
      env: ctx.env,
      run: deps.ship.run,
      security: deps.ship.tool,
      register,
      log: ctx.err,
    })

    // 9, 10. Every bundle's number, then a copy in `.torq/builds/`.
    const info = await checkIpa(made, buildNumber, framework)
    const versionName = info.binaryVersion.slice(0, info.binaryVersion.lastIndexOf('/'))
    const builds = join(root, '.torq', 'builds')
    await mkdir(builds, { recursive: true })
    const artifact = join(builds, `ios-${safeName(versionName)}-${buildNumber}.ipa`)
    await copyFile(made, artifact)
    return { artifact, versionName, buildNumber }
  }

  async function buildAndroid(): Promise<Built> {
    // 3. The native project.
    await prepareProject({
      root,
      framework,
      expo,
      platform,
      env: ctx.env,
      nitroEnvFile,
      run: deps.ship.run,
      log: ctx.err,
    })
    checkPreparedEnvFile()

    // 4. The toolchain.
    const toolchain = await checkToolchain(root, ctx.env, deps.ship.tool)

    // 5. The upload key.
    const session = (held.session = await openSession(ctx.env))
    const key = await readAndroidKey(root, ctx.env, session, register)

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
    return { artifact, versionName, buildNumber }
  }

  try {
    const { artifact, versionName, buildNumber } = platform === 'ios' ? await buildIos() : await buildAndroid()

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
            {
              root,
              artifact,
              appId: config.appId,
              nitro: await deps.build.resolve(root),
              // What `prepare` recorded, which is what Xcode or Gradle just built with.
              envFile: (platform) => ({ file: preparedEnvFile(root, platform), warning: null }),
              progress: log,
            },
            deps.build,
          )
    const git = await headCommit(root)
    const binary = binaryReport(proof, git?.commit ?? null)
    await registerArtifact(ctx, root, binary)
    const bytes = new Uint8Array(await readFile(artifact))
    const sha256 = await sha256Hex(bytes)
    log(`Built ${artifact}`)
    log(
      `  ${platform} ${versionName}, build ${buildNumber}, sha256 ${sha256.slice(0, 12)}…, framework id ${proof.frameworkId.slice(0, 6)}…`,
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
    // 13. The keychain, the profiles and the project files go back, and the temporary folder is removed.
    if (held.session !== null)
      await closeSession(held.session, { security: deps.ship.tool, env: ctx.env }).catch((error: unknown) => {
        ctx.err(
          `warning: could not undo every change of this build (${error instanceof Error ? error.message : String(error)}). The next \`torq build\` or \`torq credentials\` tries again`,
        )
      })
  }
}
