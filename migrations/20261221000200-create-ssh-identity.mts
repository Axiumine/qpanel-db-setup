import { type Kysely, sql } from 'kysely'

// A key that many SSH users share: `ssh_identity` is an `ssh_key` without a user, its label unique among all identities,
// and `ssh_user_identity` says which users log in with it. The rules of a key are the ones of `ssh_key`: a certificate only
// for a certified key, a PIN only for a security key, and each secret named once. A deleted identity takes its secrets with
// it. An identity a user still uses cannot be deleted (restrict); a deleted user, or a server with its users, drops the
// links and keeps the identity.
//
// Going down, the identities are deleted before their table, so that no ciphertext is left without an owner.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.ssh_identity (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      kind qpanel.ssh_key_kind NOT NULL,
      label text NOT NULL,
      public_key text,
      certificate text,
      location text,
      id_private_key_secret uuid,
      id_passphrase_secret uuid,
      id_pin_secret uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ssh_identity_label_unique UNIQUE (label),
      CONSTRAINT ssh_identity_id_private_key_secret_unique UNIQUE (id_private_key_secret),
      CONSTRAINT ssh_identity_id_passphrase_secret_unique UNIQUE (id_passphrase_secret),
      CONSTRAINT ssh_identity_id_pin_secret_unique UNIQUE (id_pin_secret),
      CONSTRAINT ssh_identity_certificate_needs_kind CHECK (certificate IS NULL OR kind = 'certificate'),
      CONSTRAINT ssh_identity_pin_needs_kind CHECK (id_pin_secret IS NULL OR kind = 'security_key'),
      CONSTRAINT id_private_key_secret FOREIGN KEY (id_private_key_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT,
      CONSTRAINT id_passphrase_secret FOREIGN KEY (id_passphrase_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT,
      CONSTRAINT id_pin_secret FOREIGN KEY (id_pin_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT
    );
    CREATE TRIGGER ssh_identity_set_updated_at BEFORE UPDATE ON qpanel.ssh_identity
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
    CREATE FUNCTION qpanel.delete_ssh_identity_secrets() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM qpanel.secret WHERE id IN (OLD.id_private_key_secret, OLD.id_passphrase_secret, OLD.id_pin_secret);
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER ssh_identity_delete_secrets AFTER DELETE ON qpanel.ssh_identity
      FOR EACH ROW EXECUTE FUNCTION qpanel.delete_ssh_identity_secrets();

    CREATE TABLE qpanel.ssh_user_identity (
      id_ssh_user uuid NOT NULL,
      id_ssh_identity uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ssh_user_identity_pkey PRIMARY KEY (id_ssh_user, id_ssh_identity),
      CONSTRAINT id_ssh_user FOREIGN KEY (id_ssh_user) REFERENCES qpanel.ssh_user (id) ON DELETE CASCADE,
      CONSTRAINT id_ssh_identity FOREIGN KEY (id_ssh_identity) REFERENCES qpanel.ssh_identity (id) ON DELETE RESTRICT
    );
    CREATE INDEX ssh_user_identity_id_ssh_identity_idx ON qpanel.ssh_user_identity (id_ssh_identity);
    CREATE TRIGGER ssh_user_identity_set_updated_at BEFORE UPDATE ON qpanel.ssh_user_identity
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.ssh_user_identity;
    DELETE FROM qpanel.ssh_identity;
    DROP TABLE qpanel.ssh_identity;
    DROP FUNCTION qpanel.delete_ssh_identity_secrets();
  `.execute(db)
}
