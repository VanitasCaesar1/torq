/**
 * Rewrites the screenshot baselines in the pinned Playwright container, so fonts and anti-aliasing match CI.
 * Run it from anywhere: `bun run --cwd packages/torq-dashboard test:e2e:update`. It needs Docker.
 */
import { join } from 'node:path'

const REPO = join(import.meta.dir, '../../..')
const pkg = (await Bun.file(join(import.meta.dir, '../package.json')).json()) as {
  devDependencies: Record<string, string>
}
const version = pkg.devDependencies['@playwright/test']
if (!version) throw new Error('@playwright/test is not pinned in package.json')

if (Bun.spawnSync(['docker', 'version', '--format', '{{.Server.Version}}']).exitCode !== 0) {
  console.error(
    'test:e2e:update needs Docker, running. Start it, or copy the `-actual.png` files from the failed `console-e2e` run (the dashboard README, "Screenshots and browser tests").',
  )
  process.exit(1)
}

const image = `mcr.microsoft.com/playwright:v${version}-noble`
const script = [
  'curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.5"',
  'export PATH="$HOME/.bun/bin:$PATH"',
  'bun install --frozen-lockfile',
  'cd packages/torq-dashboard',
  'bun run test:e2e --update-snapshots',
].join(' && ')
const run = Bun.spawnSync(
  [
    'docker',
    'run',
    '--rm',
    '--ipc=host',
    '-e',
    'CI=1',
    '-v',
    `${REPO}:/work`,
    '-w',
    '/work',
    image,
    'bash',
    '-lc',
    script,
  ],
  {
    stdout: 'inherit',
    stderr: 'inherit',
  },
)
process.exit(run.exitCode ?? 1)
