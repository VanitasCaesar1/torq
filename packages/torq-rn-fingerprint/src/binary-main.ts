import { main } from './binary-cli'

process.exitCode = await main(process.argv.slice(2))
