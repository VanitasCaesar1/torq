import { parseArgs } from 'node:util'
import { WEBHOOK_EVENTS } from 'torq-server/src/notifications/events'
import { CliError } from './errors'

/**
 * `hidden`: an experimental option. It is left out of help, and without the switch it is unknown. `note` is its help
 * line, printed with the switch only, so a hidden option is in neither `usage` nor `notes`.
 */
type OptionSpec = { type: 'string' | 'boolean'; multiple?: boolean; short?: string; hidden?: boolean; note?: string }

export interface CommandSpec {
  usage: string
  summary: string
  options: Record<string, OptionSpec>
  positionals: number
  /** Positionals past `positionals` that are allowed too; a command that reads them checks that they make sense. */
  optionalPositionals?: number
  /** Extra lines for `torq <command> --help`. */
  notes?: readonly string[]
  /** A command with subcommands (`torq console claim`) names the next word; each has its own options and positionals. */
  subcommands?: Record<string, CommandSpec>
  /** The subcommand that runs when none is named (`torq inbox` lists). It also takes the options of its own. */
  defaultSubcommand?: string
  /**
   * An experimental command. It is left out of the list in `torq --help`, and without the switch (`parseCommand`'s
   * `experimental`) it answers exactly as a command that does not exist.
   */
  hidden?: boolean
  /**
   * Set on a command that takes a secret on standard input. Any argument but `--help` is refused with this text, which
   * never repeats what was typed: the parser's own message would print a key that was passed by mistake.
   */
  noArguments?: string
  /** With `noArguments`: words that are still allowed, such as a flag that says where the secret comes from. */
  allowedArguments?: readonly string[]
}

const platform: OptionSpec = { type: 'string' }
const channel: OptionSpec = { type: 'string' }

