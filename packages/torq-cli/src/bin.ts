#!/usr/bin/env bun
import { runCli } from "./cli";
import { defaultContext } from "./context";

process.exit(await runCli(process.argv.slice(2), defaultContext()));
