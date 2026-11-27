import { type Kysely, sql } from 'kysely'

// The FQDN is `label` plus the domain's name. The unique constraint also serves the cascade delete.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.subdomain (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_domain uuid NOT NULL,
      label text NOT NULL,
      environment qpanel.environment,
      notes text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT subdomain_id_domain_label_unique UNIQUE (id_domain, label),
      CONSTRAINT id_domain FOREIGN KEY (id_domain) REFERENCES qpanel.domain (id) ON DELETE CASCADE
    );
    CREATE TRIGGER subdomain_set_updated_at BEFORE UPDATE ON qpanel.subdomain
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.subdomain;
  `.execute(db)
}