export const COMMANDS = {
  init: {
    usage: 'torq init [--no-pin] [--no-install] [--target cloudflare|docker --server-url <url>]',
    summary: 'Install the Torq packages, write torq.json and a signing key, and pin the framework',
    notes: [
      "It installs what the app lacks: nitro-ui-torq (NitroUI) or react-native-torq and react-native-nitro-modules (React Native; Expo through `npx expo install`), and torq-cli as a dev dependency, with the app's package manager (the packageManager field, else the lockfile, else Bun). It runs before Torq writes torq.json or the keys, so a failed install writes neither (the package manager may already have changed package.json and the lockfile), and a rerun skips the packages already added. At a Yarn Classic or pnpm workspace root it adds `-W` or `-w`.",
      'In a React Native project it writes `framework: "react-native"` and pins nothing: React Native uses a fingerprint (see `torq doctor`). For an Expo app it also writes `publicKeys` into torq.json, which a prebuild on a build machine reads; for a bare app it prints the edits to make. It refuses a project that uses another update system, a React Native version other than 0.88 and 0.89, and an app with the new architecture off.',
      '--no-pin               do not write the framework pin (NitroUI only)',
      '--no-install           install nothing; print the commands to run instead',
      '--target <t>           where the server runs: cloudflare (the default) or docker',
      '--server-url <url>     for --target docker: the address the server will have, such as https://torq.example.com',
    ],
    options: {
      'no-pin': { type: 'boolean' },
      'no-install': { type: 'boolean' },
      target: { type: 'string' },
      'server-url': { type: 'string' },
    },
    positionals: 0,
  },
  pin: {
    usage: 'torq pin',
    summary: 'Write src/torq-framework-pin.ts and import it from the app entry',
    notes: ['NitroUI only. A React Native project uses a fingerprint instead, which `torq doctor` prints.'],
    options: {},
    positionals: 0,
  },
  deploy: {
    usage: 'torq deploy [--domain <host>] [--force] [--rotate-admin-token] [--move-server] [--new-statement-key]',
    summary: 'Deploy the Workers to your Cloudflare account, or write the Docker folder',
    notes: [
      'On Cloudflare (the default) it deploys the device and console Workers.',
      'With "target": "docker" in torq.json it writes .torq/docker/ for `docker compose up -d` and deploys nothing.',
      '--new-statement-key lets the certify step sign with the primary release key even when the stored statement was signed with another. Use it once every build in use trusts that key.',
    ],
    options: {
      domain: { type: 'string' },
      force: { type: 'boolean' },
      'rotate-admin-token': { type: 'boolean' },
      'move-server': { type: 'boolean' },
      'new-statement-key': { type: 'boolean' },
    },
    positionals: 0,
  },
  keys: {
    usage: 'torq keys <certify|rotate-server>',
    summary: "Certify the server's signing key for this app, or replace it",
    options: {},
    positionals: 0,
    notes: [
      'The server signs launch answers with its own key. Your release key vouches for it with a statement; devices check the statement, then the answer.',
      'The commands need the admin token: TORQ_ADMIN_TOKEN or .torq/admin-token. The server key is in .torq/server-key.pub, which other apps on the same server copy.',
    ],
    subcommands: {
      certify: {
        usage: 'torq keys certify',
        summary: "Sign and upload this app's statement for the server's current key, and print the native config",
        notes: [
          'It refuses when the server signs with a key other than the one in .torq/server-key.pub: copy the current file first.',
          'It writes minStatementSeq to torq.json. Once no app names the previous key, it removes that key from the server.',
          'It signs with the release key that signed the stored statement, when .torq holds it, so builds from before a release-key rotation keep verifying. It refuses when that key is gone: put it back, or pass --new-statement-key once every build in use trusts the primary key.',
        ],
        options: { 'new-statement-key': { type: 'boolean' } },
        positionals: 0,
      },
      'rotate-server': {
        usage: 'torq keys rotate-server',
        summary: 'Replace the server key, then certify this app. Use it after the key leaks',
        notes: [
          'It refuses while both key slots are set: certify the remaining apps first.',
          'Every other app on the server copies the new .torq/server-key.pub and runs `torq keys certify` in its own repo.',
          'On Docker it rewrites .torq/docker/.env and stops: copy the folder, restart, then run `torq keys certify`.',
        ],
        options: {},
        positionals: 0,
      },
    },
  },
  move: {
    usage: 'torq move <prepare|export|cutover|abort|finish|sign>',
    summary: 'Move a live Cloudflare server to Docker at the same address',
    options: {},
    positionals: 0,
    notes: [
      'It moves a custom-domain server to Docker without a store build. A workers.dev server is refused: it can never leave Cloudflare.',
      'Run prepare, then sign in each other app checkout, then export, copy the files to the host, cutover, and a week later finish. Every command can be run again after a stop, and abort undoes the move before cutover.',
      'The R2 and Cloudflare tokens are typed at a prompt, held in memory and never written. The state is in .torq/move/, which holds the database and the new server key: keep it private.',
    ],
    subcommands: {
      prepare: {
        usage: 'torq move prepare [--account-id <id>] [--new-statement-key]',
        summary:
          'Check the server, make the new server key and statements, and stage the objects; changes nothing on Cloudflare',
        notes: [
          'It asks for the R2 access key id and secret (an R2 API token with Object Read on the bucket). The account id comes from --account-id, then CLOUDFLARE_ACCOUNT_ID, then a prompt.',
          'It refuses while a ramp is running (pause its release first), when the Workers differ from this CLI in version or schema, and when the server is a workers.dev address.',
          '--new-statement-key signs with the primary release key even when the stored statement was signed with another. Use it once every build in use trusts that key.',
        ],
        options: { 'account-id': { type: 'string' }, 'new-statement-key': { type: 'boolean' } },
        positionals: 0,
      },
      export: {
        usage: 'torq move export [--account-id <id>] [--new-statement-key]',
        summary: 'Start moving mode, export the database, build and check torq.db, and print the copy commands',
        notes: [
          'In moving mode the old Workers serve only health and bundles, so launches fail and devices keep their events and their installed bundle. No update reaches a device, and publish, rollback and experiment end are refused, until cutover. `torq move abort` ends it.',
          'It refuses until every other app has a statements file from `torq move sign`.',
        ],
        options: { 'account-id': { type: 'string' }, 'new-statement-key': { type: 'boolean' } },
        positionals: 0,
      },
      cutover: {
        usage: 'torq move cutover (--ip <v4> | --ipv6 <v6>) --host-checked [--account-id <id>]',
        summary: 'Point the address at the Docker host, delete the Workers and switch this checkout to Docker',
        notes: [
          'The point of no return is the detach of the Custom Domains. It asks for a Cloudflare API token with Account, Workers Scripts, Edit, Zone, Workers Routes, Edit, Zone, Zone, Read, and Zone, DNS, Edit.',
          '--host-checked says `docker compose ps torq` shows healthy on the host.',
        ],
        options: {
          ip: { type: 'string' },
          ipv6: { type: 'string' },
          'host-checked': { type: 'boolean' },
          'account-id': { type: 'string' },
        },
        positionals: 0,
      },
      abort: {
        usage: 'torq move abort [--account-id <id>]',
        summary: 'Undo the move before cutover finishes: redeploy the Workers without moving mode',
        notes: [
          'After the Custom Domains were detached it also deletes the DNS records cutover made, waits for the Workers, and certifies the old server key again. That needs a Cloudflare API token.',
          'After cutover the Workers are gone, and the rollback is manual (see the docs).',
        ],
        options: { 'account-id': { type: 'string' } },
        positionals: 0,
      },
      finish: {
        usage: 'torq move finish [--now]',
        summary: 'Seven days after cutover: print the commands that delete the D1 database and the R2 bucket',
        options: { now: { type: 'boolean' } },
        positionals: 0,
      },
      sign: {
        usage: 'torq move sign <input-file> [--new-statement-key] [--out <file>]',
        summary: "Sign this app's statements for the move, offline, in another app's checkout",
        notes: [
          '<input-file> is .torq/move/sign-input.json from the checkout that ran `torq move prepare`. Copy the file this writes (default ./<appId>.statements.json) to .torq/move/statements/ there.',
          'It prints the new key id to compare with the one `prepare` printed, and the minStatementSeq to set in torq.json after cutover.',
        ],
        options: { 'new-statement-key': { type: 'boolean' }, out: { type: 'string' } },
        positionals: 1,
      },
    },
  },
  publish: {
    usage:
      'torq publish [--platform ios|android|all] [--channel <c>] [--rollout <1-100>] [--message <m>] [--critical] [--stopped] [--ramp <p1,p2,…> [--dwell <1h…168h|1d…7d>] [--min-launches <n>] [--replace-ramp]] [--source-map paths|none] [--require-source-map] [--no-assets] [--force] [--dry-run] [--check] [--json]',
    summary: 'Build, sign and upload an update',
    notes: [
      "In a React Native project it bundles with the command the store build runs (`react-native/scripts/bundle.js`, or `expo export:embed` for Expo) and Node 22.11 or later, then compiles with the hermesc of `hermes-compiler`. Run it with the environment of the store build (for EAS, the profile's `env`). `torq.json` `bundle` holds the settings the app changed. It refuses a bundle without `__torqClient`, an engine that differs from the installed react-native-torq, and a registered build on this fingerprint with another Hermes bytecode version. --check stops after the fingerprint and bytecode version, without bundling.",
      '--ramp <p1,p2,…>     publish at the first percent and let the checks raise the release step by step while it is healthy, such as 1,5,25,100 (2 to 10 steps, each above the one before). It takes no --rollout or --stopped, and needs the console and a server upgraded with `torq deploy`',
      '--dwell <time>       with --ramp: the least time a step lasts, in whole hours (6h) or days (2d), from 1h to 7d. Default 24h',
      "--min-launches <n>   with --ramp: the launches a step needs before it may move on, 20 or more. Default: the checks' minimum",
      '--replace-ramp       with --ramp: end the ramp that is running for this framework id on this channel, and start this one. Without it, a running ramp stops the publish before anything is uploaded',
      '--source-map <mode>  paths (the default) builds a source map for each release and stores it on your server before the release is created, so an error can be traced to a file and line; none skips it. The map has paths and names, never source text. `torq doctor` and --dry-run build it and print its size',
      '--require-source-map stop before creating any release when a map is not stored. Without it, a map that fails to upload is kept in .torq/maps/ and the publish goes on; the output names the command that uploads it later',
      '--stopped            store the release stopped, offered to no device, as an arm for `torq experiment start`. It takes no --rollout and needs a server upgraded with `torq deploy`',
      '--check              publish nothing; exit 0 when the code can ship as an update (a device has reported its framework id, or a build registered for the channel carries it), 10 when a platform needs a store build, 1 when the check could not answer: an error, an unreadable console, or a release older than a registered build (the ancestry guard). It needs no signing key.',
      '--json               with --check, print one JSON object instead of a line per platform. Each platform has `source` (reported, registered or null), `registeredAt`, `unlaunched` (the registered builds no device has launched), `otherFrameworkIds` (the other framework ids known for the app and platform, newest first, each with `frameworkId`, `source`, `firstSeen`, `registeredAt` and `binaryVersions`) and `experiment`: the running experiment on its framework id ({ name, arms }), or null. A running experiment is not an error: publishing is refused until it ends',
      '--no-assets          NitroUI only: publish without an asset list, so a device reads every font from its store build, as in 0.4. Use it with a server that predates assets. A React Native release always lists its assets, and this flag is refused there',
      '--force              publish even when the framework id is neither reported nor registered (no device gets it), and when the console cannot be read. It skips the ancestry guard',
    ],
    options: {
      platform,
      channel,
      rollout: { type: 'string' },
      message: { type: 'string' },
      critical: { type: 'boolean' },
      stopped: { type: 'boolean' },
      'source-map': { type: 'string' },
      'require-source-map': { type: 'boolean' },
      ramp: { type: 'string' },
      dwell: { type: 'string' },
      'min-launches': { type: 'string' },
      'replace-ramp': { type: 'boolean' },
      'no-assets': { type: 'boolean' },
      force: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      check: { type: 'boolean' },
      json: { type: 'boolean' },
      'require-check': {
        type: 'string',
        hidden: true,
        note: '--require-check <result.json>  publish only when this `torq sim check` result passed and was of exactly the Android update being published: its app id, code, assets and framework id. It is refused before anything is signed or sent, also with --force, and cannot be used with --platform ios, --check or --dry-run. With --platform all, iOS is published unchecked. It guards against mistakes, not against someone who edits the file (experimental)',
      },
    },
    positionals: 0,
  },
  doctor: {
    usage: 'torq doctor [--platform ios|android|all] [--channel <c>]',
    summary: 'Same as `torq publish --dry-run`',
    notes: [
      'For a React Native project it prints, for each platform, the fingerprint (the framework id of builds of this checkout), the engine that computed it and the number of sources, then hermesc and its bytecode version, the bundle command and settings, whether the bundle has `__torqClient`, and the engine check. It also warns about an untracked Podfile.lock, a setup that `torq init` or the Expo plugin did not make, an entry file that does not import react-native-torq first, and bundle settings in the build files that torq.json lacks. It refuses a project that uses another update system, and exits 1 on a problem.',
      'It prints `known to the server` for each platform (reported, registered, no, or not checked when the console cannot be read), each registered build no device has launched with what the ancestry guard says, the other framework ids whose builds will not get the update, and never refuses.',
    ],
    options: { platform, channel },
    positionals: 0,
  },
  releases: {
    usage: 'torq releases [--platform ios|android] [--channel <c>] [--limit 20]',
    summary: 'List releases',
    options: { platform, channel, limit: { type: 'string' } },
    positionals: 0,
  },
  rollout: {
    usage:
      'torq rollout <releaseId|vN> [--platform ios|android] [--channel <c>] (--percent <n> | --pause | --unpause | --stop | --resume | --ramp <p1,p2,…> [--dwell <1h…168h|1d…7d>] [--min-launches <n>] [--replace-ramp] | --cancel-ramp | --resume-ramp | --status [--json])',
    summary: 'Raise a rollout, pause or unpause it, stop or re-enable a release, or run its ramp',
    notes: [
      'vN                  a release label such as v13. A label is counted per platform and channel, so it needs --platform; --channel defaults to torq.json',
      '--percent <n>       raise the rollout (it can only go up)',
      '--pause             offer the release to no new device; devices that run or staged it keep it',
      '--unpause           offer a paused release to its rollout again',
      '--stop              offer it to no one; devices on it move on at their next launch',
      '--resume            re-enable a stopped release',
      "--ramp <p1,p2,…>    start a ramp on a live or paused release, or change its active one: the checks raise the release through these steps while it is healthy. A release below the first step is raised to it. Flags left out keep the active ramp's values",
      '--dwell <time>      with --ramp: the least time a step lasts, in whole hours (6h) or days (2d), from 1h to 7d. Default 24h',
      '--min-launches <n>  with --ramp: the launches a step needs before it may move on, 20 or more',
      '--replace-ramp      with --ramp: end the ramp that is running for this framework id on this channel, and start this one',
      '--cancel-ramp       end the ramp. The release keeps its percent and state',
      '--resume-ramp       a held ramp: unpause the release, start the step again and let the checks move it on',
      '--status            show the ramp: its step, its numbers and why it has not moved',
      "--json              with --status, print { release, ramp } as JSON. It exits 0 whatever the ramp's state; read ramp.state and ramp.reason",
      'The ramp actions need the console and a server upgraded with `torq deploy`.',
    ],
    options: {
      platform,
      channel,
      percent: { type: 'string' },
      pause: { type: 'boolean' },
      unpause: { type: 'boolean' },
      stop: { type: 'boolean' },
      resume: { type: 'boolean' },
      ramp: { type: 'string' },
      dwell: { type: 'string' },
      'min-launches': { type: 'string' },
      'replace-ramp': { type: 'boolean' },
      'cancel-ramp': { type: 'boolean' },
      'resume-ramp': { type: 'boolean' },
      status: { type: 'boolean' },
      json: { type: 'boolean' },
    },
    positionals: 1,
  },
  rollback: {
    usage: 'torq rollback --platform ios|android [--channel <c>] [--to <releaseId|vN> | --embedded]',
    summary: 'Roll devices back to an earlier release or to the embedded bundle',
    options: { platform, channel, to: { type: 'string' }, embedded: { type: 'boolean' } },
    positionals: 0,
  },
  insights: {
    usage:
      'torq insights [--platform ios|android] [--channel <c>] [--days 14] [--release <id|vN>] [--fail-if <condition>]... [--min-launches 50] [--errors] [--json]\n       torq insights --compare <a> [<b>] --platform ios|android [--channel <c>] [--days 14] [--json]',
    summary: 'Show per-release daily counts and derived health fields',
    notes: [
      '--compare <a> [<b>]   put two releases (ids or labels such as v23) side by side over the same days. <b> is the release before <a> when left out. Exit 0 whatever the verdict; it takes no --release or --fail-if',
      '--release <id|vN>     only this release; a label such as v13 needs one --platform',
      '--fail-if <cond>      exit with 2 when a release meets the condition; repeat it for more. failure-rate>N (a percentage) or failed>N (a count). Quote it: the shell reads > as a redirect',
      '--min-launches <n>    a release with fewer launches (applied plus failed) than this is never checked; the default is 50',
      '--errors              with --release: list every error group with its symbolicated sample, not the first 3. Needs the console in torq.json',
    ],
    options: {
      platform,
      channel,
      days: { type: 'string' },
      release: { type: 'string' },
      'fail-if': { type: 'string', multiple: true },
      'min-launches': { type: 'string' },
      compare: { type: 'string' },
      errors: { type: 'boolean' },
      json: { type: 'boolean' },
    },
    positionals: 0,
    optionalPositionals: 1,
  },
  symbolicate: {
    usage:
      'torq symbolicate (--release <id|vN> [--platform ios|android] [--channel <c>] | --map <file>) [--json] [<offset>...]',
    summary: 'Turn bytecode offsets, or a stack from standard input, into source positions',
    notes: [
      "--release <id|vN>   read the release's stored source map from the console; a label such as v13 needs --platform. It needs a token that can read",
      "--map <file>        read a local .map or .map.gz instead, with no server. With both, the map is the file; a warning says so when its bundle is not the release's",
      '<offset>...         up to 100 bytecode offsets, the number in `(address at main.hbc:1:3217)`. Without any, a stack is read from standard input and printed back with each frame replaced by `at src/cart.ts:7:37`; other lines are unchanged',
      'A frame with no source position prints as `at <offset> (no source position)`. Exit 0 when the map was read, even if frames did not resolve; 1 when there is no map or no access.',
      '--json              print [{ offset, position }] instead of lines; position is { source, line, column } (column from 1) or null',
    ],
    options: { release: { type: 'string' }, platform, channel, map: { type: 'string' }, json: { type: 'boolean' } },
    positionals: 0,
    optionalPositionals: 100,
  },
  'source-map': {
    usage: 'torq source-map upload --release <id|vN> [--platform ios|android] [--channel <c>] [--replace] <file>',
    summary: "Store a release's source map",
    notes: [
      'Run `torq source-map <subcommand> --help` for the options.',
      'The map is stored by `torq publish`, which keeps a copy in .torq/maps/<release id>.map.gz. Upload one that failed to store, or one rebuilt for a release.',
    ],
    options: {},
    positionals: 0,
    subcommands: {
      upload: {
        usage: 'torq source-map upload --release <id|vN> [--platform ios|android] [--channel <c>] [--replace] <file>',
        summary: 'Store a .map or .map.gz for a release',
        notes: [
          "--release <id|vN>   the release the map belongs to; a label such as v13 needs --platform. The map's bundle hash must be the release's: a map for another bundle is refused",
          '--replace           replace a map the release already has. Without it, a stored map stays and the command fails',
          'It needs a token that can upload releases.',
        ],
        options: { release: { type: 'string' }, platform, channel, replace: { type: 'boolean' } },
        positionals: 1,
      },
    },
  },
  experiment: {
    usage: 'torq experiment <list|status|start|raise|end>',
    summary: 'Test two or three releases against each other on a share of devices',
    options: {},
    positionals: 0,
    notes: [
      'An arm is a release published with `torq publish --stopped`. Start splits devices between the arms by a fixed hash, so a device keeps its arm.',
      'Devices outside the percent run the release they would have run without the experiment.',
      '--channel defaults to the channel in torq.json. <name|id> is the name given to start, or the experiment id.',
      '`torq rollback` stops every arm and ends the experiment with no winner when the newest release is one of its arms; `--to` and `--embedded` end the experiments they would leave in front of the target.',
      'The commands need a server upgraded with `torq deploy`.',
    ],
    subcommands: {
      list: {
        usage: 'torq experiment list [--platform ios|android] [--channel <c>] [--json]',
        summary: 'List experiments, newest first, with state, percent, arms and outcome',
        notes: ['--platform   one platform; without it both are listed', '--json       print the experiments as JSON'],
        options: { platform, channel, json: { type: 'boolean' } },
        positionals: 0,
      },
      status: {
        usage: 'torq experiment status <name|id> --platform ios|android [--channel <c>] [--json]',
        summary: "Show each arm's launches, failure rate and errors, the split check and the verdict",
        notes: [
          "--json   print the experiment view as JSON: the experiment, its window, the outside release, each arm's counts, the verdicts and the split check",
          'The numbers cover the days from the start to today (or to the end), at most the last 90.',
        ],
        options: { platform, channel, json: { type: 'boolean' } },
        positionals: 1,
      },
      start: {
        usage:
          'torq experiment start <name> --platform ios|android --arms <a>,<b>[,<c>] [--split 50,50] [--percent <1-100>] [--channel <c>]',
        summary: 'Start an experiment between two or three stopped releases',
        notes: [
          '<name>        1 to 40 characters of a-z, 0-9 and -',
          '--arms        two or three releases by label (v21) or id. Each must be published with --stopped and never run by a device',
          '--split       one whole number from 1 per arm, adding up to 100; the default is an even split',
          '--percent     the share of the channel in the experiment, 1 to 100 (default 100); it can be raised, never lowered',
        ],
        options: {
          platform,
          channel,
          arms: { type: 'string' },
          split: { type: 'string' },
          percent: { type: 'string' },
        },
        positionals: 1,
      },
      raise: {
        usage: 'torq experiment raise <name|id> --platform ios|android --percent <1-100> [--channel <c>]',
        summary: "Raise a running experiment's percent (it can only go up)",
        options: { platform, channel, percent: { type: 'string' } },
        positionals: 1,
      },
      end: {
        usage: 'torq experiment end <name|id> --platform ios|android (--winner <vN|id> | --none) [--channel <c>]',
        summary: 'End an experiment with a winner, or with none',
        notes: [
          '--winner <ref>   the arm that takes over. It must be live and not paused. It keeps the percent; raise it with `torq rollout`',
          '--none           stop every arm; their devices go back to the release outside the experiment',
          'Give exactly one of --winner and --none.',
        ],
        options: { platform, channel, winner: { type: 'string' }, none: { type: 'boolean' } },
        positionals: 1,
      },
    },
  },
  login: {
    usage: 'torq login [--token-stdin]',
    summary: 'Sign in with a personal token made in the console',
    options: { 'token-stdin': { type: 'boolean' } },
    positionals: 0,
    notes: [
      "Opens the console's Settings → Tokens page. Make a personal token there and paste it at the hidden prompt.",
      '--token-stdin   read the token from standard input instead, for example: pbpaste | torq login --token-stdin',
      'The token is checked with the console, then saved in .torq/token (owner-only) and never printed.',
    ],
    noArguments:
      'torq login takes no arguments but --token-stdin. It never takes the token itself: paste it at the prompt, or pipe it in with --token-stdin',
    allowedArguments: ['--token-stdin'],
  },
  logout: {
    usage: 'torq logout',
    summary: 'Revoke the token saved by `torq login` and delete .torq/token',
    options: {},
    positionals: 0,
  },
  console: {
    usage: 'torq console <claim|recover|open|email>',
    summary: 'Set up and open the console',
    options: {},
    positionals: 0,
    subcommands: {
      claim: {
        usage: 'torq console claim',
        summary: "Print a single-use link that makes you the console's first owner",
        options: {},
        positionals: 0,
      },
      recover: {
        usage: 'torq console recover',
        summary: 'Print a single-use link that replaces an owner who lost their passkey',
        options: {},
        positionals: 0,
      },
      open: {
        usage: 'torq console open [--print]',
        summary: 'Open the console in your browser',
        options: { print: { type: 'boolean' } },
        positionals: 0,
      },
      email: {
        usage: 'torq console email < key-file',
        summary: 'Store the Resend API key that email alerts are sent with',
        options: {},
        positionals: 0,
        notes: [
          'The key is read from standard input and never from an argument, so it stays out of your shell history and the process list.',
          'Examples:  pbpaste | torq console email    or    torq console email < resend-key.txt',
          "It is stored as the console Worker's secret RESEND_API_KEY, which no screen or command shows again.",
        ],
        noArguments:
          'torq console email takes no arguments. It reads the Resend key from standard input, for example: pbpaste | torq console email',
      },
    },
  },
  checks: {
    usage: 'torq checks run --dry-run [--json]',
    summary: 'See what the background checks would do',
    options: {},
    positionals: 0,
    subcommands: {
      run: {
        usage: 'torq checks run --dry-run [--json]',
        summary: 'Show what the next run of the checks would open, update, resolve and pause. Nothing is changed',
        notes: [
          'The checks themselves run on the console Worker every 15 minutes. A run you start by hand is always a dry run.',
          '--dry-run   required',
          '--json      print the answer as JSON',
        ],
        options: { 'dry-run': { type: 'boolean' }, json: { type: 'boolean' } },
        positionals: 0,
      },
    },
  },
  inbox: {
    usage: 'torq inbox [--state <s>] [--app <id>] [--json]',
    summary: "List the console's inbox, or acknowledge or resolve an item",
    options: {},
    positionals: 0,
    defaultSubcommand: 'list',
    notes: [
      "An item's number counts up per app, so ack and resolve take the app from --app, or else from torq.json.",
      'The commands use the console, so they need a token: TORQ_TOKEN, .torq/token or the admin token.',
    ],
    subcommands: {
      list: {
        usage: 'torq inbox [--state open|acknowledged|resolved|all] [--app <id>] [--json]',
        summary: 'List alerts, reminders and feedback reports, newest first',
        notes: [
          "--state   one state, or all of them. Without it the list holds what the console's Open view holds: open and acknowledged items.",
          "--app     only this app's items. An item about the deployment itself has the app id *.",
          '--json    print the items as JSON',
        ],
        options: { state: { type: 'string' }, app: { type: 'string' }, json: { type: 'boolean' } },
        positionals: 0,
      },
      ack: {
        usage: 'torq inbox ack <n> [--app <id>]',
        summary: 'Acknowledge an item: it stays quiet for 24 hours',
        options: { app: { type: 'string' } },
        positionals: 1,
      },
      resolve: {
        usage: 'torq inbox resolve <n> [--app <id>]',
        summary: 'Resolve an item. A check that still finds the condition reopens it after 24 hours',
        options: { app: { type: 'string' } },
        positionals: 1,
      },
    },
  },
  feedback: {
    usage: 'torq feedback <list|show|export|erase>',
    summary: "Read what app users sent, export one report, or erase an install's reports",
    options: {},
    positionals: 0,
    notes: [
      "A report's number counts up per app. The app is the appId in torq.json; --app names another.",
      'The commands use the console, so they need a token: TORQ_TOKEN, .torq/token or the admin token.',
    ],
    subcommands: {
      list: {
        usage: 'torq feedback list [--app <id>] [--state open|acknowledged|resolved] [--json]',
        summary: 'List the reports, newest first',
        options: { app: { type: 'string' }, state: { type: 'string' }, json: { type: 'boolean' } },
        positionals: 0,
      },
      show: {
        usage: 'torq feedback show <n> [--app <id>] [--json]',
        summary: 'Show one report: the message, the device and the thread',
        options: { app: { type: 'string' }, json: { type: 'boolean' } },
        positionals: 1,
      },
      export: {
        usage: 'torq feedback export <n> [--app <id>]',
        summary: 'Print one report, its thread and its tags as JSON',
        notes: [
          'For an app user who asks what you hold about them. The JSON names where the screenshot can be fetched.',
          "Needs the owner's session or the admin token: a personal token of a member who is not the owner is refused.",
        ],
        options: { app: { type: 'string' } },
        positionals: 1,
      },
      erase: {
        usage: 'torq feedback erase --install <id> [--app <id>]',
        summary: 'Erase every report one install sent, with its thread, tags and screenshots',
        notes: [
          'This can not be undone. Find the install id with `torq feedback export <n>`.',
          "Needs the owner's session or the admin token.",
        ],
        options: { install: { type: 'string' }, app: { type: 'string' } },
        positionals: 0,
      },
    },
  },
  announce: {
    usage: 'torq announce <create|list|end>',
    summary: "Publish a message that your app's users get with their next launch, list messages, or end one",
    options: {},
    positionals: 0,
    notes: [
      'An announcement is for one app: the appId in torq.json, or --app. It reaches every platform, channel and binary version unless you narrow it.',
      'The commands use the console, so they need a token: TORQ_TOKEN, .torq/token or the admin token. Publishing and ending need a releaser or an owner.',
    ],
    subcommands: {
      create: {
        usage:
          'torq announce create --title <t> --body <b> [--url <u>] [--platform ios|android] [--channel <c>] [--min-binary <v>] [--starts <iso>] [--ends <iso>] [--app <id>]',
        summary: 'Publish an announcement',
        notes: [
          '--title       1 to 80 characters',
          '--body        1 to 500 characters',
          '--url         an https: link, at most 500 characters',
          '--platform    only ios or only android; the default is both',
          '--channel     only this channel; the default is every channel',
          '--min-binary  only binaries not older than this, such as 2.3.0 or 2.3.0/41 (version/build)',
          '--starts      when it begins showing, as an ISO 8601 time with a zone, such as 2026-12-24T09:00:00Z; the default is now',
          '--ends        when it stops showing, in the same form; the default is until you end it',
        ],
        options: {
          title: { type: 'string' },
          body: { type: 'string' },
          url: { type: 'string' },
          platform,
          channel,
          'min-binary': { type: 'string' },
          starts: { type: 'string' },
          ends: { type: 'string' },
          app: { type: 'string' },
        },
        positionals: 0,
      },
      list: {
        usage: 'torq announce list [--ended] [--app <id>] [--json]',
        summary: 'List the announcements that are showing or scheduled, or with --ended the ones that are over',
        options: { ended: { type: 'boolean' }, app: { type: 'string' }, json: { type: 'boolean' } },
        positionals: 0,
      },
      end: {
        usage: 'torq announce end <id>',
        summary: 'Stop showing an announcement now',
        notes: ['Devices stop getting it with their next launch. Find the id with `torq announce list`.'],
        options: {},
        positionals: 1,
      },
    },
  },
  notify: {
    usage: 'torq notify <setup|credentials|keys|installs|test|workflows|send|cancel|schedules|log|erase|webhooks>',
    summary:
      'Notifications: credentials, user keys, installs, workflows, sends, schedules, the log, erasure and webhooks (Docker servers only)',
    options: {},
    positionals: 0,
    notes: [
      'Notifications run on a Docker server that holds a TORQ_SECRETS_KEY, which `torq deploy` writes.',
      'The commands use the server directly, so they need a token: TORQ_TOKEN, .torq/token or the admin token. Credentials and keys need an owner or the admin token.',
    ],
    subcommands: {
      setup: {
        usage: 'torq notify setup',
        summary: 'Print the edits an app makes to receive push: the app delegate, Gradle, the manifest and Firebase',
        notes: [
          'It reads the project only and needs no server. An Expo app gets the plugin option instead. The edits belong to the binary: an over-the-air update cannot make them.',
        ],
        options: {},
        positionals: 0,
      },
      credentials: {
        usage:
          'torq notify credentials apns --key <p8> --key-id <id> --team-id <id> --bundle-id <id> [--environment sandbox|production|all] | fcm --service-account <json> | list | remove <apns|fcm> [--app <id>] [--json]',
        summary: 'Store, list or remove the APNs key or the FCM service account of an app',
        notes: [
          'The key is sealed with TORQ_SECRETS_KEY before it is stored. Nothing prints it back: `list` shows the fingerprint, the first 8 bytes of the SHA-256 of the key text.',
          '--key               the .p8 file from Apple',
          '--key-id --team-id  the 10 characters Apple shows for the key and for your team',
          "--bundle-id         the app's bundle id, which APNs calls the topic",
          "--environment       the key's environment: sandbox, production or all (the default, for older keys)",
          '--service-account   the service account JSON file from Firebase',
        ],
        options: {
          key: { type: 'string' },
          'key-id': { type: 'string' },
          'team-id': { type: 'string' },
          'bundle-id': { type: 'string' },
          environment: { type: 'string' },
          'service-account': { type: 'string' },
          app: { type: 'string' },
          json: { type: 'boolean' },
        },
        positionals: 1,
        optionalPositionals: 1,
      },
      keys: {
        usage: 'torq notify keys create | add <pem> | list | retire <kid> [--app <id>] [--json]',
        summary: "Make, add, list or retire the user keys that verify your backend's user tokens",
        notes: [
          'create   makes a P-256 key pair, writes the private half to .torq/notify/<app>-user-key.pem (mode 0600), uploads the public half and prints its kid',
          'add      uploads the public half of a key your backend made. The file must be a public key: a private key is refused before anything is sent',
          'retire   tokens signed with the key are refused from then on. An app has at most 2 live keys',
        ],
        options: { app: { type: 'string' }, json: { type: 'boolean' } },
        positionals: 1,
        optionalPositionals: 1,
      },
      installs: {
        usage: 'torq notify installs [--user <id> | --install <id>] [--app <id>] [--json]',
        summary: 'List the installs of an app that registered for notifications',
        notes: ['The device token and the install secret are never listed.'],
        options: {
          user: { type: 'string' },
          install: { type: 'string' },
          app: { type: 'string' },
          json: { type: 'boolean' },
        },
        positionals: 0,
      },
      workflows: {
        usage:
          'torq notify workflows check [file…] | push [file…] | list | activate <key> | deactivate <key> [--app <id>] [--json]',
        summary: 'Check, push, list, or switch on or off the notification workflows in notifications/',
        notes: [
          'A workflow is a JSON file, notifications/<key>.json. With no file named, check and push use every notifications/*.json.',
          'check   needs no server. It validates the file against the schema, renders every template against its `sample`, refuses unknown variables, and prints the APNs and FCM payload sizes of each push. It prints the path of the JSON Schema for your editor.',
          'push    checks every file first, then uploads each. A file whose content did not change adds no version. A push never switches a workflow back on',
          'deactivate   triggers of the workflow answer 409 workflow_inactive until it is activated',
          'activate     switches a workflow back on',
        ],
        options: { app: { type: 'string' }, json: { type: 'boolean' } },
        positionals: 1,
        optionalPositionals: 100,
      },
      send: {
        usage:
          'torq notify send <workflow> (--user <id>… | --install <id>… | [--platform ios|android] [--channel <c>] [--binary <range>] [--update <id>] [--rolled-back <id>] [--users all|identified|anonymous]) [--data <json> | --data-file <file>] [--actor <name>] [--cancellation-key <k>] [--idempotency-key <k>] [--yes] [--app <id>] [--json]',
        summary: 'Trigger a workflow for some users or installs, or for an audience chosen by release data',
        notes: [
          'With --user or --install the workflow runs for those recipients (up to 1,000). With any audience option it runs for the installs that match; the command shows how many recipients that is first.',
          'An audience of more than 1,000 recipients asks you to confirm the count. --yes answers it, for a script. The server refuses the send if the audience has grown by more than 10% since the count.',
          '--binary takes a range such as ">=1.4.0" or "<2.0.0". --rolled-back selects the installs whose launches reported that update as failed.',
        ],
        options: {
          user: { type: 'string', multiple: true },
          install: { type: 'string', multiple: true },
          platform: { type: 'string' },
          channel: { type: 'string' },
          binary: { type: 'string' },
          update: { type: 'string' },
          'rolled-back': { type: 'string' },
          users: { type: 'string' },
          data: { type: 'string' },
          'data-file': { type: 'string' },
          actor: { type: 'string' },
          'cancellation-key': { type: 'string' },
          'idempotency-key': { type: 'string' },
          yes: { type: 'boolean' },
          app: { type: 'string' },
          json: { type: 'boolean' },
        },
        positionals: 1,
      },
      cancel: {
        usage:
          'torq notify cancel <workflow> --cancellation-key <k> [--to <ids> | --user <id>… | --install <id>…] [--app <id>] [--json]',
        summary: 'Cancel the runs of a workflow that were sent with a cancellation key',
        notes: [
          'Runs still waiting are cancelled. A run that joined a digest that has not closed leaves it, and the digest goes out without it. A push already sending is not stopped.',
          '--to takes user ids separated by commas. Without --to, --user or --install, every run with the key is cancelled. The command prints how many runs it cancelled.',
        ],
        options: {
          'cancellation-key': { type: 'string' },
          to: { type: 'string' },
          user: { type: 'string', multiple: true },
          install: { type: 'string', multiple: true },
          app: { type: 'string' },
          json: { type: 'boolean' },
        },
        positionals: 1,
      },
      schedules: {
        usage:
          'torq notify schedules create <workflow> (--to <ids> | --user <id>… | --install <id>…) --at <ISO time> [--daily HH:MM] [--weekly mon,tue@HH:MM] [--until <ISO time>] [--data <json> | --data-file <file>] | list | delete <id> [--app <id>] [--json]',
        summary: 'Run a workflow at a time, or every day or week at the same local time for each recipient',
        notes: [
          '--at       when the schedule starts, such as 2027-03-01T09:00:00Z. Without --daily or --weekly it runs once, at that instant, for everyone',
          "--daily    every day at HH:MM in each recipient's own time zone (minutes in steps of 5)",
          "--weekly   on the named days, such as mon,wed@08:30, in each recipient's own time zone",
          '--until    no runs after this time',
          "A recipient's zone is the one set on their user, then their newest install's, then UTC. A time that does not exist that day because the clocks skip it runs at the next valid minute.",
          "The server's `nextAt` is the next occurrence written as a UTC time of day: each recipient gets it at their own local time.",
        ],
        options: {
          to: { type: 'string' },
          user: { type: 'string', multiple: true },
          install: { type: 'string', multiple: true },
          at: { type: 'string' },
          daily: { type: 'string' },
          weekly: { type: 'string' },
          until: { type: 'string' },
          data: { type: 'string' },
          'data-file': { type: 'string' },
          app: { type: 'string' },
          json: { type: 'boolean' },
        },
        positionals: 1,
        optionalPositionals: 1,
      },
      log: {
        usage:
          'torq notify log [--user <id> | --install <id>] [--workflow <key>] [--status <status>] [--limit <n>] [--app <id>] [--json]',
        summary: 'List the messages the app sent, newest first, with what became of each',
        notes: [
          '--status    queued, sending, delivery_attempted, sent, bounced, undelivered or skipped',
          '--limit     how many messages to show, 50 by default, at most 1,000',
          'OPENED is when the push was first tapped, or the inbox message first marked interacted, and empty until then.',
          'Messages are kept 30 days (push) or 90 days (inbox).',
        ],
        options: {
          user: { type: 'string' },
          install: { type: 'string' },
          workflow: { type: 'string' },
          status: { type: 'string' },
          limit: { type: 'string' },
          app: { type: 'string' },
          json: { type: 'boolean' },
        },
        positionals: 0,
      },
      erase: {
        usage: 'torq notify erase (--user <id> | --install <id>) [--yes] [--app <id>]',
        summary: 'Delete everything Torq holds about a user or an install',
        notes: [
          'For a user: their messages, runs, preferences, properties and webhook events, their activities in other recipients’ digests and their place in schedules. Their installs stay, signed out.',
          'For an install: its registration, its inbox, its deliveries and its place in schedules.',
          'Torq writes one audit row with a hash of the id. It cannot reach copies of the database made before a migration, or backups you made. The command asks first; --yes answers for a script.',
          'The command needs an owner or the admin token, or a `notifier` service token.',
        ],
        options: {
          user: { type: 'string' },
          install: { type: 'string' },
          yes: { type: 'boolean' },
          app: { type: 'string' },
          json: { type: 'boolean' },
        },
        positionals: 0,
      },
      webhooks: {
        usage: 'torq notify webhooks add <url> --events <a,b> | list | remove <id> | test <id> [--app <id>] [--json]',
        summary: 'Have Torq tell your backend when a message is sent, read, bounced and more',
        notes: [
          `add      --events takes ${WEBHOOK_EVENTS.join(', ')}. The answer shows the signing secret once: keep it, Torq never shows it again`,
          'list     the webhooks, with the host of each (the path is never shown) and the last error',
          'test     sends one signed `webhook.test` event now and prints the status your server answered',
          'Each request is signed in X-Torq-Signature, the same way as an alert webhook. The URL must be https and public. Webhooks need an owner or the admin token.',
        ],
        options: { events: { type: 'string' }, app: { type: 'string' }, json: { type: 'boolean' } },
        positionals: 1,
        optionalPositionals: 1,
      },
      test: {
        usage: 'torq notify test --install <id> [--title <text>] [--body <text>] [--app <id>] [--json]',
        summary: 'Send a test push to one install and show what became of it',
        notes: [
          'Find the install id with `torq notify installs`. The command waits up to 10 seconds for the push to leave.',
          'A push to an install with no token, or with notifications denied, is skipped, and the answer says why.',
        ],
        options: {
          install: { type: 'string' },
          title: { type: 'string' },
          body: { type: 'string' },
          app: { type: 'string' },
          json: { type: 'boolean' },
        },
        positionals: 0,
      },
    },
  },
  binaries: {
    usage: 'torq binaries <register|unregister>',
    summary: 'Record a store build before any device launches it, or remove one that no device has launched',
    options: {},
    positionals: 0,
    notes: [
      'A registered build gets the releases published after it, from its first launch, and `torq publish --check` counts its framework id.',
      'The commands use the console, so they need a token: TORQ_TOKEN, .torq/token or the admin token. They need a releaser or an owner.',
    ],
    subcommands: {
      register: {
        usage: 'torq binaries register <artifact> [--dry-run] [--skip-bundle-parity] [--json]',
        summary: 'Read a store build (.ipa, .app, .apk or .aab), prove its framework id, and record it',
        notes: [
          'Run it in the checkout, with the dependencies, that made the build: Torq builds the bundle again and registers the build only when the two are byte-equal. Register the exact file you upload to the store.',
          '--dry-run   read and prove the build, and send nothing. It needs no console or token',
          '--skip-bundle-parity   React Native only: record the build without building the bundle again and comparing it with the embedded one, with a warning. The fingerprint check still runs',
          '--json      print one JSON object: result (registered, already_registered, checked or error), binary, warnings and error',
          'A React Native build is read from its torq-binary.json: register exits 1 when the checkout fingerprint differs from it (updates published from this checkout would not reach the build) and when the checkout does not build the embedded bundle. It also refuses a debuggable Android build (Torq is off in it), and reads an iOS build only at the app root and in ReactNativeTorq.framework, not in App Clips or extensions.',
        ],
        options: {
          'dry-run': { type: 'boolean' },
          'skip-bundle-parity': { type: 'boolean' },
          json: { type: 'boolean' },
        },
        positionals: 1,
      },
      unregister: {
        usage: 'torq binaries unregister --platform ios|android --version <v> [--framework-id <id>]',
        summary: 'Remove a registered build that no device has launched',
        notes: [
          '--platform      ios or android',
          '--version       the binary version as devices report it, such as 2.4.0/45 (version/build)',
          '--framework-id  needed when more than one framework id has that version',
          'Registering the build again takes a new floor: it is offered the releases published after that.',
        ],
        options: { platform, version: { type: 'string' }, 'framework-id': { type: 'string' } },
        positionals: 0,
      },
      'next-number': {
        usage: 'torq binaries next-number --platform ios|android [--floor <n>] [--json]',
        summary: 'Take the next store build number from the server and print it',
        notes: [
          '-p, --platform  ios or android',
          "--floor         a number the new one must exceed, besides the project's own and the server's",
          '--json          print { "buildNumber": n, "floor": f } instead of the number alone',
          "The floor sent is the higher of --floor and the project's build number. Numbers that a failed build skips are not reused.",
        ],
        options: { platform: { type: 'string', short: 'p' }, floor: { type: 'string' }, json: { type: 'boolean' } },
        positionals: 0,
      },
    },
  },
  build: {
    usage: 'torq build --platform ios|android [--scheme <name>] [--submit] [--json]',
    summary: 'Build and sign a store build, register it, and with --submit upload it to the store',
    options: {
      platform: { type: 'string', short: 'p' },
      scheme: { type: 'string' },
      submit: { type: 'boolean' },
      json: { type: 'boolean' },
    },
    positionals: 0,
    notes: [
      '-p, --platform  ios or android',
      '--scheme        iOS: the Xcode scheme to archive (default: the scheme named like the workspace, or NitroUI)',
      '--submit        upload the build to TestFlight (iOS) or the internal track of Google Play (Android), as `torq submit upload` does',
      'It prepares the native project (Expo prebuild, `nitro-ui prepare`, `pod install`), takes a build number from the server, builds with the credentials from `torq credentials import-ios` or `import-android`, checks the file, and registers it. On Android it runs Gradle; on iOS it archives and exports with Xcode inside a temporary keychain that is removed at the end. The keys never leave this machine.',
      'The file is `.torq/builds/android-<version>-<build>.aab` or `.torq/builds/ios-<version>-<build>.ipa`. With --json it prints { platform, artifact, sha256, size, version, buildNumber, frameworkId, registered, upload }.',
    ],
  },
  credentials: {
    usage:
      'torq credentials <import-asc-key|import-play-key|import-ios|ios-setup|import-android|import-eas|list|export|remove>',
    summary: 'Store the keys and signing credentials for store builds, on this machine',
    options: {},
    positionals: 0,
    notes: [
      'Credentials stay in .torq/store/ on the machine that builds, and in CI in one environment variable per platform. Torq never sends them to the Torq server or prints them.',
    ],
    subcommands: {
      'import-asc-key': {
        usage: 'torq credentials import-asc-key --key-id <id> --issuer-id <id> --p8 <file>',
        summary: 'Store the upload-only App Store Connect API key',
        notes: [
          '--key-id     the key id shown on the Keys page',
          '--issuer-id  the issuer id shown above the keys',
          '--p8         the AuthKey_<id>.p8 file you downloaded',
          'Create the key in App Store Connect with the lowest role that can upload builds, not Admin.',
        ],
        options: { 'key-id': { type: 'string' }, 'issuer-id': { type: 'string' }, p8: { type: 'string' } },
        positionals: 0,
      },
      'import-play-key': {
        usage: 'torq credentials import-play-key --json-key <file>',
        summary: 'Store the Google Play service account key',
        notes: ['--json-key  the service account key file (JSON) from Google Cloud'],
        options: { 'json-key': { type: 'string' } },
        positionals: 0,
      },
      'import-ios': {
        usage: 'torq credentials import-ios --p12 <file> --password-env <VAR> --profile <file>...',
        summary: 'Store the iOS distribution certificate and its App Store provisioning profiles',
        notes: [
          '--p12           the distribution certificate with its private key, exported as .p12',
          '--password-env  the name of the environment variable that holds its password; Torq never takes a password as a value',
          '--profile       a .mobileprovision file; repeat it for each bundle id (app, extensions)',
          'It refuses a certificate or profile that has expired, a profile that does not trust the certificate, and a team that differs.',
        ],
        options: {
          p12: { type: 'string' },
          'password-env': { type: 'string' },
          profile: { type: 'string', multiple: true },
        },
        positionals: 0,
      },
      'ios-setup': {
        usage: 'torq credentials ios-setup [--admin-p8 <file> --key-id <id> --issuer-id <id>] [--new-certificate]',
        summary:
          'One time: make the distribution certificate and an App Store profile for each target, with an Admin key',
        notes: [
          "--admin-p8   the Admin App Store Connect key (.p8); or TORQ_ASC_ADMIN_P8, the file's contents",
          '--key-id     its key id; or TORQ_ASC_ADMIN_KEY_ID',
          '--issuer-id  its issuer id; or TORQ_ASC_ADMIN_ISSUER_ID',
          '--new-certificate  when the team has certificates and none is stored, make another one beside them instead of stopping (for a team that signs with Xcode in the cloud and holds no private key)',
          "The Admin key is held in memory only and never stored. It prepares the native project, then lists the team's distribution certificates: it uses the stored one when Apple still lists it, stops and asks for an import when the team has certificates and none is stored (unless --new-certificate), and makes a key and certificate on this machine when the team has none.",
          'For each target it finds the bundle id, checks that its capabilities cover the entitlements, and makes a profile named `Torq <bundle id>`, replacing only profiles with that name. It never revokes a certificate and never changes a bundle id or a capability: a missing one is named and nothing is made.',
        ],
        options: {
          'admin-p8': { type: 'string' },
          'key-id': { type: 'string' },
          'issuer-id': { type: 'string' },
          'new-certificate': { type: 'boolean' },
        },
        positionals: 0,
      },
      'import-android': {
        usage:
          'torq credentials import-android --keystore <file> --alias <a> --store-password-env <VAR> [--key-password-env <VAR>]',
        summary: 'Store the Android upload keystore',
        notes: [
          '--store-password-env  the name of the environment variable that holds the keystore password',
          '--key-password-env    the same for the key password; it defaults to the store password',
          'It runs keytool to check that the alias and both passwords open the keystore.',
        ],
        options: {
          keystore: { type: 'string' },
          alias: { type: 'string' },
          'store-password-env': { type: 'string' },
          'key-password-env': { type: 'string' },
        },
        positionals: 0,
      },
      'import-eas': {
        usage: 'torq credentials import-eas [<credentials.json> | --file <credentials.json>]',
        summary: "Store the credentials in EAS's local credentials.json, single-target or one entry per Xcode target",
        notes: [
          'The file names the keystore, certificate and profile paths, relative to its folder, and holds their passwords.',
        ],
        options: { file: { type: 'string' } },
        positionals: 0,
        optionalPositionals: 1,
      },
      list: {
        usage: 'torq credentials list [--json]',
        summary:
          'List the stored credentials: subjects, teams, serials, expiry, fingerprints and profile bundle ids, never secrets',
        options: { json: { type: 'boolean' } },
        positionals: 0,
      },
      export: {
        usage: 'torq credentials export --ci ios|android',
        summary: 'Print the value for the CI secret TORQ_STORE_IOS or TORQ_STORE_ANDROID',
        notes: [
          'It writes only to a pipe or a file, never to a terminal: torq credentials export --ci ios | gh secret set TORQ_STORE_IOS',
        ],
        options: { ci: { type: 'string' } },
        positionals: 0,
      },
      remove: {
        usage: 'torq credentials remove <asc-key|play-key|ios-distribution|ios-profile <bundle id>|android-keystore>',
        summary: 'Delete one stored credential',
        options: {},
        positionals: 1,
        optionalPositionals: 1,
      },
    },
  },
  submit: {
    usage: 'torq submit <upload|status|list>',
    summary: 'Upload a store build to TestFlight or Google Play and keep a record of it on the server',
    options: {},
    positionals: 0,
    notes: [
      'The store key stays on this machine (see `torq credentials`). The server records only the state of each upload.',
    ],
    subcommands: {
      upload: {
        usage:
          'torq submit upload <file.ipa|file.aab> [--track internal] [--force] [--no-wait] [--wait-minutes <n>] [--json]',
        summary: 'Upload an .ipa to TestFlight, or an Android App Bundle to the internal track of Google Play',
        notes: [
          '--track         only internal is allowed: Torq makes no production releases',
          "--force         upload a build the server has no registration for; the upload's record says so",
          '--no-wait       TestFlight: return once Apple has the file, without waiting for it to process',
          '--wait-minutes  TestFlight: how long to wait for processing (default 30). A wait that ends exits 0 and prints the `status` command',
          "Without --force, the server must have a registration for this build's version, channel and embedded bundle (`torq binaries register`).",
          'An .ipa needs ITSAppUsesNonExemptEncryption in its Info.plist.',
        ],
        options: {
          track: { type: 'string' },
          force: { type: 'boolean' },
          'no-wait': { type: 'boolean' },
          'wait-minutes': { type: 'string' },
          json: { type: 'boolean' },
        },
        positionals: 1,
      },
      status: {
        usage: 'torq submit status --platform ios|android --build <n> [--json]',
        summary: 'Ask the store for a build and update its upload record',
        notes: [
          '-p, --platform  ios or android',
          '--build          the build number (iOS) or the versionCode (Android)',
        ],
        options: { platform: { type: 'string', short: 'p' }, build: { type: 'string' }, json: { type: 'boolean' } },
        positionals: 0,
      },
      list: {
        usage: 'torq submit list [--platform ios|android] [--json]',
        summary: 'List the upload records of this app, newest first',
        options: { platform: { type: 'string', short: 'p' }, json: { type: 'boolean' } },
        positionals: 0,
      },
    },
  },
  sim: {
    usage: 'torq sim <build|check|open|share|setup|doctor|list|stop|files|agent>',
    summary: 'Check an update on a real Android build (experimental)',
    hidden: true,
    options: {},
    positionals: 0,
    subcommands: {
      build: {
        usage: 'torq sim build [--abi x86_64|arm64-v8a] [--out <dir>] [--key-only]',
        summary: 'Make a sim build, or say that a matching one exists',
        notes: [
          'A sim build is a Release APK that trusts only a key made for it and asks only 127.0.0.1 for updates. It needs a JDK, the Android SDK and Gradle. It changes no tracked file of the project itself; `expo prebuild` and `nitro-ui prepare` may rewrite what they generate.',
          'It is kept in .torq/sim/builds/<framework id>-<abi>/ (app.apk and sim.json) and reused until the native code changes.',
          '--abi <abi>    x86_64 (the default, for an emulator) or arm64-v8a (for a phone)',
          '--out <dir>    also put app.apk and sim.json in <dir>',
          "--key-only     print the build's cache key, <framework id>-<abi>, and build nothing",
          'torq.json may name a keystore: "sim": { "keystore": "...", "alias": "..." }, with its passwords in TORQ_SIM_STORE_PASSWORD and TORQ_SIM_KEY_PASSWORD. Else the debug keystore of the project signs it. The upload key is never used.',
        ],
        options: { abi: { type: 'string' }, out: { type: 'string' }, 'key-only': { type: 'boolean' } },
        positionals: 0,
      },
      check: {
        usage:
          'torq sim check [--serial <id> | --host <name>] [--build <dir>] [--keep] [--wait <minutes>] [--out <dir>] [--replace-app] [--no-assets] [--also <names>] [--then <command>] [--no-video] [--json]',
        summary: "Run this checkout's update on a real build of the app and say whether it is healthy",
        notes: [
          'It builds the update as `torq publish` does, puts a sim build on the emulator or phone, publishes the update on a server of its own on this machine, and opens the app until the app says what became of it. Your Torq server is not asked and nothing is published there.',
          '--serial <id>    an emulator that runs or a phone, as `adb devices` lists it. Without it, Torq starts an emulator of its own and stops it at the end',
          '--build <dir>    a sim build made earlier, for example from the commit users have. Without it, one is made or reused',
          '--host <name>    run it on a sim host that `torq sim-host add` saved: it is built and signed here, and the signing key stays here. Not with --serial, --then or --replace-app, and not in GitHub Actions',
          '--keep           leave the emulator running with the app on it. `torq sim stop local` ends it; on a host, the sim stays open until `torq sim stop <host>/<id>`',
          '--wait <minutes> with --host: when the sim is taken, ask again every 10 seconds for this long',
          '--out <dir>      where the result and the screenshots go (default .torq/sim/runs/<id>)',
          '--replace-app    go on when the app is installed and is not a sim build. Its data on that phone is lost',
          '--no-assets      as for `torq publish`, for NitroUI',
          '--also <names>   after a healthy result also try, with commas between them: safety-net (a broken update, which the app must leave by itself), looks (dark mode, large text, landscape) and offline. The last two are for emulators only',
          '--then <command> after a healthy result run this command while the app is open, with ANDROID_SERIAL and TORQ_SIM_RESULT set. When it fails, the check exits with 5',
          '--no-video       take no video',
          '--json           print the result as JSON',
          'Exit codes: 0 healthy, 2 rolled back or refused, 3 no answer, 4 the app was broken before the update, 5 healthy but something asked for on top failed, 10 needs a store build, 1 an error. Only 0 means go on.',
        ],
        options: {
          serial: { type: 'string' },
          host: { type: 'string' },
          wait: { type: 'string' },
          build: { type: 'string' },
          keep: { type: 'boolean' },
          out: { type: 'string' },
          'replace-app': { type: 'boolean' },
          'no-assets': { type: 'boolean' },
          also: { type: 'string' },
          then: { type: 'string' },
          'no-video': { type: 'boolean' },
          json: { type: 'boolean' },
        },
        positionals: 0,
      },
      open: {
        usage: 'torq sim open <session> | --host <name> [--build <dir>] [--wait <minutes>] [--print]',
        summary: 'Open the live page of a sim on a host, where you can take over',
        notes: [
          '<session> is <host>/<id>, or the <id> alone when this checkout knows one host.',
          '--host <name>    start a new session on this host, with the app as built and no check',
          '--build <dir>    with --host: a sim build made earlier. Without it, one is made or reused',
          '--wait <minutes> with --host: when the sim is taken, ask again every 10 seconds for this long',
          '--print          print the link and open no browser. It works once, within 10 minutes. To open it on another device, such as a phone, the host must be saved by its https address',
          'It needs a person token. An agent gets a link to watch with `torq sim share`.',
        ],
        options: {
          host: { type: 'string' },
          build: { type: 'string' },
          wait: { type: 'string' },
          print: { type: 'boolean' },
        },
        positionals: 0,
        optionalPositionals: 1,
      },
      share: {
        usage: 'torq sim share <session> [--for <time> | --revoke]',
        summary: 'Print a link with which others can watch a sim on a host',
        notes: [
          '<session> is <host>/<id>, or the <id> alone when this checkout knows one host.',
          'Who has the link sees the screen, what happened and the result. They can not use the sim or read its log.',
          '--for <time>     30m or 2h, for example, and 24h at most. Without it, the link lasts until the session ends',
          '--revoke         end every link that watches this session, and the pages opened with them',
        ],
        options: { for: { type: 'string' }, revoke: { type: 'boolean' } },
        positionals: 1,
      },
      setup: {
        usage: 'torq sim setup [--image google_apis|plain] [--accept-android-licenses]',
        summary: 'Download the emulator and one Android image from Google',
        notes: [
          "For x86_64 Linux. It runs `torq sim doctor` first, shows Google's Android SDK licence and asks, then downloads the emulator, platform-tools and one image into ~/.torq/sim/sdk/.",
          '--image <name>               google_apis (the default, with Google Play services, 1.7 GB) or plain (0.8 GB)',
          "--accept-android-licenses    accept Google's Android SDK licence without being asked",
        ],
        options: { image: { type: 'string' }, 'accept-android-licenses': { type: 'boolean' } },
        positionals: 0,
      },
      doctor: {
        usage: 'torq sim doctor [--host <name>]',
        summary: 'Say whether this machine or a sim host can run a sim, and how to fix what stops it',
        notes: [
          'It exits 0 when a sim can run here and 1 when not.',
          '--host <name>    look at a sim host that `torq sim-host add` saved, not at this machine',
        ],
        options: { host: { type: 'string' } },
        positionals: 0,
      },
      list: {
        usage: 'torq sim list',
        summary: 'List the emulators on this machine, and the sessions on the hosts this checkout knows',
        options: {},
        positionals: 0,
      },
      stop: {
        usage: 'torq sim stop <serial|local|session> [--delete] [--force]',
        summary: 'Stop an emulator that Torq started, or end a session on a sim host',
        notes: [
          '<serial> is one that `torq sim list` shows. `local` stops every one that `torq sim check --keep` left.',
          '<session> is <host>/<id>, or the <id> alone when this checkout knows one host.',
          '--delete         also delete the evidence of the session on the host. It needs a person token',
          '--force          end a session on a host while a person drives it. It needs a person token',
        ],
        options: { delete: { type: 'boolean' }, force: { type: 'boolean' } },
        positionals: 1,
      },
      files: {
        usage: 'torq sim files <session> [--out <dir>]',
        summary: "Download a session's evidence from a sim host",
        notes: [
          '<session> is <host>/<id>, or the <id> alone when this checkout knows one host.',
          '--out <dir>      where the files go (default .torq/sim/runs/<host>-<id>). A file that is there is not replaced',
        ],
        options: { out: { type: 'string' } },
        positionals: 1,
      },
      agent: {
        usage: 'torq sim agent <session> [--json]',
        summary: "Let an AI agent use a session's sim, with agent-device",
        notes: [
          '<session> is <host>/<id>, or the <id> alone when this checkout knows one host.',
          'It prints a token that reaches this one session and ends with it, and what to run with it.',
          '--json           print the same as JSON, with an entry for an MCP client',
        ],
        options: { json: { type: 'boolean' } },
        positionals: 1,
      },
    },
  },
  'sim-host': {
    usage: 'torq sim-host <init|add|remove|list|token>',
    summary: 'Set up and reach your own sim host (experimental)',
    hidden: true,
    options: {},
    positionals: 0,
    subcommands: {
      init: {
        usage: 'torq sim-host init [--domain <name> | --origin <url>] [--out <dir>]',
        summary: "Write the host's folder: the compose file and its secrets",
        notes: [
          'The host runs on a Linux machine of its own with KVM and Docker, not on the one that runs your Torq server or database. Running it again keeps the secrets and the settings you added to .env.',
          '--domain <name>  add Caddy, which serves the host over HTTPS at this name',
          '--origin <url>   the https address of a proxy the server already has',
          '--out <dir>      where the folder goes (default .torq/sim-host)',
        ],
        options: { domain: { type: 'string' }, origin: { type: 'string' }, out: { type: 'string' } },
        positionals: 0,
      },
      add: {
        usage: 'torq sim-host add <name> <ssh target | https url> [--dir <folder>]',
        summary: 'Save a host and a token for this checkout',
        notes: [
          'With an SSH target, such as user@server, it makes a person token on the server, saves it in .torq/sim/hosts.json, and adds the address it connected to to SIM_BLOCK there, so apps on the sim can not reach the machine itself.',
          'With an https URL it asks for a token at a hidden prompt, or reads TORQ_SIM_TOKEN.',
          "--dir <folder>   the host's folder on the server, for an SSH target (default torq-sim)",
        ],
        options: { dir: { type: 'string' } },
        positionals: 2,
      },
      remove: {
        usage: 'torq sim-host remove <name>',
        summary: 'Forget a host in this checkout',
        options: {},
        positionals: 1,
      },
      list: {
        usage: 'torq sim-host list',
        summary: 'List the hosts this checkout knows',
        options: {},
        positionals: 0,
      },
      token: {
        usage: 'torq sim-host token <name> [--agent] [--expires <days>] [--list] [--revoke <token name>]',
        summary: 'Make, list or end tokens of a host, over SSH',
        notes: [
          'It makes a person token and prints it once. Give it to the other machine as TORQ_SIM_TOKEN, or paste it at the prompt of `torq sim-host add <name> <https url>`.',
          '--agent          a token for an agent: it sees and ends only the sessions it started',
          '--expires <days> how long it works (default 90)',
          '--list           list the tokens: their names, kinds and expiry',
          '--revoke <name>  end a token, and with it its sessions',
        ],
        options: {
          agent: { type: 'boolean' },
          expires: { type: 'string' },
          list: { type: 'boolean' },
          revoke: { type: 'string' },
        },
        positionals: 1,
      },
    },
  },
} as const satisfies Record<string, CommandSpec>

