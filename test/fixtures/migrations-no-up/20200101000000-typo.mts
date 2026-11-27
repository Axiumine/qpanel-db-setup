// Fixture for test/unit/migrator.test.mts: a .mts file in the migrations folder that exports no `up`
// (here, a typo in the name), which must fail the run instead of being skipped.
export function upp(): Promise<void> {
  return Promise.resolve()
}
