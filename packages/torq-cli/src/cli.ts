import { commandHelp, parseCommand, topLevelHelp } from './args'
import { realBuildDeps, type BuildDeps } from './bundle/build'
import { realRnBuildDeps, type RnBuildDeps } from './bundle/rn/build'
import { runAnnounce } from './commands/announce'
import { runBinaries } from './commands/binaries'
import { realShipBuildDeps, runBuild, type ShipBuildDeps } from './commands/build'
import { runChecks } from './commands/checks'
import { runCredentials } from './commands/credentials'
import { runExperiment } from './commands/experiment'
import { runFeedback } from './commands/feedback'
import { runInbox } from './commands/inbox'
import { runKeys } from './commands/keys'
import { openInBrowser, runConsole } from './commands/console'
import {
  deployOptions,
  runDeploy,
  findServerFiles,
  runWrangler,
  type DeployDeps,
  type WranglerRunner,
} from './commands/deploy'
import { initOptions, realInitDeps, runInit, type InitDeps } from './commands/init'
import { runLogin, runLogout } from './commands/login'
import { realMoveDeps, runMove, type MoveDeps } from './commands/move'
import { runNotify } from './commands/notify'
import { runPin } from './commands/pin'
import { runInsights } from './commands/insights'
import { publishOptions, runPublish } from './commands/publish'
import { runReleases } from './commands/releases'
import { runRollback } from './commands/rollback'
import { runRollout } from './commands/rollout'
import { runSim } from './commands/sim'
import { realHostDeps, runSimHost, type HostDeps } from './commands/sim-host'
import { realSimCheckDeps, type SimCheckDeps } from './commands/sim-check'
import { runSourceMap } from './commands/source-map'
import { runSubmit } from './commands/submit'
import { runSymbolicate } from './commands/symbolicate'
import type { Context } from './context'
import { realShipDoctorDeps, type ShipDoctorDeps } from './ship/doctor'
import { realNumberDeps, type NumberDeps } from './ship/numbers'
import { realSleep } from './ship/stores/play'
import { printable } from './printable'
import { createMasker } from './ship/redact'
import { KEEPER_COMMAND, runKeeper } from './sim/host/tunnel'
import { CliError } from './errors'

declare const __TORQ_CLI_VERSION__: string | undefined

export interface CliDeps {
  build: BuildDeps
  /** The steps of a React Native publish: the fingerprint, Metro and hermesc. */
  rnBuild: RnBuildDeps
  deploy: () => DeployDeps
  /** What `torq move` needs: wrangler, the bundled server, the R2 bucket, the in-process server and DNS lookups. */
  move: () => MoveDeps
  open: (url: string) => Promise<void>
  /** Runs wrangler, for the commands that change a Worker's secrets. */
  wrangler: WranglerRunner
  /** What `torq init` starts: the package manager. */
  init: InitDeps
  /** What reads a project's build numbers: Expo's config and `xcodebuild`. */
  numbers: NumberDeps
  /** Waits between retries of a store's 429 and 5xx answers. */
  sleep: (ms: number) => Promise<void>
  /** What `torq build` starts: Gradle, Expo, `keytool` and the setup checks. */
  ship: ShipBuildDeps
  /** What the Ship checks of `torq doctor` read. */
  shipDoctor: ShipDoctorDeps
  /** What `torq sim check` uses outside the project: adb, the local server and the clock. */
  simCheck: SimCheckDeps
  /** What the sim host commands reach: `ssh`, the tunnel and a person's Ctrl+C. */
  simHost: HostDeps
}

export const realCliDeps: CliDeps = {
  build: realBuildDeps,
  rnBuild: realRnBuildDeps,
  deploy: () => ({ run: runWrangler, server: findServerFiles() }),
  move: realMoveDeps,
  open: openInBrowser,
  wrangler: runWrangler,
  init: realInitDeps,
  numbers: realNumberDeps,
  sleep: realSleep,
  ship: realShipBuildDeps,
  shipDoctor: realShipDoctorDeps,
  simCheck: realSimCheckDeps,
  simHost: realHostDeps,
}