export type CommandName = keyof typeof COMMANDS

export function isCommand(name: string): name is CommandName {
  return Object.hasOwn(COMMANDS, name)
}

export function topLevelHelp(): string {
  const lines = ['Usage: torq <command> [options]', '', 'Commands:']
  for (const [name, spec] of Object.entries<CommandSpec>(COMMANDS)) {
    if (spec.hidden) continue
    lines.push(`  ${name.padEnd(10)} ${spec.summary}`)
  }
  lines.push('', "Run `torq <command> --help` for a command's options.")
  return lines.join('\n')
}

/** The spec for a command, or for one of its subcommands. */
function specOf(name: CommandName, subcommand: string | null): CommandSpec {
  const spec: CommandSpec = COMMANDS[name]
  return subcommand === null ? spec : (spec.subcommands?.[subcommand] ?? spec)
}

export function commandHelp(
  name: CommandName,
  subcommand: string | null = null,
  { experimental = false }: { experimental?: boolean } = {},
): string {
  const spec = specOf(name, subcommand)
  const lines = [spec.summary, '', `Usage: ${spec.usage}`]
  if (spec.notes) lines.push('', ...spec.notes)
  if (experimental) {
    for (const option of Object.values(spec.options)) if (option.hidden && option.note) lines.push(option.note)
  }
  if (subcommand === null && spec.subcommands) {
    lines.push('', 'Subcommands:')
    for (const [sub, subSpec] of Object.entries<CommandSpec>(spec.subcommands)) {
      lines.push(`  ${sub.padEnd(10)} ${subSpec.summary}`)
    }
    lines.push('', `Run \`torq ${name} <subcommand> --help\` for a subcommand's options.`)
  }
  return lines.join('\n')
}

