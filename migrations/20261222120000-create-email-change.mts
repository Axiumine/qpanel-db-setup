import { type Kysely, sql } from 'kysely'

// The pending change of the admin's email. It lives here and not in Redis, where whoever can write could invent one, move the
// admin's address and lock the admin out of the login. The row holds the SHA-256 of the token mailed to the new address, never
// the token, the address the change moves to, and what the `admin` row was when the change was asked for, which the
// confirmation compares. One row at most, by the primary key: a new request replaces the older one, so no link but the last
// one mailed stays usable and no expired row piles up. It goes with its admin.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.email_change (
      id_admin smallint PRIMARY KEY DEFAULT 1,
      token_digest text NOT NULL,
      old_email qpanel.citext NOT NULL,
      new_email qpanel.citext NOT NULL,
      password_changed_at timestamptz NOT NULL,
      admin_updated_at timestamptz NOT NULL,
      expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT email_change_token_digest_sha256 CHECK (token_digest ~ '^[0-9a-f]{64}$'),
      CONSTRAINT id_admin FOREIGN KEY (id_admin) REFERENCES qpanel.admin (id) ON DELETE CASCADE
    );
    CREATE TRIGGER email_change_set_updated_at BEFORE UPDATE ON qpanel.email_change
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.email_change;
  `.execute(db)
}
