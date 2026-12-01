import { type Kysely, sql } from 'kysely'

// The ways to log in of an SSH user become rows of their own (parent ADR-043): each keeps its own password, one-time code
// secret and notes, which a user had once for all of them.
//
// `ssh_login` is a way of a user, in the order of `position`, `0` first, so eight at most. `methods` is its methods in order
// joined with commas, as sshd's `AuthenticationMethods` writes them. A position is unique for its user, checked at the end
// of the transaction, so that two ways can change places. That a user has a way at least, and no way twice, is the service's
// to check: no constraint of a row sees the others. A deleted way takes its secrets with it, also when the delete cascades
// from the user or from the server.
//
// Going up, a user's ways come from `logins`, with the user's dates. The password goes to the first way that asks a password
// and the one-time code secret to the first way with `keyboard-interactive`, each to the first way when none does; the notes
// go to the first way. The `secret` rows are not touched: a ciphertext is bound to its row and its purpose, and both stay.
//
// Going down, a user has one password, one one-time code secret and one text of notes again: the notes of the ways, one after
// the other. A user whose ways keep two passwords, or two one-time code secrets, has no place for the second, so the revert
// refuses: no secret is lost to it.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.ssh_login (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_ssh_user uuid NOT NULL,
      position integer NOT NULL,
      methods text NOT NULL,
      id_password_secret uuid,
      id_otp_secret uuid,
      notes text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ssh_login_id_ssh_user_position_unique UNIQUE (id_ssh_user, position) DEFERRABLE INITIALLY DEFERRED,
      CONSTRAINT ssh_login_id_password_secret_unique UNIQUE (id_password_secret),
      CONSTRAINT ssh_login_id_otp_secret_unique UNIQUE (id_otp_secret),
      CONSTRAINT ssh_login_position_range CHECK (position BETWEEN 0 AND 7),
      CONSTRAINT ssh_login_methods
        CHECK (methods ~ '^(publickey|password|keyboard-interactive)(,(publickey|password|keyboard-interactive)){0,3}$'),
      CONSTRAINT id_ssh_user FOREIGN KEY (id_ssh_user) REFERENCES qpanel.ssh_user (id) ON DELETE CASCADE,
      CONSTRAINT id_password_secret FOREIGN KEY (id_password_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT,
      CONSTRAINT id_otp_secret FOREIGN KEY (id_otp_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT
    );

    INSERT INTO qpanel.ssh_login
      (id_ssh_user, position, methods, id_password_secret, id_otp_secret, notes, created_at, updated_at)
    SELECT id, ordinal - 1, methods,
           CASE WHEN password_rank = 1 THEN id_password_secret END,
           CASE WHEN otp_rank = 1 THEN id_otp_secret END,
           CASE WHEN ordinal = 1 THEN notes END,
           created_at, updated_at
    FROM (
      SELECT u.*, way.methods, way.ordinal,
             row_number() OVER (
               PARTITION BY u.id ORDER BY 'password' = ANY (string_to_array(way.methods, ',')) DESC, way.ordinal
             ) AS password_rank,
             row_number() OVER (
               PARTITION BY u.id ORDER BY 'keyboard-interactive' = ANY (string_to_array(way.methods, ',')) DESC, way.ordinal
             ) AS otp_rank
      FROM qpanel.ssh_user u CROSS JOIN LATERAL unnest(u.logins) WITH ORDINALITY AS way (methods, ordinal)
    ) AS ranked;

    CREATE TRIGGER ssh_login_set_updated_at BEFORE UPDATE ON qpanel.ssh_login
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
    CREATE FUNCTION qpanel.delete_ssh_login_secrets() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM qpanel.secret WHERE id IN (OLD.id_password_secret, OLD.id_otp_secret);
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER ssh_login_delete_secrets AFTER DELETE ON qpanel.ssh_login
      FOR EACH ROW EXECUTE FUNCTION qpanel.delete_ssh_login_secrets();

    DROP TRIGGER ssh_user_delete_secrets ON qpanel.ssh_user;
    DROP FUNCTION qpanel.delete_ssh_user_secrets();
    ALTER TABLE qpanel.ssh_user
      DROP COLUMN logins, DROP COLUMN id_password_secret, DROP COLUMN id_otp_secret, DROP COLUMN notes;
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT FROM qpanel.ssh_login GROUP BY id_ssh_user HAVING count(id_password_secret) > 1 OR count(id_otp_secret) > 1
      ) THEN
        RAISE EXCEPTION 'an SSH user keeps two passwords or two one-time code secrets: remove all but one of each first';
      END IF;
    END
    $$;

    ALTER TABLE qpanel.ssh_user
      ADD COLUMN logins text[], ADD COLUMN id_password_secret uuid, ADD COLUMN id_otp_secret uuid, ADD COLUMN notes text;

    ALTER TABLE qpanel.ssh_user DISABLE TRIGGER ssh_user_set_updated_at;
    UPDATE qpanel.ssh_user u
    SET logins = ways.logins, id_password_secret = ways.id_password_secret, id_otp_secret = ways.id_otp_secret, notes = ways.notes
    FROM (
      SELECT id_ssh_user,
             array_agg(methods ORDER BY position) AS logins,
             (array_agg(id_password_secret) FILTER (WHERE id_password_secret IS NOT NULL))[1] AS id_password_secret,
             (array_agg(id_otp_secret) FILTER (WHERE id_otp_secret IS NOT NULL))[1] AS id_otp_secret,
             string_agg(notes, chr(10) || chr(10) ORDER BY position) AS notes
      FROM qpanel.ssh_login GROUP BY id_ssh_user
    ) AS ways
    WHERE u.id = ways.id_ssh_user;
    ALTER TABLE qpanel.ssh_user ENABLE TRIGGER ssh_user_set_updated_at;

    ALTER TABLE qpanel.ssh_user
      ALTER COLUMN logins SET NOT NULL,
      ADD CONSTRAINT ssh_user_id_password_secret_unique UNIQUE (id_password_secret),
      ADD CONSTRAINT ssh_user_id_otp_secret_unique UNIQUE (id_otp_secret),
      ADD CONSTRAINT ssh_user_logins CHECK (
        array_ndims(logins) = 1
        AND array_to_string(logins, ';', '?') ~ ('^(publickey|password|keyboard-interactive)(,(publickey|password|keyboard-interactive)){0,3}'
          || '(;(publickey|password|keyboard-interactive)(,(publickey|password|keyboard-interactive)){0,3}){0,7}$')
        AND cardinality(logins) = cardinality(string_to_array(array_to_string(logins, ';', '?'), ';'))
      ),
      ADD CONSTRAINT id_password_secret FOREIGN KEY (id_password_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT,
      ADD CONSTRAINT id_otp_secret FOREIGN KEY (id_otp_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT;
    CREATE FUNCTION qpanel.delete_ssh_user_secrets() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM qpanel.secret WHERE id IN (OLD.id_password_secret, OLD.id_otp_secret);
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER ssh_user_delete_secrets AFTER DELETE ON qpanel.ssh_user
      FOR EACH ROW EXECUTE FUNCTION qpanel.delete_ssh_user_secrets();

    DROP TABLE qpanel.ssh_login;
    DROP FUNCTION qpanel.delete_ssh_login_secrets();
  `.execute(db)
}
