#!/usr/bin/env node
// The one entry point: `yarn migrate:up|down|status|create` runs this file, which Node executes as it is
// (type stripping). In the published package the compiled `dist/src/bin.mjs` is the `qpanel-db-setup` bin: Node
// does not strip types under node_modules, which is why `yarn build` exists. Everything it decides lives in
// cli.mts, which is tested; what is left here is the wiring to the process, and it is named in
// coverage-exempt.txt for that reason.
import { fileURLToPath } from 'node:url'

import { main } from './cli.mts'
import { findUp, loadEnvFile } from './env.mts'
import { readPasswordFrom } from './stdin.mts'

// The two env files fill in what the shell did not export (direnv, CI), in the order the tests use: the
// workspace's shared file (Redis, KEYGRIP_KEK, DATABASE_URL, found by walking up from this repo), then this
// repo's own. Neither overrides an exported value. They are read here and nowhere else, and their values are
// never printed. What they leave unset may then come from Infisical (cli.mts, ADR-040).
const shared = findUp('.env.shared', fileURLToPath(new URL('..', import.meta.url)))
if (shared !== undefined) loadEnvFile(shared)
loadEnvFile(new URL('../.env', import.meta.url))

process.exitCode = await main(process.argv.slice(2), {
  env: process.env,
  out: (line) => {
    console.log(line)
  },
  err: (line) => {
    console.error(line)
  },
  // The new password of `admin reset-password` comes from a pipe: a terminal would echo it.
  readPassword: () => readPasswordFrom(process.stdin)
})
