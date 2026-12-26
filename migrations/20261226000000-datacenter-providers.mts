import { type Kysely, sql } from 'kysely'

// The providers of the datacenters become a list of their own, kept in the settings: a name, unique ignoring case, and
// optionally a website, a user name and a password. A datacenter names one of them, or none, in place of the free text
// `provider`. A provider that a datacenter still names cannot be deleted (restrict).
//
// The web app renders the website as a link, so it has the rule of a registrar's: `http` or `https`. The password is a row
// of `secret`, deleted with its provider by the same trigger function as every other owned secret.
//
// The text a datacenter had becomes a provider: surrounding blanks off, a blank text counting as none, and spellings that
// differ only in case as one provider, spelled as in the datacenter created first. The backfill leaves `updated_at` alone,
// and lifts `datacenter_region_required` while it runs: that check is `NOT VALID`, so a datacenter with neither region
// would refuse any update, this one included.
//
// Going down, each datacenter takes back the name of its provider. What only a provider held (website, user name, password,
// and a provider that no datacenter names) is lost.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.datacenter_provider (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      name qpanel.citext NOT NULL,
      website_url text,
      username text,
      id_secret uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT datacenter_provider_name_unique UNIQUE (name),
      CONSTRAINT datacenter_provider_website_url_scheme CHECK (website_url ~* '^https?://.'),
      CONSTRAINT datacenter_provider_id_secret_unique UNIQUE (id_secret),
      CONSTRAINT id_secret FOREIGN KEY (id_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT
    );
    CREATE TRIGGER datacenter_provider_set_updated_at BEFORE UPDATE ON qpanel.datacenter_provider
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
    CREATE TRIGGER datacenter_provider_delete_secret AFTER DELETE ON qpanel.datacenter_provider
      FOR EACH ROW WHEN (OLD.id_secret IS NOT NULL) EXECUTE FUNCTION qpanel.delete_owned_secret();

    INSERT INTO qpanel.datacenter_provider (name)
      SELECT DISTINCT ON (lower(btrim(provider))) btrim(provider)
      FROM qpanel.datacenter
      WHERE btrim(provider) <> ''
      ORDER BY lower(btrim(provider)), created_at, id;

    ALTER TABLE qpanel.datacenter
      ADD COLUMN id_datacenter_provider uuid,
      DROP CONSTRAINT datacenter_region_required;
    ALTER TABLE qpanel.datacenter DISABLE TRIGGER datacenter_set_updated_at;
    UPDATE qpanel.datacenter AS center SET id_datacenter_provider = provider.id
      FROM qpanel.datacenter_provider AS provider
      WHERE lower(btrim(center.provider)) = lower(provider.name::text);
    ALTER TABLE qpanel.datacenter ENABLE TRIGGER datacenter_set_updated_at;
    ALTER TABLE qpanel.datacenter
      DROP COLUMN provider,
      ADD CONSTRAINT datacenter_region_required CHECK (region IS NOT NULL OR geo_region IS NOT NULL) NOT VALID,
      ADD CONSTRAINT id_datacenter_provider FOREIGN KEY (id_datacenter_provider)
        REFERENCES qpanel.datacenter_provider (id) ON DELETE RESTRICT;
    CREATE INDEX datacenter_id_datacenter_provider_idx ON qpanel.datacenter (id_datacenter_provider);
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.datacenter
      ADD COLUMN provider text,
      DROP CONSTRAINT datacenter_region_required;
    ALTER TABLE qpanel.datacenter DISABLE TRIGGER datacenter_set_updated_at;
    UPDATE qpanel.datacenter AS center SET provider = provider.name::text
      FROM qpanel.datacenter_provider AS provider
      WHERE center.id_datacenter_provider = provider.id;
    ALTER TABLE qpanel.datacenter ENABLE TRIGGER datacenter_set_updated_at;
    DROP INDEX qpanel.datacenter_id_datacenter_provider_idx;
    ALTER TABLE qpanel.datacenter
      DROP CONSTRAINT id_datacenter_provider,
      DROP COLUMN id_datacenter_provider,
      ADD CONSTRAINT datacenter_region_required CHECK (region IS NOT NULL OR geo_region IS NOT NULL) NOT VALID;
    DELETE FROM qpanel.datacenter_provider;
    DROP TABLE qpanel.datacenter_provider;
  `.execute(db)
}