/** Runs one command. Returns the process exit code. */
export async function runCli(argv: string[], context: Context, deps: CliDeps = realCliDeps): Promise<number> {
  // Every line a command prints may carry text a device or the server sent, so it is cleaned in one place. The same
  // place masks store secrets, which also covers the error line below. GitHub's `::add-mask::` lines go to standard
  // error, which the runner reads too, so `--json` output and piped values stay clean.
  const masker = createMasker(context.env, context.err)
  const ctx: Context = {
    ...context,
    out: (line) => context.out(printable(masker.mask(line), true)),
    err: (line) => context.err(printable(masker.mask(line), true)),
    registerSecret: masker.add,
    mask: masker.mask,
    outSecret: (value) => context.out(printable(value, true)),
  }
  try {
    if (argv[0] === '--version' || argv[0] === '-v') {
      ctx.out(typeof __TORQ_CLI_VERSION__ === 'string' ? __TORQ_CLI_VERSION__ : 'dev')
      return 0
    }
    // The process that holds a tunnel open. Torq starts it itself, so it is no command of the help.
    if (argv[0] === KEEPER_COMMAND && argv[1] !== undefined) {
      await runKeeper(argv[1], context.env)
      return 0
    }
    // Sims are built behind a switch until their last pull request (docs/designs/simulators.md, SD12).
    const experimental = context.env.TORQ_EXPERIMENTAL_SIM === '1'
    const parsed = parseCommand(argv, { experimental })
    if (parsed.command === null) {
      ctx.out(topLevelHelp())
      return 0
    }
    if (parsed.help) {
      ctx.out(commandHelp(parsed.command, parsed.subcommand, { experimental }))
      return 0
    }
    switch (parsed.command) {
      case 'init':
        await runInit(ctx, initOptions(parsed), deps.init)
        break
      case 'pin':
        await runPin(ctx)
        break
      case 'deploy':
        await runDeploy(ctx, deps.deploy, deployOptions(parsed))
        break
      case 'keys':
        await runKeys(ctx, parsed, { wrangler: deps.wrangler })
        break
      case 'move':
        await runMove(ctx, parsed, deps.move())
        break
      case 'publish':
      case 'doctor':
        return await runPublish(ctx, publishOptions(parsed), deps.build, deps.rnBuild, deps.shipDoctor)
      case 'releases':
        await runReleases(ctx, parsed)
        break
      case 'rollout':
        await runRollout(ctx, parsed)
        break
      case 'rollback':
        await runRollback(ctx, parsed)
        break
      case 'experiment':
        await runExperiment(ctx, parsed)
        break
      case 'insights':
        return await runInsights(ctx, parsed)
      case 'symbolicate':
        return await runSymbolicate(ctx, parsed)
      case 'source-map':
        await runSourceMap(ctx, parsed)
        break
      case 'login':
        await runLogin(ctx, parsed, { open: deps.open })
        break
      case 'logout':
        await runLogout(ctx)
        break
      case 'console':
        await runConsole(ctx, parsed, { open: deps.open, wrangler: deps.wrangler })
        break
      case 'checks':
        await runChecks(ctx, parsed)
        break
      case 'feedback':
        await runFeedback(ctx, parsed)
        break
      case 'inbox':
        await runInbox(ctx, parsed)
        break
      case 'binaries':
        return await runBinaries(ctx, parsed, deps.build, deps.rnBuild, deps.numbers, deps.sleep)
      case 'build':
        return await runBuild(ctx, parsed, {
          build: deps.build,
          rnBuild: deps.rnBuild,
          numbers: deps.numbers,
          sleep: deps.sleep,
          ship: deps.ship,
        })
      case 'credentials':
        return await runCredentials(ctx, parsed, { ship: deps.ship, sleep: deps.sleep })
      case 'submit':
        return await runSubmit(ctx, parsed, deps.numbers, deps.sleep)
      case 'sim':
        return await runSim(ctx, parsed, {
          build: deps.build,
          rnBuild: deps.rnBuild,
          ship: deps.ship,
          check: deps.simCheck,
          host: deps.simHost,
        })
      case 'sim-host':
        await runSimHost(ctx, parsed, deps.simHost)
        break
      case 'announce':
        await runAnnounce(ctx, parsed)
        break
      case 'notify':
        await runNotify(ctx, parsed)
        break
    }
    return 0
  } catch (error) {
    const message = error instanceof CliError || error instanceof Error ? error.message : String(error)
    ctx.err(`torq: ${message}`)
    return 1
  }
}
