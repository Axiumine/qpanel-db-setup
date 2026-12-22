import { type Kysely, sql } from 'kysely'

// Where a service answers, which version of it runs and where its code is: all three optional, a blank is `NULL`.
//
// The web app renders `url` and an `http` or `https` `repository_url` as links, so neither takes another scheme that a
// browser would run, and neither takes a password: both columns are read in the clear. A repository may also be an `ssh`
// address, with a user name and no password, or the scp form `git@host:path`. The service refuses at least as much; these
// constraints are the rules one layer down, for a row written some other way. A backslash is not part of a host, because a
// browser reads it as `/`.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.service
      ADD COLUMN url text,
      ADD COLUMN version text,
      ADD COLUMN repository_url text,
      ADD CONSTRAINT service_url CHECK (
        char_length(url) <= 2048
        AND url ~* '^https?://[^/?#@[:space:][:cntrl:]\\\\]+([/?#][^[:space:][:cntrl:]]*)?$'
      ),
      ADD CONSTRAINT service_version CHECK (char_length(version) BETWEEN 1 AND 100 AND version !~ '[[:cntrl:]]'),
      ADD CONSTRAINT service_repository_url CHECK (
        char_length(repository_url) <= 2048
        AND (
          repository_url ~* '^https?://[^/?#@[:space:][:cntrl:]\\\\]+([/?#][^[:space:][:cntrl:]]*)?$'
          OR repository_url ~* '^ssh://([^/?#@:[:space:][:cntrl:]\\\\]+@)?[^/?#@[:space:][:cntrl:]\\\\]+([/?#][^[:space:][:cntrl:]]*)?$'
          OR repository_url ~ '^git@([A-Za-z0-9._-]+|\\[[0-9A-Fa-f:.]+\\]):[^[:space:][:cntrl:]]+$'
        )
      );
  `.execute(db)
}

// The constraints go with their columns.
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.service
      DROP COLUMN url,
      DROP COLUMN version,
      DROP COLUMN repository_url;
  `.execute(db)
}
