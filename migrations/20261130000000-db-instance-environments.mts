import { type Kysely, sql } from 'kysely'

// A database instance serves one or more environments (parent ADR-033): `db_instance.environment` (one value, NULL for
// "shared by every environment") becomes `environments`, a list with at least one of the four names. It is `text[]` and
// not an array of the enum `qpanel.environment`, because `pg` parses `text[]` into an array and hands an enum array back
// as one string.
//
// The column is converted in place (`ALTER COLUMN … TYPE … USING`, then renamed): that rewrites the rows without firing
// `db_instance_set_updated_at`, so `updated_at` still says when an instance last changed. A shared instance becomes all
// four, in the enum's order.
//
// A check constraint names one rule, and PostgreSQL tries them in the order of their names, which is why each row below
// breaks exactly one of them. `array_position` refuses a multidimensional array with an error of its own, so the NULL rule
// asks only about a list of one dimension and leaves the others to the dimension rule. A duplicate is a list longer than
// the number of different names in it.
//
// `down` goes back to one value: an instance that serves exactly one environment keeps it, one that serves several becomes
// shared (NULL), which is the only way the old column can say "more than one".
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.db_instance
      ALTER COLUMN environment TYPE text[] USING CASE
        WHEN environment IS NULL THEN ARRAY['development', 'testing', 'staging', 'production']
        ELSE ARRAY[environment::text]
      END;
    ALTER TABLE qpanel.db_instance RENAME COLUMN environment TO environments;
    ALTER TABLE qpanel.db_instance
      ALTER COLUMN environments SET NOT NULL,
      ADD CONSTRAINT db_instance_environments_element_not_null
        CHECK (CASE WHEN array_ndims(environments) = 1 THEN array_position(environments, NULL) IS NULL END),
      ADD CONSTRAINT db_instance_environments_known
        CHECK (environments <@ ARRAY['development', 'testing', 'staging', 'production']),
      ADD CONSTRAINT db_instance_environments_no_duplicate CHECK (
        cardinality(environments) =
          ('development' = ANY (environments))::int + ('testing' = ANY (environments))::int
            + ('staging' = ANY (environments))::int + ('production' = ANY (environments))::int
      ),
      ADD CONSTRAINT db_instance_environments_not_empty CHECK (cardinality(environments) > 0),
      ADD CONSTRAINT db_instance_environments_one_dimension CHECK (array_ndims(environments) = 1);
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.db_instance
      DROP CONSTRAINT db_instance_environments_element_not_null,
      DROP CONSTRAINT db_instance_environments_known,
      DROP CONSTRAINT db_instance_environments_no_duplicate,
      DROP CONSTRAINT db_instance_environments_not_empty,
      DROP CONSTRAINT db_instance_environments_one_dimension,
      ALTER COLUMN environments DROP NOT NULL;
    ALTER TABLE qpanel.db_instance
      ALTER COLUMN environments TYPE qpanel.environment USING CASE
        WHEN cardinality(environments) = 1 THEN environments[1]::qpanel.environment
      END;
    ALTER TABLE qpanel.db_instance RENAME COLUMN environments TO environment;
  `.execute(db)
}
