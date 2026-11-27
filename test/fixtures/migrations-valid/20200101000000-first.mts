// Fixture for test/unit/migrator.test.mts: a folder of two well-formed migrations, loaded but never run.
export function up(): Promise<void> {
  return Promise.resolve()
}

export function down(): Promise<void> {
  return Promise.resolve()
}
