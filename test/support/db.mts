import { inspect } from 'node:util'

import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import { type Migrator, NO_MIGRATIONS } from 'kysely/migration'

import { openDatabase } from '../../src/database.mts'
import { createMigrator } from '../../src/migrator.mts'
import { requireEnv } from './env.mts'

/** The test database as its migrator (`qpanel_test_migrator`): owns every object. */
export function openMigratorDatabase(): Kysely<unknown> {
  return openDatabase(requireEnv('DATABASE_MIGRATOR_URL_TEST'))
}

/** The test database as the role the services use (`qpanel_test_app`): data access only. */
export function openAppDatabase(): Kysely<unknown> {
  return openDatabase(requireEnv('DATABASE_URL_TEST'))
}

/** Kysely returns an error instead of throwing one; the tests want the throw. */
export async function succeeds(run: Promise<{ error?: unknown }>): Promise<void> {
  const { error } = await run
  if (error !== undefined) throw error instanceof Error ? error : new Error(inspect(error))
}

/** Back to a database with no migration applied, through the migrations' own `down` (the bookkeeping tables stay, empty). */
export async function revertAll(migrator: Migrator): Promise<void> {
  await succeeds(migrator.migrateTo(NO_MIGRATIONS))
}

/**
 * The test database back to what `sql/bootstrap.sql` leaves, whatever state an earlier run left it in: every table,
 * view, sequence, function and type of schema `qpanel` that is not part of an extension is dropped, Kysely's two
 * bookkeeping tables included, and Kysely creates those two again, empty. Every integration file starts from here.
 *
 * ⚠️ Not `revertAll`: Stryker runs these files against mutants, and a mutant can leave the database where no `down`
 * gets out of it, e.g. a `down` that keeps an enum while Kysely records it as reverted, or the CLI test recording the
 * fixture folder's names. A suite that started from `migrateTo(NO_MIGRATIONS)` then failed on every later run. The
 * `down` migrations are still proven, one by one, in migrations.test.mts. This file only ever opens the test
 * database (`DATABASE_MIGRATOR_URL_TEST`).
 */
export async function resetTestDatabase(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ statement: string }>`
    SELECT format('DROP %s IF EXISTS %I.%I CASCADE',
             CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END,
             n.nspname, c.relname) AS statement, 1 AS pass
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'qpanel' AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('e', 'a', 'i'))
    UNION ALL
    SELECT format('DROP FUNCTION IF EXISTS %s CASCADE', p.oid::regprocedure), 2
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'qpanel'
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    UNION ALL
    SELECT format('DROP TYPE IF EXISTS %I.%I CASCADE', n.nspname, t.typname), 3
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'qpanel' AND t.typtype IN ('e', 'd')
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
    ORDER BY pass
  `.execute(db)
  for (const { statement } of rows) await sql.raw(statement).execute(db)
  // Kysely creates its two tables again, so they carry the default privileges of a database nothing was applied to.
  await succeeds(createMigrator(db).migrateTo(NO_MIGRATIONS))
}

/** A fresh schema: everything reverted, then everything applied. */
export async function rebuild(db: Kysely<unknown>): Promise<Migrator> {
  await resetTestDatabase(db)
  const migrator = createMigrator(db)
  await succeeds(migrator.migrateToLatest())
  return migrator
}

/** Deletes every row of every data table, so each test starts from nothing. */
export async function emptyTables(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ name: string }>`
    SELECT format('%I.%I', schemaname, tablename) AS name
    FROM pg_tables
    WHERE schemaname = 'qpanel' AND tablename NOT LIKE 'kysely\_%'
  `.execute(db)
  if (rows.length > 0) {
    await sql`TRUNCATE ${sql.raw(rows.map((row) => row.name).join(', '))} RESTART IDENTITY CASCADE`.execute(db)
  }
}

