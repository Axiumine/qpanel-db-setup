/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  vitest: {
    configFile: 'vitest.mutation.config.mts',
    /*
     * ⚠️ Off, and it has to be. Stryker defaults to vitest's `--related` filter, which walks the static
     * import graph to decide which test files touch a mutated file, and the migrations are not reached by
     * a static import: src/migrator.mts loads them with a dynamic `import()` of a path it assembles at
     * run time. The graph is therefore empty for them, and the symptom is not a missed mutant but a dead
     * run: "No tests were found".
     */
    related: false
  },
  coverageAnalysis: 'perTest',
  // `json` is what scripts/mutation-infra-check.mjs reads, straight after the run (`yarn test:mutation`).
  reporters: ['clear-text', 'progress', 'html', 'json'],
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  /**
   * ⚠️ Above 1 only with a database for every worker: the integration tests reset the database they run against, and a
   * worker that drops another's tables makes a test fail, which Stryker records as a killed mutant. `QPANEL_TEST_WORKERS`
   * says how many workers there are databases for (gates.yml makes them; test/support/workerDatabase.mts hands them out).
   * Unset, as on a workstation with one `qpanel_test`, there is one worker.
   */
  concurrency: Number(process.env.QPANEL_TEST_WORKERS ?? 1),
  timeoutMS: 120000,
  // Mutation score is a release gate: `break` fails the run (exit 1) below this score, which is what
  // the mutation job of a `v*` tag keys off. Never lower it to make a run pass: add the missing assertion.
  thresholds: { high: 100, low: 95, break: 100 },
  /**
   * Copied into the sandbox for no reason, or worse. Stryker's always-ignored list covers only
   * `node_modules`, `.git`, `/reports`, `*.tsbuildinfo`, `/stryker.log` and `.stryker-tmp`, and
   * `ignorePatterns` itself defaults to empty. `.qodana/` runs to tens of megabytes, and the env file holds
   * the credentials of the test database: keeping it out of the sandbox keeps it out of one more place.
   * The tests find it again by walking up from the sandbox to this repo (test/support/env.mts). `dist` is
   * `yarn build`'s output, a copy of the sources as they were when it last ran: the package test rebuilds it
   * in the sandbox before it packs anything, so a stale one would only be noise.
   */
  ignorePatterns: ['.qodana', 'coverage', 'dist', '.env', '.env.*'],
  mutate: [
    'src/**/*.mts',
    'migrations/**/*.mts',
    /*
     * src/bin.mts is the process wiring: it reads the env file, calls main() and sets the exit code.
     * Everything it decides lives in src/cli.mts, which IS mutated. Killing a mutant in the wiring would
     * take a test that spawns the process only to assert on its exit code. vitest.config.mts leaves it out
     * of coverage for the same reason.
     */
    '!src/bin.mts'
  ]
}
