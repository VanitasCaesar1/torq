// Writes SQL that seeds a database with 100 enabled releases and 14 days of stats each, for measuring the background
// checks. Nothing here touches a database: the file goes to `wrangler d1 execute`.
//
//   bun run scripts/seed-checks.ts --out seed.sql
//   wrangler d1 execute <database> --local  --file seed.sql      # a local database
//   wrangler d1 execute <database> --remote --file seed.sql      # a throwaway deployment's database
//
// Every app id starts with `seed-`. To clean up a throwaway database, delete the rows of those releases:
//   DELETE FROM stats WHERE release_id LIKE 'seed-%'; DELETE FROM releases WHERE id LIKE 'seed-%';
//
// Run it against a real deployment's database only if you mean to: the seeded releases are enabled, and the checks will
// open items for them.
import { seedChecks, seedSql } from '../test/checks-seed'

const out = Bun.argv[Bun.argv.indexOf('--out') + 1]
if (!Bun.argv.includes('--out') || !out) {
  console.error('usage: bun run scripts/seed-checks.ts --out <file.sql>')
  process.exit(1)
}
const data = seedChecks()
await Bun.write(out, seedSql(data))
console.log(`wrote ${data.releases.length} releases and ${data.stats.length} stats rows to ${out}`)