export interface ParsedCommand {
  command: CommandName
  /** The subcommand's name, for a command that has them. */
  subcommand: string | null
  help: boolean
  /** A repeatable option (`multiple`) is a list of strings. */
  values: Record<string, string | boolean | string[] | undefined>
  positionals: string[]
}

function parseWith(spec: CommandSpec, args: string[], experimental: boolean) {
  const own = Object.entries(spec.options).filter(([, option]) => experimental || option.hidden !== true)
  try {
    return parseArgs({
      args,
      options: { ...Object.fromEntries(own), help: { type: 'boolean', short: 'h' } },
      allowPositionals: spec.positionals + (spec.optionalPositionals ?? 0) > 0,
      strict: true,
    })
  } catch (error) {
    throw new CliError(`${error instanceof Error ? error.message : String(error)}. Usage: ${spec.usage}`)
  }
}

/**
 * Parses `argv` (without the program name). Throws `CliError` for unknown commands or options.
 * `torq help <command> [subcommand]` is the same as `torq <command> [subcommand] --help`.
 */
export function parseCommand(
  argv: string[],
  { experimental = false }: { experimental?: boolean } = {},
): ParsedCommand | { help: true; command: null } {
  let [name, ...rest] = argv
  if (!name || name === '--help' || name === '-h') return { help: true, command: null }
  const asked = name === 'help'
  if (asked) {
    ;[name, ...rest] = rest
    if (!name) return { help: true, command: null }
  }
  const unknown = () => new CliError(`unknown command "${name}". Run \`torq --help\``)
  if (!isCommand(name)) throw unknown()
  const top: CommandSpec = COMMANDS[name]
  if (top.hidden && !experimental) throw unknown()

  let subcommand: string | null = null
  let spec = top
  if (top.subcommands) {
    const [word, ...after] = rest
    const asksHelp = word === '--help' || word === '-h'
    const fallback = top.defaultSubcommand
    if (
      fallback !== undefined &&
      !asksHelp &&
      !(asked && word === undefined) &&
      (word === undefined || word.startsWith('-'))
    ) {
      // `torq inbox --state open`: the default subcommand, with every word still to parse.
      subcommand = fallback
      spec = top.subcommands[fallback] as CommandSpec
    } else {
      if (word === undefined || asksHelp)
        return { command: name, subcommand: null, help: true, values: {}, positionals: [] }
      if (!Object.hasOwn(top.subcommands, word)) {
        throw new CliError(`unknown subcommand "${word}". Usage: ${top.usage}`)
      }
      spec = top.subcommands[word] as CommandSpec
      subcommand = word
      rest = after
    }
  }

  const allowed = ['--help', '-h', ...(spec.allowedArguments ?? [])]
  if (spec.noArguments !== undefined && rest.some((word) => !allowed.includes(word))) {
    throw new CliError(spec.noArguments)
  }
  const parsed = parseWith(spec, rest, experimental)
  const { help, ...values } = parsed.values
  const most = spec.positionals + (spec.optionalPositionals ?? 0)
  if (!asked && !help && (parsed.positionals.length < spec.positionals || parsed.positionals.length > most)) {
    const count = most === spec.positionals ? `${spec.positionals}` : `${spec.positionals} to ${most}`
    throw new CliError(`expected ${count} argument(s). Usage: ${spec.usage}`)
  }
  return { command: name, subcommand, help: asked || help === true, values, positionals: parsed.positionals }
}

/** Parses an integer option within [min, max]. */
export function intOption(
  value: string | boolean | string[] | undefined,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined
  const parsed = typeof value === 'string' ? Number(value) : NaN
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new CliError(`--${name} must be an integer from ${min} to ${max}`)
  }
  return parsed
}

/** The values of a repeatable option, in the order they were typed. */
export function stringsOption(value: string | boolean | string[] | undefined): string[] {
  return Array.isArray(value) ? value : []
}

export function stringOption(value: string | boolean | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export type PlatformChoice = 'ios' | 'android' | 'all'

export function platformOption(
  value: string | boolean | string[] | undefined,
  fallback: PlatformChoice,
): PlatformChoice {
  if (value === undefined) return fallback
  if (value === 'ios' || value === 'android' || value === 'all') return value
  throw new CliError('--platform must be ios, android or all')
}

export function platformsOf(choice: PlatformChoice): ('ios' | 'android')[] {
  return choice === 'all' ? ['ios', 'android'] : [choice]
}
