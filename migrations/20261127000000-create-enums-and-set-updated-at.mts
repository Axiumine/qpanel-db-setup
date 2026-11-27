import { type Kysely, sql } from 'kysely'

// The three enums, and the trigger function every table with `updated_at` shares. Values are fixed by
// docs/data-model.md (workspace root).
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TYPE qpanel.environment AS ENUM ('development', 'testing', 'staging', 'production');
    CREATE TYPE qpanel.db_engine AS ENUM ('mongodb', 'redis', 'postgres', 'mysql');
    CREATE TYPE qpanel.db_topology AS ENUM ('standalone', 'replica_set', 'sharded', 'cluster', 'sentinel');

    CREATE FUNCTION qpanel.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.updated_at := now();
      RETURN NEW;
    END
    $$;
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP FUNCTION qpanel.set_updated_at();
    DROP TYPE qpanel.db_topology;
    DROP TYPE qpanel.db_engine;
    DROP TYPE qpanel.environment;
  `.execute(db)
}
