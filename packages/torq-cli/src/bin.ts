#!/usr/bin/env bun
import { runCli } from './cli'
import { defaultContext } from './context'
import { loopbackPastProxy } from './proxy'

loopbackPastProxy(process.env)
process.exit(await runCli(process.argv.slice(2), defaultContext()))
