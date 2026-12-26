import { type Kysely, sql } from 'kysely'

// The note the admin keeps on a page of the panel: one at most per page, named by the page's path (`/clients/<id>`).
//
// No foreign key: a page is a path and not a row, and a list or a settings page has no row at all. The note of a deleted record
// stays, under a path nothing links to any more. An emptied note is deleted, so no row holds an empty text.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.page_note (
      page text PRIMARY KEY,
      body text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT page_note_page_path CHECK (page LIKE '/%'),
      CONSTRAINT page_note_body_not_empty CHECK (body <> '')
    );
    CREATE TRIGGER page_note_set_updated_at BEFORE UPDATE ON qpanel.page_note
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.page_note;
  `.execute(db)
}
