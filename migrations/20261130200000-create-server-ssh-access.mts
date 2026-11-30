import { type Kysely, sql } from 'kysely'

// SSH access to a server (parent ADR-039), in three tables.
//
// `ssh_access` is where the server's SSH daemon answers, one row per server at most: host, port, the ports to knock before
// connecting (and after the session), the pause between knocks, how long the knocked port stays open, and the SSH user of
// another server it is reached through. That user cannot be deleted while a server jumps through it (restrict), nor can
// their server. The service refuses a jump through the server itself and a loop, which no constraint can see.
//
// `ssh_user` is an account of the server, any number of them, the name unique there case included. `logins` is the ways to
// log in, any one of them enough: each is its methods in order joined with commas, as sshd's `AuthenticationMethods` writes
// them. `ssh_key` is a key of a user, any number of them: a key file, a FIDO2 security key, or a certified key.
//
// Passwords, one-time seeds, private keys, passphrases and PINs are rows of `secret` (ADR-007). A deleted user or key takes
// its secrets with it, also when the delete cascades from the server; each table has a trigger of its own because each
// points at more than one secret.
//
// An array is checked as the text it joins into, since a check constraint takes no subquery: the number of parts that text
// splits into again is the number of elements, so no element hides a separator, and a NULL element becomes `?`.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TYPE qpanel.ssh_key_kind AS ENUM ('key', 'security_key', 'certificate');

    CREATE TABLE qpanel.ssh_user (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_server uuid NOT NULL,
      username text NOT NULL,
      logins text[] NOT NULL,
      id_password_secret uuid,
      id_otp_secret uuid,
      notes text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ssh_user_id_server_username_unique UNIQUE (id_server, username),
      CONSTRAINT ssh_user_id_password_secret_unique UNIQUE (id_password_secret),
      CONSTRAINT ssh_user_id_otp_secret_unique UNIQUE (id_otp_secret),
      CONSTRAINT ssh_user_username CHECK (username ~ '^[A-Za-z0-9_][A-Za-z0-9_.@\\\\$-]{0,127}$'),
      CONSTRAINT ssh_user_logins CHECK (
        array_ndims(logins) = 1
        AND array_to_string(logins, ';', '?') ~ ('^(publickey|password|keyboard-interactive)(,(publickey|password|keyboard-interactive)){0,3}'
          || '(;(publickey|password|keyboard-interactive)(,(publickey|password|keyboard-interactive)){0,3}){0,7}$')
        AND cardinality(logins) = cardinality(string_to_array(array_to_string(logins, ';', '?'), ';'))
      ),
      CONSTRAINT id_server FOREIGN KEY (id_server) REFERENCES qpanel.server (id) ON DELETE CASCADE,
      CONSTRAINT id_password_secret FOREIGN KEY (id_password_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT,
      CONSTRAINT id_otp_secret FOREIGN KEY (id_otp_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT
    );
    CREATE TRIGGER ssh_user_set_updated_at BEFORE UPDATE ON qpanel.ssh_user
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
    CREATE FUNCTION qpanel.delete_ssh_user_secrets() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM qpanel.secret WHERE id IN (OLD.id_password_secret, OLD.id_otp_secret);
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER ssh_user_delete_secrets AFTER DELETE ON qpanel.ssh_user
      FOR EACH ROW EXECUTE FUNCTION qpanel.delete_ssh_user_secrets();

    CREATE TABLE qpanel.ssh_key (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_ssh_user uuid NOT NULL,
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
      CONSTRAINT ssh_key_id_ssh_user_label_unique UNIQUE (id_ssh_user, label),
      CONSTRAINT ssh_key_id_private_key_secret_unique UNIQUE (id_private_key_secret),
      CONSTRAINT ssh_key_id_passphrase_secret_unique UNIQUE (id_passphrase_secret),
      CONSTRAINT ssh_key_id_pin_secret_unique UNIQUE (id_pin_secret),
      CONSTRAINT ssh_key_certificate_needs_kind CHECK (certificate IS NULL OR kind = 'certificate'),
      CONSTRAINT ssh_key_pin_needs_kind CHECK (id_pin_secret IS NULL OR kind = 'security_key'),
      CONSTRAINT id_ssh_user FOREIGN KEY (id_ssh_user) REFERENCES qpanel.ssh_user (id) ON DELETE CASCADE,
      CONSTRAINT id_private_key_secret FOREIGN KEY (id_private_key_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT,
      CONSTRAINT id_passphrase_secret FOREIGN KEY (id_passphrase_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT,
      CONSTRAINT id_pin_secret FOREIGN KEY (id_pin_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT
    );
    CREATE TRIGGER ssh_key_set_updated_at BEFORE UPDATE ON qpanel.ssh_key
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
    CREATE FUNCTION qpanel.delete_ssh_key_secrets() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM qpanel.secret WHERE id IN (OLD.id_private_key_secret, OLD.id_passphrase_secret, OLD.id_pin_secret);
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER ssh_key_delete_secrets AFTER DELETE ON qpanel.ssh_key
      FOR EACH ROW EXECUTE FUNCTION qpanel.delete_ssh_key_secrets();

    CREATE TABLE qpanel.ssh_access (
      id_server uuid PRIMARY KEY,
      host text NOT NULL,
      port integer NOT NULL DEFAULT 22,
      knock_sequence text[] NOT NULL DEFAULT '{}',
      knock_close_sequence text[] NOT NULL DEFAULT '{}',
      knock_delay_ms integer,
      knock_open_seconds integer,
      id_jump_user uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ssh_access_host CHECK (host ~ '^[a-z0-9:.][a-z0-9:.-]{0,252}$'),
      CONSTRAINT ssh_access_port_range CHECK (port BETWEEN 1 AND 65535),
      CONSTRAINT ssh_access_knock_sequence CHECK (
        cardinality(knock_sequence) = 0 OR (
          array_ndims(knock_sequence) = 1
          AND array_to_string(knock_sequence, ',', '?') ~ (
            '^([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])/(tcp|udp)'
            || '(,([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])/(tcp|udp)){0,15}$')
          AND cardinality(knock_sequence) = cardinality(string_to_array(array_to_string(knock_sequence, ',', '?'), ','))
        )
      ),
      CONSTRAINT ssh_access_knock_close_sequence CHECK (
        cardinality(knock_close_sequence) = 0 OR (
          array_ndims(knock_close_sequence) = 1
          AND array_to_string(knock_close_sequence, ',', '?') ~ (
            '^([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])/(tcp|udp)'
            || '(,([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])/(tcp|udp)){0,15}$')
          AND cardinality(knock_close_sequence) = cardinality(string_to_array(array_to_string(knock_close_sequence, ',', '?'), ','))
        )
      ),
      CONSTRAINT ssh_access_knock_close_needs_sequence
        CHECK (cardinality(knock_close_sequence) = 0 OR cardinality(knock_sequence) > 0),
      CONSTRAINT ssh_access_knock_delay_range CHECK (knock_delay_ms BETWEEN 0 AND 60000),
      CONSTRAINT ssh_access_knock_delay_needs_sequence CHECK (knock_delay_ms IS NULL OR cardinality(knock_sequence) > 0),
      CONSTRAINT ssh_access_knock_open_range CHECK (knock_open_seconds BETWEEN 1 AND 86400),
      CONSTRAINT ssh_access_knock_open_needs_sequence CHECK (knock_open_seconds IS NULL OR cardinality(knock_sequence) > 0),
      CONSTRAINT id_server FOREIGN KEY (id_server) REFERENCES qpanel.server (id) ON DELETE CASCADE,
      CONSTRAINT id_jump_user FOREIGN KEY (id_jump_user) REFERENCES qpanel.ssh_user (id) ON DELETE RESTRICT
    );
    CREATE INDEX ssh_access_id_jump_user_idx ON qpanel.ssh_access (id_jump_user);
    CREATE TRIGGER ssh_access_set_updated_at BEFORE UPDATE ON qpanel.ssh_access
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.ssh_access;
    DROP TABLE qpanel.ssh_key;
    DROP TABLE qpanel.ssh_user;
    DROP FUNCTION qpanel.delete_ssh_key_secrets();
    DROP FUNCTION qpanel.delete_ssh_user_secrets();
    DROP TYPE qpanel.ssh_key_kind;
  `.execute(db)
}
