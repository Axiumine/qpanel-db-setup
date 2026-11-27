import { type Kysely, sql } from 'kysely'

// Which subdomains use which database user: one user may serve several subdomains. No `id`: the primary key
// is the pair. The doc gives no delete rule for the two links, so both cascade: a link means nothing
// without either end.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.subdomain_app_database (
      id_subdomain uuid NOT NULL,
      id_app_database_user uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT subdomain_app_database_pkey PRIMARY KEY (id_subdomain, id_app_database_user),
      CONSTRAINT id_subdomain FOREIGN KEY (id_subdomain) REFERENCES qpanel.subdomain (id) ON DELETE CASCADE,
      CONSTRAINT id_app_database_user FOREIGN KEY (id_app_database_user) REFERENCES qpanel.app_database_user (id) ON DELETE CASCADE
    );
    CREATE INDEX subdomain_app_database_id_app_database_user_idx ON qpanel.subdomain_app_database (id_app_database_user);
    CREATE TRIGGER subdomain_app_database_set_updated_at BEFORE UPDATE ON qpanel.subdomain_app_database
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.subdomain_app_database;
  `.execute(db)
}
