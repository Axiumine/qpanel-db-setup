import { defineConfig } from 'vitest/config'

// The config Stryker runs the suite under: the normal one minus the coverage block. Stryker drives its own
// per-test coverage instrumentation and would fight a v8 provider configured underneath it, and the
// `thresholds: { 100: true }` gate would fail the dry run the moment a mutant made a line unreachable,
// turning "this mutant survived" into "the whole run is red", which is not the question being asked.
//
// ⚠️ Everything else is identical to vitest.config.mts, `fileParallelism: false` above all: the files of one worker share
// one database. Stryker's workers run side by side, each on a database of its own (test/support/claimDatabase.mts).
export default defineConfig({
  test: {
    // `.mts` only: the property-based tests (test/property/*.ts) stay out, so that no random input decides whether a mutant dies.
    include: ['test/**/*.test.mts'],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
    setupFiles: ['./vitest.testNames.mts', './test/support/claimDatabase.mts']
  }
})
