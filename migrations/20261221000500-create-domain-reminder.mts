import { type Kysely, sql } from 'kysely'

// The expiry reminders already mailed, one per domain, expiry date and threshold (`days_before`), so that none is sent
// twice. A row is written once the mail was accepted, and `sent_at` says when. A renewed domain has another `expires_on`,
// so it is reminded again. The rows go with their domain.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.domain_reminder (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_domain uuid NOT NULL,
      expires_on date NOT NULL,
      days_before integer NOT NULL,
      sent_at timestamptz NOT NULL DEFAULT now(),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT domain_reminder_id_domain_expires_on_days_before_unique UNIQUE (id_domain, expires_on, days_before),
      CONSTRAINT domain_reminder_days_before_positive CHECK (days_before > 0),
      CONSTRAINT id_domain FOREIGN KEY (id_domain) REFERENCES qpanel.domain (id) ON DELETE CASCADE
    );
    CREATE TRIGGER domain_reminder_set_updated_at BEFORE UPDATE ON qpanel.domain_reminder
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.domain_reminder;
  `.execute(db)
}