/**
 * Everything the migrations leave in the `qpanel` schema, as sorted plain lines: enums, columns with their
 * types, nullability and defaults, constraints, indexes, triggers, functions, and what the app role may do
 * to each table. Two states of the database are the same schema if and only if these lists are equal, and
 * the final list is committed (test/__snapshots__/schema.txt), so a change to any migration shows up as a
 * diff to read. Names and definitions only: no OIDs, no timestamps, no secrets.
 *
 * Left out on purpose: Kysely's two bookkeeping tables (they exist before the first migration), objects of
 * the citext extension (bootstrap.sql installs it), and NOT NULL constraints (PostgreSQL 18 lists them as
 * constraints, and the columns already say it).
 */
export async function describeSchema(db: Kysely<unknown>): Promise<string[]> {
  const lines: string[] = []
  const run = async <Row extends object>(query: ReturnType<typeof sql<Row>>): Promise<Row[]> => (await query.execute(db)).rows

  for (const row of await run<{ name: string; labels: string }>(sql`
    SELECT t.typname AS name, string_agg(e.enumlabel, ', ' ORDER BY e.enumsortorder) AS labels
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    JOIN pg_enum e ON e.enumtypid = t.oid
    WHERE n.nspname = 'qpanel'
    GROUP BY t.typname
  `)) {
    lines.push(`enum ${row.name}: ${row.labels}`)
  }

  for (const row of await run<{
    tbl: string
    col: string
    type: string
    not_null: boolean
    dflt: string | null
    ident: string
  }>(sql`
    SELECT c.relname AS tbl, a.attname AS col, format_type(a.atttypid, a.atttypmod) AS type,
           a.attnotnull AS not_null, pg_get_expr(d.adbin, d.adrelid) AS dflt, a.attidentity AS ident
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
    WHERE n.nspname = 'qpanel' AND c.relkind = 'r' AND c.relname NOT LIKE 'kysely\_%'
  `)) {
    const flags = [
      row.not_null ? 'not null' : 'null',
      row.dflt === null ? '' : `default ${row.dflt}`,
      row.ident === '' ? '' : `identity ${row.ident}`
    ].filter((flag) => flag !== '')
    lines.push(`column ${row.tbl}.${row.col}: ${row.type}, ${flags.join(', ')}`)
  }

  for (const row of await run<{ tbl: string; name: string; def: string }>(sql`
    SELECT c.relname AS tbl, con.conname AS name, pg_get_constraintdef(con.oid) AS def
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'qpanel' AND con.contype <> 'n' AND c.relname NOT LIKE 'kysely\_%'
  `)) {
    lines.push(`constraint ${row.tbl}.${row.name}: ${row.def}`)
  }

  for (const row of await run<{ name: string; def: string }>(sql`
    SELECT indexname AS name, indexdef AS def FROM pg_indexes
    WHERE schemaname = 'qpanel' AND tablename NOT LIKE 'kysely\_%'
  `)) {
    lines.push(`index ${row.name}: ${row.def}`)
  }

  for (const row of await run<{ tbl: string; name: string; def: string }>(sql`
    SELECT c.relname AS tbl, t.tgname AS name, pg_get_triggerdef(t.oid) AS def
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal AND n.nspname = 'qpanel'
  `)) {
    lines.push(`trigger ${row.tbl}.${row.name}: ${row.def}`)
  }

  for (const row of await run<{ name: string; def: string }>(sql`
    SELECT p.proname AS name, pg_get_functiondef(p.oid) AS def
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'qpanel'
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
      )
  `)) {
    lines.push(`function ${row.name}: ${row.def.replaceAll(/\s+/g, ' ')}`)
  }

  // The app role is the migrator's name with `_app` for its suffix (bootstrap.sql). `none` makes a table
  // the role cannot touch visible in the list instead of absent from it.
  for (const row of await run<{ tbl: string; privileges: string }>(sql`
    SELECT c.relname AS tbl, COALESCE(
      (SELECT string_agg(p, ', ' ORDER BY p) FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
       WHERE has_table_privilege(regexp_replace(current_user, '_migrator$', '_app'), c.oid, p)),
      'none') AS privileges
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'qpanel' AND c.relkind = 'r'
  `)) {
    lines.push(`app role on ${row.tbl}: ${row.privileges}`)
  }

  return lines.sort()
}
