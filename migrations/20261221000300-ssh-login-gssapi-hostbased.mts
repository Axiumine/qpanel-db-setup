import { type Kysely, sql } from 'kysely'

// Two more authentication methods of sshd in a way to log in: `gssapi-with-mic` and `hostbased`. Going down refuses while a
// way uses one of them: the old check has no word for it, and dropping the method would change how the user logs in.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.ssh_login
      DROP CONSTRAINT ssh_login_methods,
      ADD CONSTRAINT ssh_login_methods
        CHECK (methods ~ ('^(publickey|password|keyboard-interactive|gssapi-with-mic|hostbased)'
          || '(,(publickey|password|keyboard-interactive|gssapi-with-mic|hostbased)){0,3}$'));
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      IF EXISTS (SELECT FROM qpanel.ssh_login WHERE methods ~ '(gssapi-with-mic|hostbased)') THEN
        RAISE EXCEPTION 'a way to log in uses gssapi-with-mic or hostbased: remove it first';
      END IF;
    END
    $$;

    ALTER TABLE qpanel.ssh_login
      DROP CONSTRAINT ssh_login_methods,
      ADD CONSTRAINT ssh_login_methods
        CHECK (methods ~ '^(publickey|password|keyboard-interactive)(,(publickey|password|keyboard-interactive)){0,3}$');
  `.execute(db)
}
