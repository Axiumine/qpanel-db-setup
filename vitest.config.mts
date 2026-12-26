import { defineConfig } from 'vitest/config'

// Two folders of tests, and the integration one is the main event:
//
// test/integration/ replays the REAL migrations against a REAL PostgreSQL (qpanel_test, through
// DATABASE_MIGRATOR_URL_TEST and DATABASE_URL_TEST; in CI a throwaway container). That is what proves a
// schema: a mock would only prove that the SQL was sent. test/unit/ covers what a server that works never
// shows: argument errors, a missing variable, a file in the migrations folder that is not a migration.
//
// fileParallelism: false. Every integration file resets and rebuilds the same database, so a second file
// running at the same time would drop the tables under the first.
//
// testTimeout / hookTimeout: 30000. The hooks replay every migration, which is network I/O against a real
// server, not a mock.
//
// ⚠️ Coverage is gated at 100% on all four metrics. Never lower it: a commit that needs a lower threshold
// needs a test instead.
export default defineConfig({
  test: {
    // The `.ts` files are the property-based tests (fast-check). The extension is the one OpenSSF Scorecard's Fuzzing check
    // reads.
    include: ['test/**/*.test.mts', 'test/property/**/*.property.test.ts'],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
    // `vitest.testNames.mts` caps how long a test's name may be: the mutation gate selects tests by name,
    // and past a size it cannot. See the file.
    setupFiles: ['./vitest.testNames.mts'],
    coverage: {
      provider: 'v8',
      /*
       * ⚠️ `include` is what makes the gate below mean anything. With no `include`, the v8 provider reports
       * only the files a test imported: a source file no suite loads is ABSENT from the report instead of
       * listed at 0%, and `thresholds` reads 100% over a set that quietly excludes it. A non-null `include`
       * force-lists every file at 0% until it has a test. (`coverage.all` is gone since vitest 4.)
       * scripts/coverage-audit.mjs, which runs after vitest in `yarn test:cov`, proves the list is complete.
       */
      include: ['src/**/*.mts', 'migrations/**/*.mts', 'scripts/mutation-infra.mjs', 'scripts/mutation-infra-check.mjs'],
      /*
       * src/bin.mts is the process wiring: it reads this repo's env file, calls main() and sets the exit
       * code. Everything it decides lives in src/cli.mts, which IS covered. Named file by file, never as a
       * glob, so the next file added under src/ cannot be exempted by accident. coverage-exempt.txt names it
       * too, and the audit fails when the two lists disagree.
       */
      exclude: ['src/bin.mts', 'scripts/mutation-infra-check.mjs'],
      reporter: ['text', 'text-summary', 'html', 'lcov'],
      thresholds: { 100: true }
    }
  }
})
