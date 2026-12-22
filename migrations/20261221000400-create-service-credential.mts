import { type Kysely, sql } from 'kysely'

// What it takes to reach a service: a control panel, an SFTP or FTP login, an API key. A credential has a label unique for
// its service, an address and a user name when it has them, and always a secret, which goes with it. A deleted service takes
// its credentials, and so their secrets.
//
// The web app renders `url` as a link: only `http`, `https`, `ftp`, `ftps` and `sftp` addresses with a host and with no user
// name or password get in. The service refuses the same; this constraint is the rule one layer down, so that a row written
// some other way cannot put a `javascript:` address, or a password, in a column that is read in the clear. A blank is `NULL`.
//
// Going down, the credentials are deleted before their table, so that no ciphertext is left without an owner.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TYPE qpanel.service_credential_kind AS ENUM ('control_panel', 'sftp', 'ftp', 'api_key', 'other');

    CREATE TABLE qpanel.service_credential (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_service uuid NOT NULL,
      kind qpanel.service_credential_kind NOT NULL,
      label text NOT NULL,
      url text,
      username text,
      id_secret uuid NOT NULL,
      notes text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT service_credential_id_service_label_unique UNIQUE (id_service, label),
      CONSTRAINT service_credential_id_secret_unique UNIQUE (id_secret),
      CONSTRAINT service_credential_url CHECK (url ~* '^(https?|ftps?|sftp)://[^/?#@]+([/?#]|$)'),
      CONSTRAINT id_service FOREIGN KEY (id_service) REFERENCES qpanel.service (id) ON DELETE CASCADE,
      CONSTRAINT id_secret FOREIGN KEY (id_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT
    );
    CREATE TRIGGER service_credential_set_updated_at BEFORE UPDATE ON qpanel.service_credential
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
    CREATE TRIGGER service_credential_delete_secret AFTER DELETE ON qpanel.service_credential
      FOR EACH ROW EXECUTE FUNCTION qpanel.delete_owned_secret();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DELETE FROM qpanel.service_credential;
    DROP TABLE qpanel.service_credential;
    DROP TYPE qpanel.service_credential_kind;
  `.execute(db)
}
