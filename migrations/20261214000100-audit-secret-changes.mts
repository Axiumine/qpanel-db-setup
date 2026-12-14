import { type Kysely, sql } from 'kysely'

// Every secret that is created, replaced or removed leaves a row in `audit_event`: `secret_created`, `secret_replaced`,
// `secret_removed`, with the secret's id as the entity and its purpose as the detail. Never the value, nor a key: the trigger
// reads two columns and writes a purpose. A trigger and not a call in the service, because a secret also goes with its owner
// (an account, a key, a login, an instance that cascades to its accounts) and no service call sees that: the row is written
// wherever the change comes from, and in the transaction of the change.
//
// A value is replaced when its ciphertext, IV or tag changes. `master-key rewrap` changes the wrapped data key, the key version
// and `rotated_at` only, so it writes no row here (it writes its own `master_key_rewrapped` row). The address and the
// `User-Agent` of the caller are not known to the database: those columns stay empty, and `secret_revealed` (written by the
// service, with them) is the row that names where a plaintext went.
//
// The function runs with the privileges of whoever changes the secret: the app role may insert into `audit_event`, which is
// all it needs.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE FUNCTION qpanel.audit_secret_change() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        INSERT INTO qpanel.audit_event (action, entity_type, entity_id, detail)
        VALUES ('secret_created', 'secret', NEW.id::text, jsonb_build_object('purpose', NEW.purpose));

        RETURN NEW;
      END IF;

      IF TG_OP = 'UPDATE' THEN
        INSERT INTO qpanel.audit_event (action, entity_type, entity_id, detail)
        VALUES ('secret_replaced', 'secret', NEW.id::text, jsonb_build_object('purpose', NEW.purpose));

        RETURN NEW;
      END IF;

      INSERT INTO qpanel.audit_event (action, entity_type, entity_id, detail)
      VALUES ('secret_removed', 'secret', OLD.id::text, jsonb_build_object('purpose', OLD.purpose));

      RETURN OLD;
    END
    $$;

    CREATE TRIGGER secret_audit_created AFTER INSERT ON qpanel.secret
      FOR EACH ROW EXECUTE FUNCTION qpanel.audit_secret_change();
    CREATE TRIGGER secret_audit_replaced AFTER UPDATE ON qpanel.secret
      FOR EACH ROW
      WHEN (OLD.ciphertext IS DISTINCT FROM NEW.ciphertext OR OLD.iv IS DISTINCT FROM NEW.iv OR OLD.auth_tag IS DISTINCT FROM NEW.auth_tag)
      EXECUTE FUNCTION qpanel.audit_secret_change();
    CREATE TRIGGER secret_audit_removed AFTER DELETE ON qpanel.secret
      FOR EACH ROW EXECUTE FUNCTION qpanel.audit_secret_change();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TRIGGER secret_audit_removed ON qpanel.secret;
    DROP TRIGGER secret_audit_replaced ON qpanel.secret;
    DROP TRIGGER secret_audit_created ON qpanel.secret;
    DROP FUNCTION qpanel.audit_secret_change();
  `.execute(db)
}
