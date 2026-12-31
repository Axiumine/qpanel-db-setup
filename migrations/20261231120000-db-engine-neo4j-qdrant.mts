import { type Kysely, sql } from 'kysely'

// Two more database engines, Neo4j and Qdrant. `ADD VALUE` may run inside the transaction the pending migrations share, but
// a new value cannot be used in it, so no migration of the same run may write one.
//
// PostgreSQL cannot drop a value of an enum: `down` makes the type again without the two and converts the column to it. It
// refuses, and changes nothing, while an instance runs one of them.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TYPE qpanel.db_engine ADD VALUE 'neo4j';
    ALTER TYPE qpanel.db_engine ADD VALUE 'qdrant';
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TYPE qpanel.db_engine RENAME TO db_engine_with_neo4j_qdrant;
    CREATE TYPE qpanel.db_engine AS ENUM ('mongodb', 'redis', 'postgres', 'mysql');
    ALTER TABLE qpanel.db_instance ALTER COLUMN engine TYPE qpanel.db_engine USING engine::text::qpanel.db_engine;
    DROP TYPE qpanel.db_engine_with_neo4j_qdrant;
  `.execute(db)
}
