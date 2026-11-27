// The one entry point: `yarn migrate:up|down|status|create` runs this file, which Node executes as it is
// (type stripping). Everything it decides lives in cli.mts, which is tested; what is left here is the
// wiring to the process, and it is named in coverage-exempt.txt for that reason.
import { main } from './cli.mts'
import { loadEnvFile } from './env.mts'

// This repo's env file fills in what the shell did not export (direnv, CI). It is read here and nowhere
// else, and its values are never printed.
loadEnvFile(new URL('../.env', import.meta.url))

process.exitCode = await main(process.argv.slice(2), {
  env: process.env,
  out: (line) => {
    console.log(line)
  },
  err: (line) => {
    console.error(line)
  }
})
