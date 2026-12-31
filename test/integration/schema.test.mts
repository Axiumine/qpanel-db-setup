import type { Kysely, RawBuilder } from 'kysely'
import { sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { emptyTables, openAppDatabase, openMigratorDatabase, rebuild } from '../support/db.mts'

// What the schema DOES, against a real PostgreSQL: the rules a row cannot break, what a delete takes with
// it or refuses, and what the app role may and may not do. test/integration/migrations.test.mts proves
// what the schema IS (every column, constraint and index, committed as a snapshot); this file proves the
// rules work. SQLSTATE codes: 23502 not null, 23503 foreign key (a parent that does not exist), 23001 restrict (a parent that is still in use), 23505 unique, 23514 check, 42501
// insufficient privilege, 22P02 invalid input, 428C9 generated always.

let db: Kysely<unknown>
let app: Kysely<unknown>

beforeAll(async () => {
  db = openMigratorDatabase()
  app = openAppDatabase()
  await rebuild(db)
})

afterAll(async () => {
  await app.destroy()
  await db.destroy()
})

beforeEach(async () => {
  await emptyTables(db)
})

/** The only row of a query, which must exist. */
async function one<Row>(query: RawBuilder<Row>, on: Kysely<unknown> = db): Promise<Row> {
  const { rows } = await query.execute(on)
  const [row] = rows
  if (row === undefined) throw new Error('the query returned no row')
  return row
}

async function count(table: string, where: RawBuilder<unknown> = sql`true`): Promise<number> {
  const { n } = await one(sql<{ n: string }>`SELECT count(*) AS n FROM ${sql.table(`qpanel.${table}`)} WHERE ${where}`)
  return Number(n)
}

/** The statement must fail with this SQLSTATE and, when given, this constraint. */
async function rejected(run: RawBuilder<unknown>, code: string, constraint?: string, on: Kysely<unknown> = db): Promise<void> {
  const error = await run.execute(on).then(
    () => undefined,
    (caught: unknown) => caught
  )
  expect(error, 'the statement was accepted').toBeDefined()
  expect(error).toMatchObject(constraint === undefined ? { code } : { code, constraint })
}

async function accepted(run: RawBuilder<unknown>, on: Kysely<unknown> = db): Promise<void> {
  await run.execute(on)
}

// Fixtures: the smallest valid row of each table, built bottom-up.
const id = async (query: RawBuilder<{ id: string }>): Promise<string> => (await one(query)).id

const registrar = (name = 'Registrar One'): Promise<string> =>
  id(sql`INSERT INTO qpanel.registrar (name) VALUES (${name}) RETURNING id`)
const client = (name = 'Acme Srl'): Promise<string> =>
  id(sql`INSERT INTO qpanel.client (legal_name) VALUES (${name}) RETURNING id`)
const datacenter = (name = 'Hetzner FSN1'): Promise<string> =>
  id(sql`INSERT INTO qpanel.datacenter (name, region) VALUES (${name}, 'rack 1') RETURNING id`)
const server = (datacenterId: string, name = 'web1'): Promise<string> =>
  id(sql`INSERT INTO qpanel.server (id_datacenter, name) VALUES (${datacenterId}, ${name}) RETURNING id`)
const dbInstance = (name = 'postgres-main'): Promise<string> =>
  id(sql`
    INSERT INTO qpanel.db_instance (engine, name, topology, environments)
    VALUES ('postgres', ${name}, 'standalone', ARRAY['production']) RETURNING id
  `)
const secret = (): Promise<string> =>
  id(sql`
    INSERT INTO qpanel.secret (purpose, ciphertext, iv, auth_tag, wrapped_dek, key_version)
    VALUES ('db_account', ${Buffer.from([1])}, ${Buffer.from([2])}, ${Buffer.from([3])}, ${Buffer.from([4])}, 1)
    RETURNING id
  `)

async function domain(registrarId: string, clientId: string, name = 'example.com'): Promise<string> {
  return id(sql`
    INSERT INTO qpanel.domain (name, id_registrar, id_client, expires_on, price_cents)
    VALUES (${name}, ${registrarId}, ${clientId}, '2027-01-31', 1200) RETURNING id
  `)
}

const subdomain = (domainId: string, label = 'www'): Promise<string> =>
  id(sql`INSERT INTO qpanel.subdomain (id_domain, label) VALUES (${domainId}, ${label}) RETURNING id`)

const appDatabase = (instanceId: string, name = 'shop'): Promise<string> =>
  id(sql`INSERT INTO qpanel.app_database (id_db_instance, name) VALUES (${instanceId}, ${name}) RETURNING id`)

const dbAccount = (instanceId: string, secretId: string | null, username = 'root'): Promise<string> =>
  id(
    sql`INSERT INTO qpanel.db_account (id_db_instance, username, id_secret) VALUES (${instanceId}, ${username}, ${secretId}) RETURNING id`
  )

const appDatabaseUser = (appDatabaseId: string, secretId: string | null, username = 'shop_app'): Promise<string> =>
  id(
    sql`INSERT INTO qpanel.app_database_user (id_app_database, username, id_secret) VALUES (${appDatabaseId}, ${username}, ${secretId}) RETURNING id`
  )

describe('admin', () => {
  it('holds one row: a second one fails, whatever its id', async () => {
    await accepted(sql`INSERT INTO qpanel.admin (email, password_hash) VALUES ('admin@example.com', 'hash')`)

    await rejected(
      sql`INSERT INTO qpanel.admin (email, password_hash) VALUES ('second@example.com', 'hash')`,
      '23505',
      'admin_pkey'
    )
    await rejected(
      sql`INSERT INTO qpanel.admin (id, email, password_hash) VALUES (2, 'second@example.com', 'hash')`,
      '23514',
      'admin_singleton'
    )
    expect(await count('admin')).toBe(1)
  })

  it('refuses an id other than 1 even into an empty table', async () => {
    await rejected(
      sql`INSERT INTO qpanel.admin (id, email, password_hash) VALUES (0, 'admin@example.com', 'hash')`,
      '23514',
      'admin_singleton'
    )
    await rejected(
      sql`INSERT INTO qpanel.admin (id, email, password_hash) VALUES (2, 'admin@example.com', 'hash')`,
      '23514',
      'admin_singleton'
    )
  })

  it('matches the email without regard to case, because it is citext', async () => {
    await accepted(sql`INSERT INTO qpanel.admin (email, password_hash) VALUES ('Admin@Example.com', 'hash')`)

    expect(await count('admin', sql`email = 'admin@EXAMPLE.COM'`)).toBe(1)
    expect(await one(sql<{ type: string }>`SELECT pg_typeof(email)::text AS type FROM qpanel.admin`)).toEqual({ type: 'citext' })
  })

  it('requires an email and a password hash, and stamps the password change', async () => {
    await rejected(sql`INSERT INTO qpanel.admin (password_hash) VALUES ('hash')`, '23502')
    await rejected(sql`INSERT INTO qpanel.admin (email) VALUES ('admin@example.com')`, '23502')
    await accepted(sql`INSERT INTO qpanel.admin (email, password_hash) VALUES ('admin@example.com', 'hash')`)

    const row = await one(
      sql<{ id: number; stamped: boolean }>`SELECT id, password_changed_at <= now() AS stamped FROM qpanel.admin`
    )
    expect(row).toEqual({ id: 1, stamped: true })
  })
})

describe('the columns every table shares', () => {
  it('gives a UUID version 7 to every table that has an id column but admin and audit_event', async () => {
    const instance = await dbInstance()

    expect(
      await one(
        sql<{
          version: number
          type: string
        }>`SELECT uuid_extract_version(id) AS version, pg_typeof(id)::text AS type FROM qpanel.db_instance WHERE id = ${instance}`
      )
    ).toEqual({ version: 7, type: 'uuid' })
  })

  it('stamps created_at and updated_at, and moves only updated_at on an update', async () => {
    const registrarId = await registrar()
    const before = await one(
      sql<{ created_at: Date; updated_at: Date }>`SELECT created_at, updated_at FROM qpanel.registrar WHERE id = ${registrarId}`
    )
    expect(before.updated_at).toEqual(before.created_at)

    await accepted(sql`SELECT pg_sleep(0.05)`)
    await accepted(sql`UPDATE qpanel.registrar SET name = 'Renamed' WHERE id = ${registrarId}`)

    const after = await one(
      sql<{ created_at: Date; updated_at: Date }>`SELECT created_at, updated_at FROM qpanel.registrar WHERE id = ${registrarId}`
    )
    expect(after.created_at).toEqual(before.created_at)
    expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime())
  })

  it('has the set_updated_at trigger on every table that has an updated_at column', async () => {
    const { rows } = await sql<{ name: string }>`
      SELECT c.relname AS name
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'qpanel' AND a.attname = 'updated_at' AND c.relkind = 'r'
        AND NOT EXISTS (
          SELECT 1 FROM pg_trigger t
          WHERE t.tgrelid = c.oid AND NOT t.tgisinternal AND t.tgfoid = 'qpanel.set_updated_at'::regproc
            AND (t.tgtype & 2) = 2 AND (t.tgtype & 16) = 16
        )
    `.execute(db)

    expect(rows).toEqual([])
  })

  it('names every foreign key after its column and gives each an index that starts with that column', async () => {
    const { rows } = await sql<{ table_name: string; name: string; column_name: string; indexed: boolean }>`
      SELECT c.relname AS table_name, con.conname AS name, a.attname AS column_name,
             EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = con.conrelid AND i.indkey[0] = con.conkey[1]) AS indexed
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
      WHERE con.contype = 'f' AND n.nspname = 'qpanel' AND array_length(con.conkey, 1) = 1
    `.execute(db)
    const total = await sql<{ n: string }>`
      SELECT count(*) AS n FROM pg_constraint con JOIN pg_namespace n ON n.oid = con.connamespace WHERE con.contype = 'f' AND n.nspname = 'qpanel'
    `.execute(db)

    expect(rows).toHaveLength(Number(total.rows[0]?.n))
    expect(rows.length).toBeGreaterThanOrEqual(14)
    expect(rows.filter((row) => row.name !== row.column_name)).toEqual([])
    expect(rows.filter((row) => !row.indexed)).toEqual([])
  })
})

describe('audit_event and the app role', () => {
  const event = sql`
    INSERT INTO qpanel.audit_event (action, entity_type, entity_id, ip, user_agent, detail)
    VALUES ('login', 'admin', '1', '203.0.113.7', 'curl/8', '{"ok": true}')
  `

  it('lets the app role append and read events', async () => {
    await accepted(event, app)

    const row = await one(
      sql<{
        id: string
        action: string
        ip: string
        detail: unknown
      }>`SELECT id, action, host(ip) AS ip, detail FROM qpanel.audit_event`,
      app
    )
    expect(row).toEqual({ id: '1', action: 'login', ip: '203.0.113.7', detail: { ok: true } })
  })

  it('numbers events itself: an id cannot be supplied, and the detail defaults to an empty object', async () => {
    await rejected(sql`INSERT INTO qpanel.audit_event (id, action) VALUES (99, 'login')`, '428C9')
    await accepted(sql`INSERT INTO qpanel.audit_event (action) VALUES ('first')`)
    await accepted(sql`INSERT INTO qpanel.audit_event (action) VALUES ('second')`)

    const { rows } = await sql<{ id: string; action: string; detail: unknown; stamped: boolean }>`
      SELECT id, action, detail, occurred_at <= now() AS stamped FROM qpanel.audit_event ORDER BY id
    `.execute(db)
    expect(rows).toEqual([
      { id: '1', action: 'first', detail: {}, stamped: true },
      { id: '2', action: 'second', detail: {}, stamped: true }
    ])
  })

  it('requires an action', async () => {
    await rejected(sql`INSERT INTO qpanel.audit_event (entity_type) VALUES ('admin')`, '23502')
  })

  it('refuses the app role UPDATE, DELETE and TRUNCATE on it', async () => {
    await accepted(event)

    await rejected(sql`UPDATE qpanel.audit_event SET action = 'tampered'`, '42501', undefined, app)
    await rejected(sql`DELETE FROM qpanel.audit_event`, '42501', undefined, app)
    await rejected(sql`TRUNCATE qpanel.audit_event`, '42501', undefined, app)
    expect(await count('audit_event', sql`action = 'login'`)).toBe(1)
  })

  it('keeps the app role from creating or dropping anything', async () => {
    await rejected(sql`CREATE TABLE qpanel.stray (id integer)`, '42501', undefined, app)
    await rejected(sql`CREATE TABLE public.stray (id integer)`, '42501', undefined, app)
    await rejected(sql`DROP TABLE qpanel.audit_event`, '42501', undefined, app)
    await rejected(sql`ALTER TABLE qpanel.registrar ADD COLUMN stray integer`, '42501', undefined, app)
  })

  it('keeps the app role out of the migrations bookkeeping', async () => {
    await rejected(sql`SELECT * FROM qpanel.kysely_migration`, '42501', undefined, app)
    await rejected(sql`DELETE FROM qpanel.kysely_migration`, '42501', undefined, app)
    await rejected(sql`SELECT * FROM qpanel.kysely_migration_lock`, '42501', undefined, app)
  })

  it('lets the app role read and write every data table but audit_event', async () => {
    await accepted(sql`INSERT INTO qpanel.registrar (name) VALUES ('Registrar One')`, app)
    await accepted(sql`UPDATE qpanel.registrar SET website_url = 'https://registrar.example'`, app)
    expect(await one(sql<{ website_url: string }>`SELECT website_url FROM qpanel.registrar`, app)).toEqual({
      website_url: 'https://registrar.example'
    })
    await accepted(sql`DELETE FROM qpanel.registrar`, app)
    expect(await count('registrar')).toBe(0)
  })
})

describe('registrar', () => {
  it('requires a unique name', async () => {
    await registrar('Same')

    await rejected(sql`INSERT INTO qpanel.registrar (name) VALUES ('Same')`, '23505', 'registrar_name_unique')
    await rejected(sql`INSERT INTO qpanel.registrar (website_url) VALUES ('https://x.example')`, '23502')
  })

  // The web app renders the address as a link: a `javascript:` or `data:` address in a link is a script.
  it.each(['https://registrar.example', 'http://registrar.example/path?q=1#top', 'HTTPS://REGISTRAR.EXAMPLE', 'hTtP://x'])(
    'accepts %s as the website',
    async (url) => {
      await accepted(sql`INSERT INTO qpanel.registrar (name, website_url) VALUES (${url}, ${url})`)
    }
  )

  it('accepts no website at all', async () => {
    await accepted(sql`INSERT INTO qpanel.registrar (name, website_url) VALUES ('No site', NULL)`)
  })

  it.each([
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:x',
    'ftp://registrar.example',
    'file:///etc/passwd',
    '//registrar.example',
    'registrar.example',
    'https:registrar.example',
    'https://',
    'http://',
    ' https://registrar.example',
    '\nhttps://registrar.example',
    ''
  ])('refuses %j as the website, on insert and on update', async (url) => {
    await rejected(
      sql`INSERT INTO qpanel.registrar (name, website_url) VALUES ('Site', ${url})`,
      '23514',
      'registrar_website_url_scheme'
    )

    const registrarId = await registrar('Updated')
    await rejected(
      sql`UPDATE qpanel.registrar SET website_url = ${url} WHERE id = ${registrarId}`,
      '23514',
      'registrar_website_url_scheme'
    )
  })

  it.each(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'])('accepts a %s icon', async (mime) => {
    await accepted(
      sql`INSERT INTO qpanel.registrar (name, icon_mime, icon_bytes) VALUES (${mime}, ${mime}, ${Buffer.from([1, 2, 3])})`
    )
  })

  it.each(['image/svg', 'image/gif', 'IMAGE/PNG', 'text/html', ''])('refuses a %s icon', async (mime) => {
    await rejected(
      sql`INSERT INTO qpanel.registrar (name, icon_mime, icon_bytes) VALUES ('Icon', ${mime}, ${Buffer.from([1])})`,
      '23514',
      'registrar_icon_mime_allowed'
    )
  })

  it('accepts an icon of exactly 128 KB and refuses one byte more', async () => {
    await accepted(
      sql`INSERT INTO qpanel.registrar (name, icon_mime, icon_bytes) VALUES ('Limit', 'image/png', ${Buffer.alloc(131072)})`
    )

    await rejected(
      sql`INSERT INTO qpanel.registrar (name, icon_mime, icon_bytes) VALUES ('Over', 'image/png', ${Buffer.alloc(131073)})`,
      '23514',
      'registrar_icon_size_limit'
    )
  })

  it('has both icon columns or neither', async () => {
    await accepted(sql`INSERT INTO qpanel.registrar (name) VALUES ('No icon')`)

    await rejected(
      sql`INSERT INTO qpanel.registrar (name, icon_mime) VALUES ('Mime only', 'image/png')`,
      '23514',
      'registrar_icon_both_or_none'
    )
    await rejected(
      sql`INSERT INTO qpanel.registrar (name, icon_bytes) VALUES ('Bytes only', ${Buffer.from([1])})`,
      '23514',
      'registrar_icon_both_or_none'
    )
  })
})

describe('client', () => {
  it('needs nothing but a legal name', async () => {
    await accepted(sql`INSERT INTO qpanel.client (legal_name) VALUES ('Acme Srl')`)

    await rejected(sql`INSERT INTO qpanel.client (trading_name) VALUES ('Acme')`, '23502')
  })

  it.each([
    ['country_code', 'client_country_code_format'],
    ['billing_country_code', 'client_billing_country_code_format']
  ])('takes %s as two upper-case letters, or nothing', async (column, constraint) => {
    const set = (value: string | null): RawBuilder<unknown> =>
      sql`INSERT INTO qpanel.client (legal_name, ${sql.ref(column)}) VALUES ('Acme', ${value})`

    await accepted(set('IT'))
    await accepted(set(null))
    for (const bad of ['it', 'It', 'I1', 'I-', ' I', 'I ']) await rejected(set(bad), '23514', constraint)
    await rejected(set('ITA'), '22001')
  })

  it('keeps a client that holds domains: it can be archived, never deleted', async () => {
    const clientId = await client()
    await domain(await registrar(), clientId)

    await rejected(sql`DELETE FROM qpanel.client WHERE id = ${clientId}`, '23001', 'id_client')
    await accepted(sql`UPDATE qpanel.client SET archived_at = now() WHERE id = ${clientId}`)
    expect(await count('client', sql`archived_at IS NOT NULL`)).toBe(1)
  })

  it('deletes a client with no domain, and its notes with it', async () => {
    const clientId = await client()
    await accepted(sql`INSERT INTO qpanel.client_note (id_client, body) VALUES (${clientId}, 'called on Monday')`)
    await accepted(sql`INSERT INTO qpanel.client_note (id_client, body) VALUES (${clientId}, 'invoice sent')`)
    expect(await count('client_note')).toBe(2)

    await accepted(sql`DELETE FROM qpanel.client WHERE id = ${clientId}`)

    expect(await count('client_note')).toBe(0)
  })
})

describe('client_note', () => {
  it('needs a client that exists and a body', async () => {
    const clientId = await client()

    await rejected(sql`INSERT INTO qpanel.client_note (id_client, body) VALUES (${clientId}, NULL)`, '23502')
    await rejected(sql`INSERT INTO qpanel.client_note (body) VALUES ('orphan')`, '23502')
    await rejected(sql`INSERT INTO qpanel.client_note (id_client, body) VALUES (uuidv7(), 'orphan')`, '23503', 'id_client')
  })
})

describe('domain', () => {
  it('stores the name in lower case and refuses any capital letter', async () => {
    const [registrarId, clientId] = [await registrar(), await client()]

    await accepted(
      sql`INSERT INTO qpanel.domain (name, id_registrar, id_client, expires_on, price_cents) VALUES ('xn--bcher-kva.example', ${registrarId}, ${clientId}, '2027-01-31', 0)`
    )

    for (const bad of ['Example.com', 'EXAMPLE.COM', 'exAmple.com']) {
      await rejected(
        sql`INSERT INTO qpanel.domain (name, id_registrar, id_client, expires_on, price_cents) VALUES (${bad}, ${registrarId}, ${clientId}, '2027-01-31', 0)`,
        '23514',
        'domain_name_lower_case'
      )
    }
  })

  it('is unique, and looked up without regard to case, because the name is citext', async () => {
    const [registrarId, clientId] = [await registrar(), await client()]
    await domain(registrarId, clientId, 'example.com')

    await rejected(
      sql`INSERT INTO qpanel.domain (name, id_registrar, id_client, expires_on, price_cents) VALUES ('example.com', ${registrarId}, ${clientId}, '2027-01-31', 0)`,
      '23505',
      'domain_name_unique'
    )
    expect(await count('domain', sql`name = 'EXAMPLE.com'`)).toBe(1)
    expect(await one(sql<{ type: string }>`SELECT pg_typeof(name)::text AS type FROM qpanel.domain`)).toEqual({ type: 'citext' })
  })

  it('refuses a negative price and accepts zero', async () => {
    const [registrarId, clientId] = [await registrar(), await client()]
    const insert = (price: number): RawBuilder<unknown> =>
      sql`INSERT INTO qpanel.domain (name, id_registrar, id_client, expires_on, price_cents) VALUES (${`price${String(price + 1)}.example`}, ${registrarId}, ${clientId}, '2027-01-31', ${price})`

    await accepted(insert(0))
    await accepted(insert(1500))
    await rejected(insert(-1), '23514', 'domain_price_cents_not_negative')
  })

  it('defaults to no auto renewal, invoiced annually with 30 days to pay, and has no currency: it is EUR (ADR-019)', async () => {
    const domainId = await domain(await registrar(), await client())

    expect(
      await one(
        sql<{
          auto_renew: boolean
          invoice_frequency: string
          payment_terms_days: number
        }>`SELECT auto_renew, invoice_frequency, payment_terms_days FROM qpanel.domain WHERE id = ${domainId}`
      )
    ).toEqual({ auto_renew: false, invoice_frequency: 'annual', payment_terms_days: 30 })

    // 42703: undefined column. The renamed and the dropped column are gone, not aliased.
    await rejected(sql`SELECT currency FROM qpanel.domain`, '42703')
    await rejected(sql`SELECT annual_fee_cents FROM qpanel.domain`, '42703')
  })

  it('takes every invoice frequency, and no other word', async () => {
    const domainId = await domain(await registrar(), await client())
    const update = (frequency: string): RawBuilder<unknown> =>
      sql`UPDATE qpanel.domain SET invoice_frequency = ${frequency} WHERE id = ${domainId}`

    for (const frequency of ['monthly', 'quarterly', 'semiannual', 'annual', 'one_off']) {
      await accepted(update(frequency))
      expect(await count('domain', sql`invoice_frequency = ${frequency}`)).toBe(1)
    }
    // 22P02: invalid input value for an enum.
    for (const bad of ['yearly', 'Annual', 'one-off', 'weekly', '']) await rejected(update(bad), '22P02')
    await rejected(
      sql`UPDATE qpanel.domain SET invoice_frequency = NULL WHERE id = ${domainId}`,
      '23514',
      'domain_public_is_complete'
    )
    expect(await one(sql<{ type: string }>`SELECT pg_typeof(invoice_frequency)::text AS type FROM qpanel.domain`)).toEqual({
      type: 'invoice_frequency'
    })
  })

  it('takes payment terms from 0 to 365 days, and requires them', async () => {
    const domainId = await domain(await registrar(), await client())
    const update = (days: number): RawBuilder<unknown> =>
      sql`UPDATE qpanel.domain SET payment_terms_days = ${days} WHERE id = ${domainId}`

    for (const days of [0, 1, 30, 60, 365]) {
      await accepted(update(days))
      expect(await count('domain', sql`payment_terms_days = ${days}`)).toBe(1)
    }
    for (const days of [-1, 366, 1000]) await rejected(update(days), '23514', 'domain_payment_terms_days_range')
    await rejected(
      sql`UPDATE qpanel.domain SET payment_terms_days = NULL WHERE id = ${domainId}`,
      '23514',
      'domain_public_is_complete'
    )
  })

  it('requires a public domain to have a registrar, a client, an expiry date and a price', async () => {
    const domainId = await domain(await registrar(), await client())

    for (const column of ['id_registrar', 'id_client', 'expires_on', 'price_cents']) {
      await rejected(
        sql`UPDATE qpanel.domain SET ${sql.ref(column)} = NULL WHERE id = ${domainId}`,
        '23514',
        'domain_public_is_complete'
      )
    }
  })

  it('is public unless it says lan, and takes no other kind', async () => {
    const domainId = await domain(await registrar(), await client())

    expect(await one(sql<{ kind: string }>`SELECT kind FROM qpanel.domain WHERE id = ${domainId}`)).toEqual({ kind: 'public' })
    // 22P02: invalid input value for an enum.
    for (const bad of ['LAN', 'private', '']) {
      await rejected(sql`UPDATE qpanel.domain SET kind = ${bad} WHERE id = ${domainId}`, '22P02')
    }
  })

  it('takes a LAN website with no registrar, expiry, price or invoicing, of a client or of none', async () => {
    const clientId = await client()

    await accepted(
      sql`INSERT INTO qpanel.domain (name, kind, invoice_frequency, payment_terms_days, notes) VALUES ('app.example.lan', 'lan', NULL, NULL, 'internal')`
    )
    await accepted(
      sql`INSERT INTO qpanel.domain (name, kind, id_client, invoice_frequency, payment_terms_days) VALUES ('crm.example.lan', 'lan', ${clientId}, NULL, NULL)`
    )
    // The client is held like a public domain's.
    await rejected(sql`DELETE FROM qpanel.client WHERE id = ${clientId}`, '23001', 'id_client')
  })

  it('refuses a registrar, an expiry date, a price, invoicing or auto renewal on a LAN website', async () => {
    const registrarId = await registrar()
    const lan = await id(
      sql`INSERT INTO qpanel.domain (name, kind, invoice_frequency, payment_terms_days) VALUES ('app.example.lan', 'lan', NULL, NULL) RETURNING id`
    )

    for (const change of [
      sql`id_registrar = ${registrarId}`,
      sql`expires_on = '2027-01-31'`,
      sql`price_cents = 0`,
      sql`invoice_frequency = 'annual'`,
      sql`payment_terms_days = 30`,
      sql`auto_renew = true`
    ]) {
      await rejected(sql`UPDATE qpanel.domain SET ${change} WHERE id = ${lan}`, '23514', 'domain_lan_is_not_billed')
    }
  })

  it('refuses a registrar or a client that does not exist', async () => {
    const [registrarId, clientId] = [await registrar(), await client()]

    await rejected(
      sql`INSERT INTO qpanel.domain (name, id_registrar, id_client, expires_on, price_cents) VALUES ('a.example', uuidv7(), ${clientId}, '2027-01-31', 0)`,
      '23503',
      'id_registrar'
    )
    await rejected(
      sql`INSERT INTO qpanel.domain (name, id_registrar, id_client, expires_on, price_cents) VALUES ('a.example', ${registrarId}, uuidv7(), '2027-01-31', 0)`,
      '23503',
      'id_client'
    )
  })

  it('keeps its registrar and its client while it exists, and releases both when it goes', async () => {
    const [registrarId, clientId] = [await registrar(), await client()]
    const domainId = await domain(registrarId, clientId)

    await rejected(sql`DELETE FROM qpanel.registrar WHERE id = ${registrarId}`, '23001', 'id_registrar')
    await rejected(sql`DELETE FROM qpanel.client WHERE id = ${clientId}`, '23001', 'id_client')

    await accepted(sql`DELETE FROM qpanel.domain WHERE id = ${domainId}`)
    await accepted(sql`DELETE FROM qpanel.registrar WHERE id = ${registrarId}`)
    await accepted(sql`DELETE FROM qpanel.client WHERE id = ${clientId}`)
  })
})

describe('subdomain and service', () => {
  it('has a label that is unique per domain, and the same label may serve another domain', async () => {
    const [registrarId, clientId] = [await registrar(), await client()]
    const first = await domain(registrarId, clientId, 'one.example')
    const second = await domain(registrarId, clientId, 'two.example')
    await subdomain(first, 'www')

    await rejected(
      sql`INSERT INTO qpanel.subdomain (id_domain, label) VALUES (${first}, 'www')`,
      '23505',
      'subdomain_id_domain_label_unique'
    )
    await accepted(sql`INSERT INTO qpanel.subdomain (id_domain, label) VALUES (${second}, 'www')`)
  })

  it('takes the label @, for the domain itself, once per domain', async () => {
    const [registrarId, clientId] = [await registrar(), await client()]
    const first = await domain(registrarId, clientId, 'one.example')
    const second = await domain(registrarId, clientId, 'two.example')
    await subdomain(first, '@')

    await rejected(
      sql`INSERT INTO qpanel.subdomain (id_domain, label) VALUES (${first}, '@')`,
      '23505',
      'subdomain_id_domain_label_unique'
    )
    await accepted(sql`INSERT INTO qpanel.subdomain (id_domain, label) VALUES (${second}, '@')`)
  })

  it('takes an environment from the list, or none', async () => {
    const domainId = await domain(await registrar(), await client())

    for (const environment of ['development', 'testing', 'staging', 'production']) {
      await accepted(
        sql`INSERT INTO qpanel.subdomain (id_domain, label, environment) VALUES (${domainId}, ${environment}, ${environment})`
      )
    }
    await accepted(sql`INSERT INTO qpanel.subdomain (id_domain, label) VALUES (${domainId}, 'none')`)
    await rejected(
      sql`INSERT INTO qpanel.subdomain (id_domain, label, environment) VALUES (${domainId}, 'bad', 'prod')`,
      '22P02'
    )
    expect(await count('subdomain', sql`environment IS NULL`)).toBe(1)
  })

  it('has a service name that is unique per subdomain', async () => {
    const [first, second] = [
      await subdomain(await domain(await registrar(), await client())),
      await subdomain(await domain(await registrar('Two'), await client('Two'), 'other.example'))
    ]
    await accepted(sql`INSERT INTO qpanel.service (id_subdomain, name) VALUES (${first}, 'web')`)

    await rejected(
      sql`INSERT INTO qpanel.service (id_subdomain, name) VALUES (${first}, 'web')`,
      '23505',
      'service_id_subdomain_name_unique'
    )
    await accepted(sql`INSERT INTO qpanel.service (id_subdomain, name) VALUES (${second}, 'web')`)
  })

  it('takes a port from 1 to 65535, or none', async () => {
    const subdomainId = await subdomain(await domain(await registrar(), await client()))
    const insert = (name: string, port: number | null): RawBuilder<unknown> =>
      sql`INSERT INTO qpanel.service (id_subdomain, name, port) VALUES (${subdomainId}, ${name}, ${port})`

    for (const port of [1, 80, 65535, null]) await accepted(insert(`port-${String(port)}`, port))
    for (const port of [0, -1, 65536, 100000]) await rejected(insert(`bad-${String(port)}`, port), '23514', 'service_port_range')
  })

  it('is free of billing by default: no price, no frequency, no payment terms', async () => {
    const subdomainId = await subdomain(await domain(await registrar(), await client()))
    await accepted(sql`INSERT INTO qpanel.service (id_subdomain, name) VALUES (${subdomainId}, 'web')`)

    expect(
      await one(
        sql<{
          price_cents: number | null
          invoice_frequency: string | null
          payment_terms_days: number | null
        }>`SELECT price_cents, invoice_frequency, payment_terms_days FROM qpanel.service`
      )
    ).toEqual({ price_cents: null, invoice_frequency: null, payment_terms_days: null })
  })

  it('takes a price, an invoice frequency and payment terms together, and any frequency of the enum', async () => {
    const subdomainId = await subdomain(await domain(await registrar(), await client()))
    const insert = (name: string, price: number, frequency: string, days: number): RawBuilder<unknown> =>
      sql`INSERT INTO qpanel.service (id_subdomain, name, price_cents, invoice_frequency, payment_terms_days) VALUES (${subdomainId}, ${name}, ${price}, ${frequency}, ${days})`

    // EUR 10 invoiced monthly is 1000 a month: the price is the amount of each invoice.
    await accepted(insert('monthly', 1000, 'monthly', 30))
    for (const frequency of ['quarterly', 'semiannual', 'annual', 'one_off']) await accepted(insert(frequency, 0, frequency, 0))
    expect(
      await count('service', sql`price_cents IS NOT NULL AND invoice_frequency IS NOT NULL AND payment_terms_days IS NOT NULL`)
    ).toBe(5)
    expect(await count('service', sql`invoice_frequency = 'monthly' AND price_cents = 1000 AND payment_terms_days = 30`)).toBe(1)
    // 22P02: invalid input value for an enum.
    await rejected(insert('bad', 1000, 'yearly', 30), '22P02')
  })

  it('refuses a negative price and takes zero', async () => {
    const subdomainId = await subdomain(await domain(await registrar(), await client()))
    const insert = (name: string, price: number): RawBuilder<unknown> =>
      sql`INSERT INTO qpanel.service (id_subdomain, name, price_cents, invoice_frequency, payment_terms_days) VALUES (${subdomainId}, ${name}, ${price}, 'monthly', 30)`

    await accepted(insert('free', 0))
    await rejected(insert('negative', -1), '23514', 'service_price_cents_not_negative')
  })

  it('takes payment terms from 0 to 365 days', async () => {
    const subdomainId = await subdomain(await domain(await registrar(), await client()))
    const insert = (name: string, days: number): RawBuilder<unknown> =>
      sql`INSERT INTO qpanel.service (id_subdomain, name, price_cents, invoice_frequency, payment_terms_days) VALUES (${subdomainId}, ${name}, 1000, 'monthly', ${days})`

    for (const days of [0, 1, 30, 365]) await accepted(insert(`days-${String(days)}`, days))
    for (const days of [-1, 366, 1000])
      await rejected(insert(`bad-${String(days)}`, days), '23514', 'service_payment_terms_days_range')
  })

  it('has all three billing columns or none: a price without a frequency or terms, or the reverse, is refused', async () => {
    const subdomainId = await subdomain(await domain(await registrar(), await client()))
    const columns = [
      ['price_cents', 1000],
      ['invoice_frequency', 'monthly'],
      ['payment_terms_days', 30]
    ] as const

    // Every proper, non-empty subset of the three columns: 3 with one set, 3 with two.
    for (let mask = 1; mask < 7; mask += 1) {
      const set = columns.filter((_, index) => (mask >> index) % 2 === 1)
      await rejected(
        sql`INSERT INTO qpanel.service (id_subdomain, name, ${sql.join(set.map(([column]) => sql.ref(column)))}) VALUES (${subdomainId}, ${`partial-${String(mask)}`}, ${sql.join(set.map(([, value]) => value))})`,
        '23514',
        'service_billing_all_or_none'
      )
    }
    expect(await count('service')).toBe(0)
  })

  it('keeps all or none of the billing columns when a row is updated, too', async () => {
    const subdomainId = await subdomain(await domain(await registrar(), await client()))
    await accepted(sql`INSERT INTO qpanel.service (id_subdomain, name) VALUES (${subdomainId}, 'web')`)

    await rejected(sql`UPDATE qpanel.service SET price_cents = 1000`, '23514', 'service_billing_all_or_none')
    await rejected(sql`UPDATE qpanel.service SET invoice_frequency = 'annual'`, '23514', 'service_billing_all_or_none')
    await rejected(sql`UPDATE qpanel.service SET payment_terms_days = 30`, '23514', 'service_billing_all_or_none')
    await accepted(sql`UPDATE qpanel.service SET price_cents = 1500, invoice_frequency = 'annual', payment_terms_days = 30`)

    await rejected(sql`UPDATE qpanel.service SET price_cents = NULL`, '23514', 'service_billing_all_or_none')
    await rejected(sql`UPDATE qpanel.service SET invoice_frequency = NULL`, '23514', 'service_billing_all_or_none')
    await rejected(sql`UPDATE qpanel.service SET payment_terms_days = NULL`, '23514', 'service_billing_all_or_none')
    await accepted(sql`UPDATE qpanel.service SET price_cents = NULL, invoice_frequency = NULL, payment_terms_days = NULL`)
    expect(await count('service', sql`price_cents IS NULL AND invoice_frequency IS NULL AND payment_terms_days IS NULL`)).toBe(1)
  })

  it('goes with its domain: deleting a domain deletes its subdomains and their services', async () => {
    const domainId = await domain(await registrar(), await client())
    const subdomainId = await subdomain(domainId)
    await accepted(sql`INSERT INTO qpanel.service (id_subdomain, name, port) VALUES (${subdomainId}, 'web', 443)`)

    await accepted(sql`DELETE FROM qpanel.domain WHERE id = ${domainId}`)

    expect(await count('subdomain')).toBe(0)
    expect(await count('service')).toBe(0)
  })
})

describe('the address, version and repository of a service', () => {
  beforeEach(async () => {
    const domainId = await domain(await registrar(), await client())
    await accepted(sql`INSERT INTO qpanel.service (id_subdomain, name) VALUES (${await subdomain(domainId)}, 'web')`)
  })

  const set = (column: 'url' | 'version' | 'repository_url', value: string | null) =>
    sql`UPDATE qpanel.service SET ${sql.ref(column)} = ${value}`
  const stored = async (column: 'url' | 'version' | 'repository_url'): Promise<string | null> =>
    (await one(sql<{ value: string | null }>`SELECT ${sql.ref(column)} AS value FROM qpanel.service`)).value
  /** An address of exactly `length` characters. */
  const long = (length: number): string => 'https://h.example/'.padEnd(length, 'a')

  const WEB = [
    'https://app.example.lan',
    'http://192.0.2.201:8080/admin?next=a@b#top',
    'HTTPS://APP.EXAMPLE',
    'https://[2001:db8::1]:8443',
    'http://h?q',
    'http://h#part',
    String.raw`https://h.example/a\b`,
    'https://h.example/città'
  ]
  const NOT_AN_ADDRESS = [
    '',
    'app.example.lan',
    'https://',
    'https:///path',
    'ftp://files.example.lan',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://root@app.example.lan',
    'https://root:hunter2@app.example.lan/',
    'https://:hunter2@app.example.lan',
    String.raw`https://app.example.lan\@other.example`,
    String.raw`https://app\example`,
    ' https://app.example.lan',
    'https://app.example.lan ',
    'https://app.example.lan/a b',
    'https://app.example.lan/a\tb',
    'https://app.example.lan/\n',
    'https://app\u007f.example.lan'
  ]

  it('has none of the three until they are set, and takes NULL back', async () => {
    for (const column of ['url', 'version', 'repository_url'] as const) {
      expect(await stored(column)).toBeNull()
      await accepted(set(column, 'https://app.example.lan'))
      await accepted(set(column, null))
      expect(await stored(column)).toBeNull()
    }
  })

  it.each(WEB)('takes the url and the repository %j', async (address) => {
    await accepted(set('url', address))
    await accepted(set('repository_url', address))
  })

  it.each(NOT_AN_ADDRESS)('refuses the url and the repository %j', async (address) => {
    await rejected(set('url', address), '23514', 'service_url')
    await rejected(set('repository_url', address), '23514', 'service_repository_url')
  })

  it.each([
    'ssh://git.example.lan/team/app.git',
    'SSH://git@git.example.lan:2222/team/app.git',
    'ssh://git@[2001:db8::1]/app',
    'ssh://git.example.lan',
    'git@git.example.lan:team/app.git',
    'git@git_host-1:app',
    'git@192.0.2.201:/srv/git/app.git',
    'git@[2001:db8::A]:app.git'
  ])('takes the repository %j, which is no url of the service', async (repository) => {
    await accepted(set('repository_url', repository))
    await rejected(set('url', repository), '23514', 'service_url')
  })

  it.each([
    'ssh://git:hunter2@git.example.lan/app.git',
    'ssh://:hunter2@git.example.lan/app.git',
    'ssh://@git.example.lan/app.git',
    'ssh://a@b@git.example.lan/app.git',
    'ssh://',
    String.raw`ssh://git\x@git.example.lan/app`,
    String.raw`ssh://git.example.lan\app`,
    'ssh://git.example.lan/a b',
    'git://git.example.lan/app.git',
    'GIT@git.example.lan:app.git',
    'root@git.example.lan:app.git',
    'git:hunter2@git.example.lan:app.git',
    'git@git.example.lan',
    'git@git.example.lan:',
    'git@git.example.lan/app.git',
    'git@:app.git',
    'git@[git.example.lan]:app.git',
    'git@git.example.lan:a b',
    'git@git.example.lan:app\n'
  ])('refuses the repository %j', async (repository) => {
    await rejected(set('repository_url', repository), '23514', 'service_repository_url')
  })

  it('takes an address of 2048 characters, not one of 2049', async () => {
    for (const column of ['url', 'repository_url'] as const) {
      await accepted(set(column, long(2048)))
      await rejected(set(column, long(2049)), '23514', `service_${column}`)
    }
    await rejected(set('repository_url', 'git@h:'.padEnd(2049, 'a')), '23514', 'service_repository_url')
  })

  it.each(['1', '2.4.1-rc.1+build 7', 'bookworm', 'Ünïcode 版', '  '])('takes the version %j', async (version) => {
    await accepted(set('version', version))
  })

  it.each(['', '1.0\n', '1\t0', '1\u007f'])('refuses the version %j', async (version) => {
    await rejected(set('version', version), '23514', 'service_version')
  })

  it('takes a version of 100 characters, not one of 101, counted as characters and not as bytes', async () => {
    await accepted(set('version', '版'.repeat(100)))
    await rejected(set('version', 'v'.repeat(101)), '23514', 'service_version')
  })

  it('lets the app role write the three', async () => {
    await accepted(
      sql`UPDATE qpanel.service SET url = 'https://app.example.lan', version = '1.0', repository_url = 'git@h:app'`,
      app
    )
  })
})

describe('server, and where a service runs', () => {
  /** A subdomain to put services under. */
  const placed = async (): Promise<string> => subdomain(await domain(await registrar(), await client()))

  const service = (subdomainId: string, name: string, serverId: string | null, host: string | null, port: number | null) =>
    sql`INSERT INTO qpanel.service (id_subdomain, name, id_server, host, port) VALUES (${subdomainId}, ${name}, ${serverId}, ${host}, ${port})`

  it('has a name that is unique within its datacenter, ignoring case', async () => {
    const [first, second] = [await datacenter('One'), await datacenter('Two')]
    await server(first, 'Web1')

    await rejected(
      sql`INSERT INTO qpanel.server (id_datacenter, name) VALUES (${first}, 'wEB1')`,
      '23505',
      'server_id_datacenter_name_unique'
    )
    await accepted(sql`INSERT INTO qpanel.server (id_datacenter, name) VALUES (${second}, 'Web1')`)
    await accepted(sql`INSERT INTO qpanel.server (id_datacenter, name) VALUES (${first}, 'web2')`)
    expect(await count('server', sql`name = 'WEB1'`)).toBe(2)
  })

  it('needs a datacenter that exists and a name, and takes notes or none', async () => {
    const center = await datacenter()

    await rejected(sql`INSERT INTO qpanel.server (name) VALUES ('web1')`, '23502')
    await rejected(sql`INSERT INTO qpanel.server (id_datacenter) VALUES (${center})`, '23502')
    await rejected(sql`INSERT INTO qpanel.server (id_datacenter, name) VALUES (uuidv7(), 'web1')`, '23503', 'id_datacenter')
    await accepted(sql`INSERT INTO qpanel.server (id_datacenter, name, notes) VALUES (${center}, 'web1', 'rack 3')`)
    expect(await count('server', sql`notes = 'rack 3'`)).toBe(1)
  })

  it('keeps a datacenter that has a server, and lets it go once the server is gone', async () => {
    const center = await datacenter()
    const serverId = await server(center)

    await rejected(sql`DELETE FROM qpanel.datacenter WHERE id = ${center}`, '23001', 'id_datacenter')

    await accepted(sql`DELETE FROM qpanel.server WHERE id = ${serverId}`)
    await accepted(sql`DELETE FROM qpanel.datacenter WHERE id = ${center}`)
  })

  const addressLists = sql<Record<'public_ipv4' | 'public_ipv6' | 'private_ipv4' | 'private_ipv6' | 'floating_ips', string>>`
    SELECT public_ipv4::text, public_ipv6::text, private_ipv4::text, private_ipv6::text, floating_ips::text FROM qpanel.server`

  it('has lists of public, private and floating addresses, empty by default, written in canonical form, that servers can share', async () => {
    const center = await datacenter()
    await server(center, 'web1')

    expect(await one(addressLists)).toEqual({
      public_ipv4: '{}',
      public_ipv6: '{}',
      private_ipv4: '{}',
      private_ipv6: '{}',
      floating_ips: '{}'
    })
    await accepted(sql`
      UPDATE qpanel.server SET public_ipv4 = '{203.0.113.5,203.0.113.6}', public_ipv6 = '{2001:0DB8:0000::0005}',
        private_ipv4 = '{10.0.0.5}', private_ipv6 = '{fd00::1,fd00::2}', floating_ips = '{203.0.113.9,2001:0DB8::9}'`)
    expect(await one(addressLists)).toEqual({
      public_ipv4: '{203.0.113.5,203.0.113.6}',
      public_ipv6: '{2001:db8::5}',
      private_ipv4: '{10.0.0.5}',
      private_ipv6: '{fd00::1,fd00::2}',
      floating_ips: '{203.0.113.9,2001:db8::9}'
    })
    await accepted(
      sql`INSERT INTO qpanel.server (id_datacenter, name, public_ipv4, private_ipv4) VALUES (${center}, 'web2', '{203.0.113.5}', '{10.0.0.5}')`,
      app
    )
  })

  const FAMILIES = [
    ['public_ipv4', '10.0.0.1', '2001:db8::5', '10.0.0.0/8'],
    ['public_ipv6', 'fd00::1', '10.0.0.1', undefined],
    ['private_ipv4', '10.0.0.1', 'fd00::1', '192.168.0.0/16'],
    ['private_ipv6', 'fd00::1', '192.168.0.1', 'fd00::/8']
  ] as const

  it.each(FAMILIES)('refuses in %s another family, a network, a NULL, two dimensions and no address', async (column, ...of) => {
    const [address, other, network] = of
    await server(await datacenter())
    const set = (addresses: string) => sql`UPDATE qpanel.server SET ${sql.ref(column)} = ${addresses}`

    const networks = network === undefined ? [] : [`{${network}}`]
    for (const bad of [`{${address},${other}}`, ...networks, `{${address},NULL}`, `{{${address}},{${address}}}`])
      await rejected(set(bad), '23514', `server_${column}`)
    await rejected(set('{db1.example.test}'), '22P02')
  })

  it('takes a prefix length in public_ipv6, written back in canonical form and left off a single host', async () => {
    await server(await datacenter())
    await accepted(sql`UPDATE qpanel.server SET public_ipv6 = '{2001:0DB8:C015:3025::/64,2001:db8::1/64,2001:db8::2/128}'`)

    expect(await one(addressLists)).toMatchObject({ public_ipv6: '{2001:db8:c015:3025::/64,2001:db8::1/64,2001:db8::2}' })
    await rejected(sql`UPDATE qpanel.server SET public_ipv6 = '{10.0.0.0/8}'`, '23514', 'server_public_ipv6')
  })

  it('takes either family in the floating list, but no network, NULL, second dimension or other text, and 32 at most', async () => {
    await server(await datacenter())
    const set = (addresses: string) => sql`UPDATE qpanel.server SET floating_ips = ${addresses}`
    const many = (count: number) =>
      sql`UPDATE qpanel.server SET floating_ips = array_fill('fd00::1'::inet, ARRAY[${sql.lit(count)}])`

    await accepted(set('{fd00::1,10.0.0.1}'))
    for (const bad of ['{10.0.0.0/8}', '{fd00::/8}', '{10.0.0.1,NULL}', '{{10.0.0.1},{10.0.0.1}}'])
      await rejected(set(bad), '23514', 'server_floating_ips')
    await rejected(set('{db1.example.test}'), '22P02')
    await accepted(many(32))
    await rejected(many(33), '23514', 'server_floating_ips')
  })

  it.each(FAMILIES)('takes 32 addresses in %s and no more', async (column, address) => {
    await server(await datacenter())
    const set = (count: number) =>
      sql`UPDATE qpanel.server SET ${sql.ref(column)} = array_fill(${address}::inet, ARRAY[${sql.lit(count)}])`

    await accepted(set(32))
    await rejected(set(33), '23514', `server_${column}`)
  })

  it('keeps a server a service runs on, and lets it go once the service is gone', async () => {
    const subdomainId = await placed()
    const serverId = await server(await datacenter())
    await accepted(service(subdomainId, 'web', serverId, null, null))

    await rejected(sql`DELETE FROM qpanel.server WHERE id = ${serverId}`, '23001', 'id_server')

    await accepted(sql`DELETE FROM qpanel.subdomain WHERE id = ${subdomainId}`)
    await accepted(sql`DELETE FROM qpanel.server WHERE id = ${serverId}`)
  })

  it('gives a service no server and no host by default, and takes a server that exists', async () => {
    const subdomainId = await placed()
    await accepted(sql`INSERT INTO qpanel.service (id_subdomain, name) VALUES (${subdomainId}, 'web')`)

    expect(
      await one(sql<{ id_server: string | null; host: string | null }>`SELECT id_server, host FROM qpanel.service`)
    ).toEqual({ id_server: null, host: null })
    await rejected(sql`UPDATE qpanel.service SET id_server = uuidv7()`, '23503', 'id_server')
    await accepted(sql`UPDATE qpanel.service SET id_server = ${await server(await datacenter())}`)
  })

  it('takes a host only with a server, on insert and on update', async () => {
    const subdomainId = await placed()
    const serverId = await server(await datacenter())

    await rejected(service(subdomainId, 'bad', null, '10.0.0.1', null), '23514', 'service_host_needs_server')
    await accepted(service(subdomainId, 'web', serverId, '10.0.0.1', null))
    await rejected(sql`UPDATE qpanel.service SET id_server = NULL`, '23514', 'service_host_needs_server')
    await accepted(sql`UPDATE qpanel.service SET id_server = NULL, host = NULL`)
  })

  it.each(['localhost', '127.0.0.1', '10.0.0.1', '::1', '2001:db8::5', '::ffff:192.0.2.1'])(
    'takes %s as a host, kept as written',
    async (host) => {
      await accepted(service(await placed(), 'web', await server(await datacenter()), host, 443))

      expect(await one(sql<{ host: string }>`SELECT host FROM qpanel.service`)).toEqual({ host })
    }
  )

  it.each([
    ['an empty text', ''],
    ['a host name', 'db1.example.test'],
    ['localhost in capitals', 'Localhost'],
    ['a netmask', '10.0.0.0/8'],
    ['a whole address with a netmask', '10.0.0.1/32'],
    ['an address with a port', '10.0.0.1:80'],
    ['an address in brackets', '[::1]'],
    ['an octet too large', '10.0.0.256'],
    ['text around an address', ' 10.0.0.1 x']
  ])('refuses %s as a host', async (_label, host) => {
    await rejected(service(await placed(), 'web', await server(await datacenter()), host, 443), '23514', 'service_host_address')
  })

  it.each([
    ['the same address', '10.0.0.1', '10.0.0.1'],
    ['localhost twice', 'localhost', 'localhost'],
    ['localhost and 127.0.0.1', 'localhost', '127.0.0.1'],
    ['127.0.0.1 and localhost', '127.0.0.1', 'localhost'],
    ['two spellings of one IPv6 address', '2001:db8::5', '2001:0DB8:0000:0000:0000:0000:0000:0005']
  ])('refuses a second service on one server, port and %s', async (_label, first, second) => {
    const subdomainId = await placed()
    const serverId = await server(await datacenter())
    await accepted(service(subdomainId, 'first', serverId, first, 443))

    await rejected(service(subdomainId, 'second', serverId, second, 443), '23505', 'service_id_server_host_port_unique')
  })

  it('keeps one server, host and port unique across subdomains and when a row is updated', async () => {
    const [registrarId, clientId] = [await registrar(), await client()]
    const domainId = await domain(registrarId, clientId)
    const [first, second] = [await subdomain(domainId, 'one'), await subdomain(domainId, 'two')]
    const serverId = await server(await datacenter())
    await accepted(service(first, 'web', serverId, '10.0.0.1', 443))
    await accepted(service(second, 'web', serverId, '10.0.0.1', 8443))

    await rejected(
      sql`UPDATE qpanel.service SET port = 443 WHERE id_subdomain = ${second}`,
      '23505',
      'service_id_server_host_port_unique'
    )
  })

  it('lets another server, host or port stand beside it, and a service that lacks the host or the port repeat', async () => {
    const subdomainId = await placed()
    const center = await datacenter()
    const [first, second] = [await server(center, 'one'), await server(center, 'two')]

    await accepted(service(subdomainId, 'base', first, '10.0.0.1', 443))
    await accepted(service(subdomainId, 'other-server', second, '10.0.0.1', 443))
    await accepted(service(subdomainId, 'other-host', first, '10.0.0.2', 443))
    await accepted(service(subdomainId, 'other-port', first, '10.0.0.1', 80))
    await accepted(service(subdomainId, 'ipv6-loopback', first, '::1', 443))
    await accepted(service(subdomainId, 'ipv4-loopback', first, 'localhost', 443))
    await accepted(service(subdomainId, 'no-port-1', first, '10.0.0.1', null))
    await accepted(service(subdomainId, 'no-port-2', first, '10.0.0.1', null))
    await accepted(service(subdomainId, 'no-host-1', first, null, 443))
    await accepted(service(subdomainId, 'no-host-2', first, null, 443))
    await accepted(service(subdomainId, 'no-server-1', null, null, 443))
    await accepted(service(subdomainId, 'no-server-2', null, null, 443))
  })

  it('lets the app role create, read, change and delete servers, and place services on them', async () => {
    const subdomainId = await placed()
    const center = await datacenter()

    await accepted(sql`INSERT INTO qpanel.server (id_datacenter, name) VALUES (${center}, 'web1')`, app)
    await accepted(sql`UPDATE qpanel.server SET notes = 'x'`, app)
    const { id: serverId } = await one(sql<{ id: string }>`SELECT id FROM qpanel.server`, app)
    await accepted(service(subdomainId, 'web', serverId, 'localhost', 80), app)
    await accepted(sql`DELETE FROM qpanel.service`, app)
    await accepted(sql`DELETE FROM qpanel.server`, app)
    expect(await count('server')).toBe(0)
  })
})

describe('server_system_user', () => {
  const aServer = async (name = 'web1'): Promise<string> => server(await datacenter(`center of ${name}`), name)
  const systemUser = (serverId: string, username = 'deploy', secretId: string | null = null): Promise<string> =>
    id(sql`
      INSERT INTO qpanel.server_system_user (id_server, username, id_password_secret)
      VALUES (${serverId}, ${username}, ${secretId}) RETURNING id
    `)

  it('has a name that is unique on its server, case included, apart from the SSH users', async () => {
    const [first, second] = [await aServer('one'), await aServer('two')]
    await systemUser(first, 'Deploy')

    await rejected(
      sql`INSERT INTO qpanel.server_system_user (id_server, username) VALUES (${first}, 'Deploy')`,
      '23505',
      'server_system_user_id_server_username_unique'
    )
    await systemUser(first, 'deploy')
    await systemUser(second, 'Deploy')
    await accepted(sql`INSERT INTO qpanel.ssh_user (id_server, username) VALUES (${first}, 'Deploy')`)
  })

  it('needs a server that exists and a name a shell takes', async () => {
    const serverId = await aServer()

    await rejected(sql`INSERT INTO qpanel.server_system_user (username) VALUES ('a')`, '23502')
    await rejected(sql`INSERT INTO qpanel.server_system_user (id_server) VALUES (${serverId})`, '23502')
    await rejected(sql`INSERT INTO qpanel.server_system_user (id_server, username) VALUES (uuidv7(), 'a')`, '23503', 'id_server')
    await rejected(
      sql`INSERT INTO qpanel.server_system_user (id_server, username) VALUES (${serverId}, 'a b')`,
      '23514',
      'server_system_user_username'
    )
    await systemUser(serverId, 'www-data')
  })

  it('keeps a shell, a note and a password, each optional', async () => {
    const serverId = await aServer()
    await systemUser(serverId, 'unset')
    await accepted(sql`
      INSERT INTO qpanel.server_system_user (id_server, username, shell, notes, id_password_secret)
      VALUES (${serverId}, 'set', '/bin/bash', 'the deploy account', ${await secret()})
    `)

    const stored = (username: string) =>
      one(sql<{ shell: string | null; notes: string | null; password: boolean }>`
        SELECT shell, notes, id_password_secret IS NOT NULL AS password FROM qpanel.server_system_user WHERE username = ${username}
      `)

    expect(await stored('unset')).toEqual({ shell: null, notes: null, password: false })
    expect(await stored('set')).toEqual({ shell: '/bin/bash', notes: 'the deploy account', password: true })
  })

  it('has a password of its own, which goes with the user, also when the server goes', async () => {
    const serverId = await aServer()
    const secretId = await secret()
    await systemUser(serverId, 'direct', secretId)

    await rejected(
      sql`INSERT INTO qpanel.server_system_user (id_server, username, id_password_secret) VALUES (${serverId}, 'shared', ${secretId})`,
      '23505',
      'server_system_user_id_password_secret_unique'
    )
    await rejected(sql`DELETE FROM qpanel.secret WHERE id = ${secretId}`, '23001', 'id_password_secret')

    await systemUser(serverId, 'cascaded', await secret())
    await accepted(sql`DELETE FROM qpanel.server_system_user WHERE username = 'direct'`)
    expect(await count('secret')).toBe(1)

    await accepted(sql`DELETE FROM qpanel.server WHERE id = ${serverId}`)
    expect(await count('server_system_user')).toBe(0)
    expect(await count('secret')).toBe(0)
  })
})

describe('SSH access to a server', () => {
  const aServer = async (name = 'web1'): Promise<string> => server(await datacenter(`center of ${name}`), name)

  const sshUser = (serverId: string, username = 'deploy'): Promise<string> =>
    id(sql`INSERT INTO qpanel.ssh_user (id_server, username) VALUES (${serverId}, ${username}) RETURNING id`)

  const sshLogin = (
    userId: string,
    position = 0,
    methods = 'publickey',
    secrets: { password?: string; otp?: string } = {}
  ): Promise<string> =>
    id(sql`
      INSERT INTO qpanel.ssh_login (id_ssh_user, position, methods, id_password_secret, id_otp_secret)
      VALUES (${userId}, ${position}, ${methods}, ${secrets.password ?? null}, ${secrets.otp ?? null}) RETURNING id
    `)

  const sshKey = (
    userId: string,
    kind = 'key',
    label = 'laptop',
    secrets: { privateKey?: string; passphrase?: string; pin?: string } = {}
  ): Promise<string> =>
    id(sql`
      INSERT INTO qpanel.ssh_key (id_ssh_user, kind, label, id_private_key_secret, id_passphrase_secret, id_pin_secret)
      VALUES (${userId}, ${kind}::qpanel.ssh_key_kind, ${label}, ${secrets.privateKey ?? null}, ${secrets.passphrase ?? null},
              ${secrets.pin ?? null}) RETURNING id
    `)

  const access = (serverId: string, jumpUser: string | null = null) =>
    sql`INSERT INTO qpanel.ssh_access (id_server, host, id_jump_user) VALUES (${serverId}, 'web1.lan', ${jumpUser})`

  const literal = (text: string) => sql`${sql.raw(text)}::text[]`

  describe('ssh_access', () => {
    it('gives a server one address, on port 22 with no knock and no jump unless said', async () => {
      const serverId = await aServer()
      await accepted(access(serverId))

      expect(
        await one(sql<Record<string, unknown>>`
          SELECT port, knock_sequence, knock_close_sequence, knock_delay_ms, knock_open_seconds, id_jump_user FROM qpanel.ssh_access
        `)
      ).toEqual({
        port: 22,
        knock_sequence: [],
        knock_close_sequence: [],
        knock_delay_ms: null,
        knock_open_seconds: null,
        id_jump_user: null
      })
      await rejected(access(serverId), '23505', 'ssh_access_pkey')
    })

    it('needs a server that exists and a host', async () => {
      await rejected(access(await sshUser(await aServer())), '23503', 'id_server')
      await rejected(sql`INSERT INTO qpanel.ssh_access (host) VALUES ('web1')`, '23502')
      await rejected(sql`INSERT INTO qpanel.ssh_access (id_server) VALUES (${await aServer('web2')})`, '23502')
    })

    it.each([
      ['a name', 'db1'],
      ['a full name', 'db-1.example.lan'],
      ['an IPv4 address', '192.0.2.201'],
      ['an IPv6 address', '2001:db8::1'],
      ['the loopback IPv6 address', '::1'],
      ['the longest one', 'a'.repeat(253)]
    ])('takes %s as the host', async (_label, host) => {
      await accepted(sql`INSERT INTO qpanel.ssh_access (id_server, host) VALUES (${await aServer()}, ${host})`)
    })

    it.each([
      ['empty', ''],
      ['one too long', 'a'.repeat(254)],
      ['starting with a hyphen', '-oproxycommand'],
      ['with a space', 'a b'],
      ['with a user', 'root@db1'],
      ['in capitals', 'DB1'],
      ['in brackets', '[::1]'],
      ['of two lines', 'db1\nport 1']
    ])('refuses a host that is %s', async (_label, host) => {
      await rejected(
        sql`INSERT INTO qpanel.ssh_access (id_server, host) VALUES (${await aServer()}, ${host})`,
        '23514',
        'ssh_access_host'
      )
    })

    it('takes a port from 1 to 65535', async () => {
      await accepted(access(await aServer()))
      for (const port of [1, 65_535]) await accepted(sql`UPDATE qpanel.ssh_access SET port = ${port}`)
      for (const port of [0, 65_536]) {
        await rejected(sql`UPDATE qpanel.ssh_access SET port = ${port}`, '23514', 'ssh_access_port_range')
      }
      await rejected(sql`UPDATE qpanel.ssh_access SET port = NULL`, '23502')
    })

    describe.each([['knock_sequence'], ['knock_close_sequence']])('the ports of %s', (column) => {
      // A closing sequence needs an opening one.
      const set = async (value: string) => {
        await accepted(access(await aServer()))
        await accepted(sql`UPDATE qpanel.ssh_access SET knock_sequence = ARRAY['1/tcp']`)

        return sql`UPDATE qpanel.ssh_access SET ${sql.ref(column)} = ${literal(value)}`
      }

      it.each([
        ['one port', `ARRAY['7000/tcp']`],
        [
          'several, in order',
          `ARRAY['7000/udp', '1/tcp', '65535/udp', '9999/tcp', '10000/tcp', '60000/udp', '65000/tcp', '65500/tcp']`
        ],
        ['the same port twice', `ARRAY['7000/tcp', '7000/tcp']`],
        ['sixteen', `array_fill('7000/tcp'::text, ARRAY[16])`]
      ])('take %s', async (_label, value) => {
        await accepted(await set(value))
      })

      it.each([
        ['seventeen', `array_fill('7000/tcp'::text, ARRAY[17])`],
        ['port 0', `ARRAY['0/tcp']`],
        ['port 65536', `ARRAY['65536/tcp']`],
        ['port 65540', `ARRAY['65540/tcp']`],
        ['port 66000', `ARRAY['66000/tcp']`],
        ['port 70000', `ARRAY['70000/tcp']`],
        ['a leading zero', `ARRAY['07000/tcp']`],
        ['no protocol', `ARRAY['7000']`],
        ['another protocol', `ARRAY['7000/icmp']`],
        ['capitals', `ARRAY['7000/TCP']`],
        ['an empty entry', `ARRAY['']`],
        ['a NULL', `ARRAY['7000/tcp', NULL]`],
        ['two ports in one entry', `ARRAY['7000/tcp,8000/tcp']`],
        ['a trailing comma', `ARRAY['7000/tcp,']`],
        ['text around a port', `ARRAY[' 7000/tcp']`],
        ['a bad second entry', `ARRAY['7000/tcp', 'x']`],
        ['a list of lists', `ARRAY[ARRAY['7000/tcp'], ARRAY['8000/tcp']]`]
      ])('refuse %s', async (_label, value) => {
        await rejected(await set(value), '23514', `ssh_access_${column}`)
      })

      it('is never null', async () => {
        await rejected(await set('NULL'), '23502')
      })
    })

    it('keeps the closing sequence, the pause and the open time to a server that knocks', async () => {
      await accepted(access(await aServer()))

      await rejected(
        sql`UPDATE qpanel.ssh_access SET knock_close_sequence = ARRAY['1/tcp']`,
        '23514',
        'ssh_access_knock_close_needs_sequence'
      )
      await rejected(sql`UPDATE qpanel.ssh_access SET knock_delay_ms = 1`, '23514', 'ssh_access_knock_delay_needs_sequence')
      await rejected(sql`UPDATE qpanel.ssh_access SET knock_open_seconds = 1`, '23514', 'ssh_access_knock_open_needs_sequence')
      await accepted(sql`
        UPDATE qpanel.ssh_access SET knock_sequence = ARRAY['2/udp'], knock_close_sequence = ARRAY['1/tcp'],
          knock_delay_ms = 1, knock_open_seconds = 1
      `)
    })

    it.each([
      ['knock_delay_ms', 0, 60_000, 'ssh_access_knock_delay_range'],
      ['knock_open_seconds', 1, 86_400, 'ssh_access_knock_open_range']
    ])('keeps %s from %i to %i', async (column, lowest, highest, constraint) => {
      await accepted(access(await aServer()))
      await accepted(sql`UPDATE qpanel.ssh_access SET knock_sequence = ARRAY['1/tcp']`)
      const set = (value: number) => sql`UPDATE qpanel.ssh_access SET ${sql.ref(column)} = ${value}`

      await accepted(set(lowest))
      await accepted(set(highest))
      await rejected(set(lowest - 1), '23514', constraint)
      await rejected(set(highest + 1), '23514', constraint)
    })

    it('jumps through an SSH user that exists, who cannot be deleted, nor their server, while it does', async () => {
      const [target, bastion] = [await aServer('target'), await aServer('bastion')]
      const jumpUser = await sshUser(bastion)

      await rejected(access(target, bastion), '23503', 'id_jump_user')
      await accepted(access(target, jumpUser))

      await rejected(sql`DELETE FROM qpanel.ssh_user WHERE id = ${jumpUser}`, '23001', 'id_jump_user')
      await rejected(sql`DELETE FROM qpanel.server WHERE id = ${bastion}`, '23001', 'id_jump_user')

      await accepted(sql`DELETE FROM qpanel.server WHERE id = ${target}`)
      await accepted(sql`DELETE FROM qpanel.server WHERE id = ${bastion}`)
    })
  })

  describe('ssh_user', () => {
    it('has a name that is unique on its server, case included', async () => {
      const [first, second] = [await aServer('one'), await aServer('two')]
      await sshUser(first, 'Deploy')

      await rejected(
        sql`INSERT INTO qpanel.ssh_user (id_server, username) VALUES (${first}, 'Deploy')`,
        '23505',
        'ssh_user_id_server_username_unique'
      )
      await sshUser(first, 'deploy')
      await sshUser(second, 'Deploy')
    })

    it('needs a server that exists and a name', async () => {
      const serverId = await aServer()

      await rejected(sql`INSERT INTO qpanel.ssh_user (username) VALUES ('a')`, '23502')
      await rejected(sql`INSERT INTO qpanel.ssh_user (id_server) VALUES (${serverId})`, '23502')
      await rejected(sql`INSERT INTO qpanel.ssh_user (id_server, username) VALUES (uuidv7(), 'a')`, '23503', 'id_server')
    })

    it.each([
      ['one letter', 'a'],
      ['a directory user', 'CORP\\ada'],
      ['a user of a domain', 'ada@corp.example'],
      ['a machine account', 'host$'],
      ['an underscore first', '_apt'],
      ['the longest one', 'a'.repeat(128)]
    ])('takes %s as the name', async (_label, name) => {
      await sshUser(await aServer(), name)
    })

    it.each([
      ['empty', ''],
      ['one too long', 'a'.repeat(129)],
      ['starting with a hyphen', '-x'],
      ['starting with a dot', '.x'],
      ['with a space', 'a b'],
      ['with a quote', "a'b"],
      ['with a colon', 'a:b'],
      ['of two lines', 'a\nb']
    ])('refuses a name that is %s', async (_label, name) => {
      await rejected(
        sql`INSERT INTO qpanel.ssh_user (id_server, username) VALUES (${await aServer()}, ${name})`,
        '23514',
        'ssh_user_username'
      )
    })

    it('goes with its server, with its ways to log in and their secrets', async () => {
      const serverId = await aServer()
      const kept = await secret()
      await sshLogin(await sshUser(serverId, 'a'), 0, 'password', { password: await secret(), otp: await secret() })
      await sshLogin(await sshUser(serverId, 'b'))

      await accepted(sql`DELETE FROM qpanel.server WHERE id = ${serverId}`)

      expect(await count('ssh_user')).toBe(0)
      expect(await count('ssh_login')).toBe(0)
      expect(await count('secret')).toBe(1)
      expect(await count('secret', sql`id = ${kept}`)).toBe(1)
    })
  })

  describe('ssh_login', () => {
    const aUser = async (): Promise<string> => sshUser(await aServer())
    const insert = (userId: string, position: number, methods = 'password') =>
      sql`INSERT INTO qpanel.ssh_login (id_ssh_user, position, methods) VALUES (${userId}, ${position}, ${methods})`

    it('needs a user that exists, a place and its methods', async () => {
      const userId = await aUser()

      await rejected(sql`INSERT INTO qpanel.ssh_login (position, methods) VALUES (0, 'password')`, '23502')
      await rejected(sql`INSERT INTO qpanel.ssh_login (id_ssh_user, methods) VALUES (${userId}, 'password')`, '23502')
      await rejected(sql`INSERT INTO qpanel.ssh_login (id_ssh_user, position) VALUES (${userId}, 0)`, '23502')
      await rejected(
        sql`INSERT INTO qpanel.ssh_login (id_ssh_user, position, methods) VALUES (uuidv7(), 0, 'password')`,
        '23503',
        'id_ssh_user'
      )
    })

    it.each([
      ['a key', 'publickey'],
      ['a password', 'password'],
      ['a key then a password', 'publickey,password'],
      ['a password then a key', 'password,publickey'],
      ['a one-time code after two keys', 'publickey,publickey,keyboard-interactive'],
      ['four steps', 'publickey,publickey,publickey,password'],
      ['GSSAPI', 'gssapi-with-mic'],
      ['the host key of the client', 'hostbased'],
      ['the five methods, four at a time', 'gssapi-with-mic,hostbased,password,keyboard-interactive']
    ])('takes %s as the methods of a way', async (_label, methods) => {
      await sshLogin(await aUser(), 0, methods)
    })

    it.each([
      ['nothing', ''],
      ['five steps', 'publickey,publickey,publickey,publickey,password'],
      ['an unknown method', 'gssapi-keyex'],
      ['GSSAPI without its suffix', 'gssapi'],
      ['a method misspelled', 'host-based'],
      ['an unknown second step', 'password,none'],
      ['an empty step', 'publickey,'],
      ['a leading separator', ',password'],
      ['two ways', 'publickey;password'],
      ['a space between the steps', 'publickey password'],
      ['capitals', 'Password'],
      ['two lines', 'password\npassword']
    ])('refuses %s as the methods of a way', async (_label, methods) => {
      await rejected(insert(await aUser(), 0, methods), '23514', 'ssh_login_methods')
    })

    it('has a place from 0 to 7, which is eight ways a user at most', async () => {
      const userId = await aUser()

      for (let position = 0; position <= 7; position++) await accepted(insert(userId, position))
      for (const position of [-1, 8]) await rejected(insert(userId, position), '23514', 'ssh_login_position_range')
    })

    it('is alone in its place among the ways of its user, and two ways change places in one transaction', async () => {
      const [first, second] = [await aUser(), await sshUser(await aServer('other'))]
      const here = await sshLogin(first, 0, 'publickey')
      const there = await sshLogin(first, 1, 'password')
      await sshLogin(second, 0)

      await rejected(insert(first, 0), '23505', 'ssh_login_id_ssh_user_position_unique')
      await db.transaction().execute(async (trx) => {
        await accepted(sql`UPDATE qpanel.ssh_login SET position = 1 WHERE id = ${here}`, trx)
        await accepted(sql`UPDATE qpanel.ssh_login SET position = 0 WHERE id = ${there}`, trx)
      })

      const { rows } = await sql<{ id: string }>`
        SELECT id FROM qpanel.ssh_login WHERE id_ssh_user = ${first} ORDER BY position
      `.execute(db)
      expect(rows.map((row) => row.id)).toEqual([there, here])
    })

    it('goes with its user, and takes its secrets with it', async () => {
      const serverId = await aServer()
      const userId = await sshUser(serverId, 'a')
      const kept = await secret()
      await sshLogin(await sshUser(serverId, 'b'), 0, 'password', { password: kept })
      await sshLogin(userId, 0, 'password', { password: await secret(), otp: await secret() })
      await sshLogin(userId, 1, 'keyboard-interactive', { otp: await secret() })

      await accepted(sql`DELETE FROM qpanel.ssh_user WHERE id = ${userId}`)

      expect(await count('ssh_login')).toBe(1)
      expect(await count('secret')).toBe(1)
      expect(await count('secret', sql`id = ${kept}`)).toBe(1)
    })

    it.each([['password'], ['otp']] as const)('deletes the secret of its %s when it is deleted alone', async (column) => {
      const wayId = await sshLogin(await aUser(), 0, 'password', { [column]: await secret() })

      await accepted(sql`DELETE FROM qpanel.ssh_login WHERE id = ${wayId}`)

      expect(await count('secret')).toBe(0)
      expect(await count('ssh_user')).toBe(1)
    })

    it.each([['id_password_secret'], ['id_otp_secret']])(
      'keeps the secret %s names, which no second way can name',
      async (column) => {
        const userId = await aUser()
        const secretId = await secret()
        const [first, second] = [await sshLogin(userId, 0), await sshLogin(userId, 1, 'password')]
        const point = (way: string) => sql`UPDATE qpanel.ssh_login SET ${sql.ref(column)} = ${secretId} WHERE id = ${way}`
        await accepted(point(first))

        await rejected(point(second), '23505', `ssh_login_${column}_unique`)
        await rejected(sql`DELETE FROM qpanel.secret WHERE id = ${secretId}`, '23001', column)
        await rejected(sql`UPDATE qpanel.ssh_login SET ${sql.ref(column)} = uuidv7() WHERE id = ${second}`, '23503', column)
      }
    )
  })

  describe('ssh_key', () => {
    const aUser = async (): Promise<string> => sshUser(await aServer())

    it('has a label that is unique for its user, and needs a user, a kind and a label', async () => {
      const userId = await aUser()
      await sshKey(userId, 'key', 'laptop')

      await rejected(
        sql`INSERT INTO qpanel.ssh_key (id_ssh_user, kind, label) VALUES (${userId}, 'certificate', 'laptop')`,
        '23505',
        'ssh_key_id_ssh_user_label_unique'
      )
      await sshKey(userId, 'key', 'Laptop')
      await sshKey(await sshUser(await aServer('other')), 'key', 'laptop')
      await rejected(sql`INSERT INTO qpanel.ssh_key (kind, label) VALUES ('key', 'x')`, '23502')
      await rejected(sql`INSERT INTO qpanel.ssh_key (id_ssh_user, label) VALUES (${userId}, 'x')`, '23502')
      await rejected(sql`INSERT INTO qpanel.ssh_key (id_ssh_user, kind) VALUES (${userId}, 'key')`, '23502')
      await rejected(
        sql`INSERT INTO qpanel.ssh_key (id_ssh_user, kind, label) VALUES (uuidv7(), 'key', 'x')`,
        '23503',
        'id_ssh_user'
      )
      await rejected(sql`INSERT INTO qpanel.ssh_key (id_ssh_user, kind, label) VALUES (${userId}, 'pgp', 'x')`, '22P02')
    })

    it('keeps a certificate to a certified key', async () => {
      const userId = await aUser()
      const insert = (kind: string, label: string) =>
        sql`INSERT INTO qpanel.ssh_key (id_ssh_user, kind, label, certificate) VALUES (${userId}, ${kind}::qpanel.ssh_key_kind, ${label}, 'cert')`

      await accepted(insert('certificate', 'a'))
      await rejected(insert('key', 'b'), '23514', 'ssh_key_certificate_needs_kind')
      await rejected(insert('security_key', 'c'), '23514', 'ssh_key_certificate_needs_kind')
    })

    it('keeps a PIN to a security key', async () => {
      const userId = await aUser()

      await sshKey(userId, 'security_key', 'a', { pin: await secret() })
      for (const kind of ['key', 'certificate']) {
        await rejected(
          sql`INSERT INTO qpanel.ssh_key (id_ssh_user, kind, label, id_pin_secret) VALUES (${userId}, ${kind}::qpanel.ssh_key_kind, ${kind}, ${await secret()})`,
          '23514',
          'ssh_key_pin_needs_kind'
        )
      }
    })

    it('goes with its user and with its server, and takes its secrets with it', async () => {
      const serverId = await aServer()
      const userId = await sshUser(serverId)
      const kept = await secret()
      await sshKey(userId, 'security_key', 'a', { privateKey: await secret(), passphrase: await secret(), pin: await secret() })

      await accepted(sql`DELETE FROM qpanel.server WHERE id = ${serverId}`)

      expect(await count('ssh_key')).toBe(0)
      expect(await count('secret')).toBe(1)
      expect(await count('secret', sql`id = ${kept}`)).toBe(1)
    })

    it.each([['privateKey'], ['passphrase'], ['pin']] as const)(
      'deletes the secret of its %s when it is deleted alone',
      async (column) => {
        const keyId = await sshKey(await aUser(), 'security_key', 'a', { [column]: await secret() })

        await accepted(sql`DELETE FROM qpanel.ssh_key WHERE id = ${keyId}`)

        expect(await count('secret')).toBe(0)
      }
    )

    it.each([['id_private_key_secret'], ['id_passphrase_secret'], ['id_pin_secret']])(
      'keeps the secret %s names, which no second key can name',
      async (column) => {
        const userId = await aUser()
        const secretId = await secret()
        const [first, second] = [await sshKey(userId, 'security_key', 'a'), await sshKey(userId, 'security_key', 'b')]
        const point = (key: string) => sql`UPDATE qpanel.ssh_key SET ${sql.ref(column)} = ${secretId} WHERE id = ${key}`
        await accepted(point(first))

        await rejected(point(second), '23505', `ssh_key_${column}_unique`)
        await rejected(sql`DELETE FROM qpanel.secret WHERE id = ${secretId}`, '23001', column)
        await rejected(sql`UPDATE qpanel.ssh_key SET ${sql.ref(column)} = uuidv7() WHERE id = ${second}`, '23503', column)
      }
    )
  })

  const sshIdentity = (
    label = 'shared',
    kind = 'key',
    secrets: { privateKey?: string; passphrase?: string; pin?: string } = {}
  ): Promise<string> =>
    id(sql`
      INSERT INTO qpanel.ssh_identity (kind, label, id_private_key_secret, id_passphrase_secret, id_pin_secret)
      VALUES (${kind}::qpanel.ssh_key_kind, ${label}, ${secrets.privateKey ?? null}, ${secrets.passphrase ?? null},
              ${secrets.pin ?? null}) RETURNING id
    `)

  const link = (userId: string, identityId: string) =>
    sql`INSERT INTO qpanel.ssh_user_identity (id_ssh_user, id_ssh_identity) VALUES (${userId}, ${identityId})`

  describe('ssh_address', () => {
    /** A server with SSH access, which an address hangs off. */
    const aReachable = async (name = 'web1'): Promise<string> => {
      const serverId = await aServer(name)
      await accepted(access(serverId))
      return serverId
    }
    const address = (serverId: string, position: number, label = `address ${position}`, host = 'db1', port = 22) =>
      sql`
        INSERT INTO qpanel.ssh_address (id_server, position, label, host, port)
        VALUES (${serverId}, ${position}, ${label}, ${host}, ${port})
      `

    it('needs a server with SSH access, a place, a label and a host, on port 22 unless said', async () => {
      const serverId = await aReachable()

      await rejected(address(await aServer('without access'), 0), '23503', 'id_server')
      await rejected(sql`INSERT INTO qpanel.ssh_address (position, label, host) VALUES (0, 'a', 'db1')`, '23502')
      await rejected(sql`INSERT INTO qpanel.ssh_address (id_server, label, host) VALUES (${serverId}, 'a', 'db1')`, '23502')
      await rejected(sql`INSERT INTO qpanel.ssh_address (id_server, position, host) VALUES (${serverId}, 0, 'db1')`, '23502')
      await rejected(sql`INSERT INTO qpanel.ssh_address (id_server, position, label) VALUES (${serverId}, 0, 'a')`, '23502')
      await accepted(sql`INSERT INTO qpanel.ssh_address (id_server, position, label, host) VALUES (${serverId}, 0, 'a', 'db1')`)

      expect(await one(sql<{ port: number }>`SELECT port FROM qpanel.ssh_address`)).toEqual({ port: 22 })
      await rejected(sql`UPDATE qpanel.ssh_address SET port = NULL`, '23502')
    })

    it.each([
      ['a name', 'db-1.example.lan'],
      ['an IPv4 address', '192.0.2.201'],
      ['an IPv6 address', '2001:db8::1'],
      ['the loopback IPv6 address', '::1'],
      ['the longest one', 'a'.repeat(253)]
    ])('takes %s as the host', async (_label, host) => {
      await accepted(address(await aReachable(), 0, 'a', host))
    })

    it.each([
      ['empty', ''],
      ['one too long', 'a'.repeat(254)],
      ['starting with a hyphen', '-oproxycommand'],
      ['with a space', 'a b'],
      ['with a user', 'root@db1'],
      ['in capitals', 'DB1'],
      ['in brackets', '[::1]'],
      ['of two lines', 'db1\nport 1']
    ])('refuses a host that is %s', async (_label, host) => {
      await rejected(address(await aReachable(), 0, 'a', host), '23514', 'ssh_address_host')
    })

    it('takes a port from 1 to 65535 and a place from 0 to 7, which is eight addresses at most', async () => {
      const serverId = await aReachable()

      for (let position = 0; position <= 7; position++) await accepted(address(serverId, position))
      for (const position of [-1, 8]) await rejected(address(serverId, position), '23514', 'ssh_address_position_range')
      await accepted(sql`UPDATE qpanel.ssh_address SET port = 1 WHERE position = 0`)
      await accepted(sql`UPDATE qpanel.ssh_address SET port = 65535 WHERE position = 0`)
      for (const port of [0, 65_536]) {
        await rejected(sql`UPDATE qpanel.ssh_address SET port = ${port}`, '23514', 'ssh_address_port_range')
      }
    })

    it('has a label and a place that are unique on its server, and two addresses change places in one transaction', async () => {
      const [first, second] = [await aReachable('a'), await aReachable('b')]
      await accepted(address(first, 0, 'lan'))
      await accepted(address(first, 1, 'vpn'))
      await accepted(address(second, 0, 'lan'))

      await rejected(address(first, 0, 'other'), '23505', 'ssh_address_id_server_position_unique')
      await rejected(address(first, 2, 'lan'), '23505', 'ssh_address_id_server_label_unique')
      await accepted(address(first, 2, 'LAN'))
      await db.transaction().execute(async (trx) => {
        await accepted(sql`UPDATE qpanel.ssh_address SET position = 1 WHERE id_server = ${first} AND label = 'lan'`, trx)
        await accepted(sql`UPDATE qpanel.ssh_address SET position = 0 WHERE id_server = ${first} AND label = 'vpn'`, trx)
      })

      const { rows } = await sql<{ label: string }>`
        SELECT label FROM qpanel.ssh_address WHERE id_server = ${first} ORDER BY position
      `.execute(db)
      expect(rows.map((row) => row.label)).toEqual(['vpn', 'lan', 'LAN'])
    })

    it('goes with the SSH access of its server, and with the server', async () => {
      const [first, second] = [await aReachable('a'), await aReachable('b')]
      await accepted(address(first, 0))
      await accepted(address(second, 0))

      await accepted(sql`DELETE FROM qpanel.ssh_access WHERE id_server = ${first}`)
      expect(await count('ssh_address')).toBe(1)
      await accepted(sql`DELETE FROM qpanel.server WHERE id = ${second}`)
      expect(await count('ssh_address')).toBe(0)
    })
  })

  describe('ssh_host_key', () => {
    const hostKey = (serverId: string, publicKey: string) =>
      sql`INSERT INTO qpanel.ssh_host_key (id_server, public_key) VALUES (${serverId}, ${publicKey})`
    const ed25519 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'

    it.each([
      ['an Ed25519 key', ed25519],
      ['an RSA key', 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ+/=='],
      ['an ECDSA key', 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY='],
      ['a security key', 'sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5'],
      ['the longest one', `ssh-rsa ${'A'.repeat(2048 - 'ssh-rsa '.length)}`]
    ])('takes %s', async (_label, publicKey) => {
      await accepted(hostKey(await aServer(), publicKey))
    })

    it.each([
      ['empty', ''],
      ['with a comment', `${ed25519} root@web1`],
      ['with a type and no key', 'ssh-ed25519'],
      ['with a key and no type', 'AAAAC3NzaC1lZDI1NTE5'],
      ['with a space after the key', `${ed25519} `],
      ['with a space before the type', ` ${ed25519}`],
      ['of two lines', `${ed25519}\n${ed25519}`],
      ['with a newline at its end', `${ed25519}\n`],
      ['with a marker', `@cert-authority ${ed25519}`],
      ['not base64', 'ssh-ed25519 AAAA!'],
      ['one too long', `ssh-rsa ${'A'.repeat(2049 - 'ssh-rsa '.length)}`]
    ])('refuses a key that is %s', async (_label, publicKey) => {
      await rejected(hostKey(await aServer(), publicKey), '23514', 'ssh_host_key_public_key')
    })

    it('needs a server that exists and a key, the same key once on a server', async () => {
      const [first, second] = [await aServer('a'), await aServer('b')]

      await rejected(sql`INSERT INTO qpanel.ssh_host_key (public_key) VALUES (${ed25519})`, '23502')
      await rejected(sql`INSERT INTO qpanel.ssh_host_key (id_server) VALUES (${first})`, '23502')
      await rejected(hostKey(await sshUser(first), ed25519), '23503', 'id_server')
      await accepted(hostKey(first, ed25519))
      await accepted(hostKey(first, 'ssh-rsa AAAAB3NzaC1yc2E='))
      await accepted(hostKey(second, ed25519))
      await rejected(hostKey(first, ed25519), '23505', 'ssh_host_key_id_server_public_key_unique')

      await accepted(sql`DELETE FROM qpanel.server WHERE id = ${first}`)
      expect(await count('ssh_host_key')).toBe(1)
    })
  })

  describe('ssh_identity', () => {
    it('has a label that is unique among all identities, and needs a kind and a label', async () => {
      await sshIdentity('ops')

      await rejected(sql`INSERT INTO qpanel.ssh_identity (label) VALUES ('a')`, '23502')
      await rejected(sql`INSERT INTO qpanel.ssh_identity (kind) VALUES ('key')`, '23502')
      await rejected(
        sql`INSERT INTO qpanel.ssh_identity (kind, label) VALUES ('key', 'ops')`,
        '23505',
        'ssh_identity_label_unique'
      )
      await rejected(sql`INSERT INTO qpanel.ssh_identity (kind, label) VALUES ('token', 'a')`, '22P02')
      await accepted(sql`INSERT INTO qpanel.ssh_identity (kind, label) VALUES ('key', 'OPS')`)
    })

    it('keeps a certificate to a certified key and a PIN to a security key', async () => {
      const certified = await sshIdentity('certified', 'certificate')
      const securityKey = await sshIdentity('security', 'security_key')
      const plain = await sshIdentity('plain')
      const pin = await secret()

      await accepted(sql`UPDATE qpanel.ssh_identity SET certificate = 'cert' WHERE id = ${certified}`)
      await accepted(sql`UPDATE qpanel.ssh_identity SET id_pin_secret = ${pin} WHERE id = ${securityKey}`)
      for (const other of [securityKey, plain]) {
        await rejected(
          sql`UPDATE qpanel.ssh_identity SET certificate = 'cert' WHERE id = ${other}`,
          '23514',
          'ssh_identity_certificate_needs_kind'
        )
      }
      for (const other of [certified, plain]) {
        await rejected(
          sql`UPDATE qpanel.ssh_identity SET id_pin_secret = ${await secret()} WHERE id = ${other}`,
          '23514',
          'ssh_identity_pin_needs_kind'
        )
      }
    })

    it.each([['privateKey'], ['passphrase'], ['pin']] as const)(
      'deletes the secret of its %s when it is deleted',
      async (column) => {
        const identityId = await sshIdentity('a', 'security_key', { [column]: await secret() })
        const kept = await secret()

        await accepted(sql`DELETE FROM qpanel.ssh_identity WHERE id = ${identityId}`)

        expect(await count('secret')).toBe(1)
        expect(await count('secret', sql`id = ${kept}`)).toBe(1)
      }
    )

    it.each([['id_private_key_secret'], ['id_passphrase_secret'], ['id_pin_secret']])(
      'keeps the secret %s names, which no second identity can name',
      async (column) => {
        const secretId = await secret()
        const [first, second] = [await sshIdentity('a', 'security_key'), await sshIdentity('b', 'security_key')]
        const point = (identity: string) =>
          sql`UPDATE qpanel.ssh_identity SET ${sql.ref(column)} = ${secretId} WHERE id = ${identity}`
        await accepted(point(first))

        await rejected(point(second), '23505', `ssh_identity_${column}_unique`)
        await rejected(sql`DELETE FROM qpanel.secret WHERE id = ${secretId}`, '23001', column)
        await rejected(sql`UPDATE qpanel.ssh_identity SET ${sql.ref(column)} = uuidv7() WHERE id = ${second}`, '23503', column)
      }
    )
  })

  describe('ssh_user_identity', () => {
    it('links a user and an identity that exist, once', async () => {
      const userId = await sshUser(await aServer())
      const identityId = await sshIdentity()

      await rejected(sql`INSERT INTO qpanel.ssh_user_identity (id_ssh_user) VALUES (${userId})`, '23502')
      await rejected(sql`INSERT INTO qpanel.ssh_user_identity (id_ssh_identity) VALUES (${identityId})`, '23502')
      await rejected(link(identityId, identityId), '23503', 'id_ssh_user')
      await rejected(link(userId, userId), '23503', 'id_ssh_identity')
      await accepted(link(userId, identityId))
      await rejected(link(userId, identityId), '23505', 'ssh_user_identity_pkey')
    })

    it('shares one identity among users, who cannot lose it while they use it', async () => {
      const serverId = await aServer()
      const [ada, bob] = [await sshUser(serverId, 'ada'), await sshUser(serverId, 'bob')]
      const identityId = await sshIdentity()
      await accepted(link(ada, identityId))
      await accepted(link(bob, identityId))

      await rejected(sql`DELETE FROM qpanel.ssh_identity WHERE id = ${identityId}`, '23001', 'id_ssh_identity')
    })

    it('goes with its user and with the server of its user, and leaves the identity', async () => {
      const serverId = await aServer()
      const [ada, bob] = [await sshUser(serverId, 'ada'), await sshUser(serverId, 'bob')]
      const identityId = await sshIdentity('a', 'key', { privateKey: await secret() })
      await accepted(link(ada, identityId))
      await accepted(link(bob, identityId))

      await accepted(sql`DELETE FROM qpanel.ssh_user WHERE id = ${ada}`)
      expect(await count('ssh_user_identity')).toBe(1)
      await accepted(sql`DELETE FROM qpanel.server WHERE id = ${serverId}`)

      expect(await count('ssh_user_identity')).toBe(0)
      expect(await count('ssh_identity')).toBe(1)
      expect(await count('secret')).toBe(1)
      await accepted(sql`DELETE FROM qpanel.ssh_identity WHERE id = ${identityId}`)
      expect(await count('secret')).toBe(0)
    })
  })

  it('is read and written by the app role', async () => {
    const serverId = await aServer()
    await accepted(sql`INSERT INTO qpanel.ssh_user (id_server, username) VALUES (${serverId}, 'a')`, app)
    await accepted(
      sql`INSERT INTO qpanel.ssh_login (id_ssh_user, position, methods) SELECT id, 0, 'password' FROM qpanel.ssh_user`,
      app
    )
    await accepted(sql`UPDATE qpanel.ssh_login SET notes = 'x'`, app)
    await accepted(sql`DELETE FROM qpanel.ssh_login`, app)
    await accepted(sql`INSERT INTO qpanel.ssh_key (id_ssh_user, kind, label) SELECT id, 'key', 'a' FROM qpanel.ssh_user`, app)
    await accepted(sql`INSERT INTO qpanel.ssh_access (id_server, host) VALUES (${serverId}, 'web1')`, app)
    await accepted(sql`UPDATE qpanel.ssh_access SET port = 23`, app)
    await accepted(
      sql`INSERT INTO qpanel.ssh_address (id_server, position, label, host) VALUES (${serverId}, 0, 'a', 'web1')`,
      app
    )
    await accepted(sql`UPDATE qpanel.ssh_address SET port = 23`, app)
    await accepted(sql`INSERT INTO qpanel.ssh_host_key (id_server, public_key) VALUES (${serverId}, 'ssh-ed25519 AAAA')`, app)
    await accepted(sql`INSERT INTO qpanel.ssh_identity (kind, label) VALUES ('key', 'a')`, app)
    await accepted(
      sql`INSERT INTO qpanel.ssh_user_identity (id_ssh_user, id_ssh_identity)
          SELECT u.id, i.id FROM qpanel.ssh_user u, qpanel.ssh_identity i`,
      app
    )
    await accepted(sql`DELETE FROM qpanel.ssh_user_identity`, app)
    await accepted(sql`UPDATE qpanel.ssh_identity SET location = 'x'`, app)
    await accepted(sql`DELETE FROM qpanel.ssh_identity`, app)
    await accepted(sql`DELETE FROM qpanel.server WHERE id = ${serverId}`, app)

    expect(await count('ssh_user')).toBe(0)
  })
})

describe('datacenter, db_instance and db_instance_node', () => {
  it('has a datacenter name and an instance name that are unique', async () => {
    await datacenter('Hetzner FSN1')
    await dbInstance('postgres-main')

    await rejected(
      sql`INSERT INTO qpanel.datacenter (name, region) VALUES ('Hetzner FSN1', 'rack 2')`,
      '23505',
      'datacenter_name_unique'
    )
    await rejected(
      sql`INSERT INTO qpanel.db_instance (engine, name, topology, environments) VALUES ('mysql', 'postgres-main', 'standalone', ARRAY['testing'])`,
      '23505',
      'db_instance_name_unique'
    )
  })

  it.each([
    ['engine', 'mongodb, redis, postgres, mysql, neo4j, qdrant'],
    ['topology', 'standalone, replica_set, sharded, cluster, sentinel']
  ])('takes the %s from its list: %s', async (column, values) => {
    const list = values.split(', ')
    const insert = (value: string, name: string): RawBuilder<unknown> =>
      column === 'engine'
        ? sql`INSERT INTO qpanel.db_instance (engine, name, topology, environments) VALUES (${value}::qpanel.db_engine, ${name}, 'standalone', ARRAY['testing'])`
        : sql`INSERT INTO qpanel.db_instance (engine, name, topology, environments) VALUES ('postgres', ${name}, ${value}::qpanel.db_topology, ARRAY['testing'])`

    for (const value of list) await accepted(insert(value, `${column}-${value}`))
    await rejected(insert('oracle', 'bad'), '22P02')
  })

  it('defaults to no TLS and no params, and requires an engine, a name, a topology and its environments', async () => {
    const instance = await dbInstance()
    const environments = sql`ARRAY['testing']`

    expect(
      await one(sql<{ tls: boolean; params: unknown }>`SELECT tls, params FROM qpanel.db_instance WHERE id = ${instance}`)
    ).toEqual({ tls: false, params: {} })
    await rejected(
      sql`INSERT INTO qpanel.db_instance (name, topology, environments) VALUES ('a', 'standalone', ${environments})`,
      '23502'
    )
    await rejected(
      sql`INSERT INTO qpanel.db_instance (engine, topology, environments) VALUES ('redis', 'standalone', ${environments})`,
      '23502'
    )
    await rejected(
      sql`INSERT INTO qpanel.db_instance (engine, name, environments) VALUES ('redis', 'a', ${environments})`,
      '23502'
    )
    await rejected(sql`INSERT INTO qpanel.db_instance (engine, name, topology) VALUES ('redis', 'a', 'standalone')`, '23502')
    await rejected(sql`UPDATE qpanel.db_instance SET environments = NULL WHERE id = ${instance}`, '23502')
    await accepted(sql`UPDATE qpanel.db_instance SET params = '{"authSource": "admin"}' WHERE id = ${instance}`)
  })

  it.each([
    ['one environment', ['development']],
    ['two environments', ['testing', 'production']],
    ['all four environments', ['development', 'testing', 'staging', 'production']],
    ['an order of its own', ['production', 'development']]
  ])('serves %s, written by the app role and read back as a list', async (_label, environments) => {
    const instance = await dbInstance()

    await accepted(
      sql`UPDATE qpanel.db_instance SET environments = ${sql.val(environments)}::text[] WHERE id = ${instance}`,
      app
    )

    expect(
      await one(sql<{ environments: string[] }>`SELECT environments FROM qpanel.db_instance WHERE id = ${instance}`, app)
    ).toEqual({ environments })
  })

  it.each([
    ['an empty list', `'{}'`, 'db_instance_environments_not_empty'],
    ['a name that is none of the four', `ARRAY['prod']`, 'db_instance_environments_known'],
    ['a known name beside an unknown one', `ARRAY['production', 'qa']`, 'db_instance_environments_known'],
    ['a name in capitals', `ARRAY['Production']`, 'db_instance_environments_known'],
    ['an empty name', `ARRAY['']`, 'db_instance_environments_known'],
    ['the same name twice', `ARRAY['testing', 'testing']`, 'db_instance_environments_no_duplicate'],
    [
      'all four and one again',
      `ARRAY['development', 'testing', 'staging', 'production', 'development']`,
      'db_instance_environments_no_duplicate'
    ],
    ['a NULL alone', `ARRAY[NULL]`, 'db_instance_environments_element_not_null'],
    ['a NULL beside a name', `ARRAY['staging', NULL]`, 'db_instance_environments_element_not_null'],
    ['a list of lists', `ARRAY[ARRAY['testing'], ARRAY['staging']]`, 'db_instance_environments_one_dimension']
  ])('refuses %s as the environments, on insert and on update', async (_label, literal, constraint) => {
    const environments = sql`${sql.raw(literal)}::text[]`
    await rejected(
      sql`INSERT INTO qpanel.db_instance (engine, name, topology, environments) VALUES ('redis', 'a', 'standalone', ${environments})`,
      '23514',
      constraint
    )
    const instance = await dbInstance()
    await rejected(sql`UPDATE qpanel.db_instance SET environments = ${environments} WHERE id = ${instance}`, '23514', constraint)
  })

  const node = async (instance: string, center: string, server: string | null = null): Promise<string> =>
    (
      await one(
        sql<{
          id: string
        }>`INSERT INTO qpanel.db_instance_node (id_db_instance, id_datacenter, id_server) VALUES (${instance}, ${center}, ${server}) RETURNING id`
      )
    ).id

  const serverIn = async (center: string): Promise<string> =>
    (await one(sql<{ id: string }>`INSERT INTO qpanel.server (id_datacenter, name) VALUES (${center}, 'db1') RETURNING id`)).id

  it('takes a node that needs both parents, and a server that exists or none', async () => {
    const [instance, center] = [await dbInstance(), await datacenter()]
    const insert = (
      idInstance: RawBuilder<unknown> | string,
      idCenter: RawBuilder<unknown> | string,
      server: RawBuilder<unknown> | null
    ): RawBuilder<unknown> =>
      sql`INSERT INTO qpanel.db_instance_node (id_db_instance, id_datacenter, id_server) VALUES (${idInstance}, ${idCenter}, ${server})`

    await accepted(insert(instance, center, null))
    await accepted(
      sql`INSERT INTO qpanel.db_instance_node (id_db_instance, id_datacenter, id_server) VALUES (${instance}, ${center}, ${await serverIn(center)})`
    )
    await rejected(insert(sql`uuidv7()`, center, null), '23503', 'id_db_instance')
    await rejected(insert(instance, sql`uuidv7()`, null), '23503', 'id_datacenter')
    await rejected(insert(instance, center, sql`uuidv7()`), '23503', 'id_server')
    expect(await one(sql<{ position: number }>`SELECT position FROM qpanel.db_instance_node LIMIT 1`)).toEqual({ position: 0 })
  })

  it('takes addresses with a host, a port from 1 to 65535, both or neither, once per place in the list of a node', async () => {
    const [instance, center] = [await dbInstance(), await datacenter()]
    const id = await node(instance, center)
    const insert = (position: number, host: string | null, port: number | null): RawBuilder<unknown> =>
      sql`INSERT INTO qpanel.db_instance_node_address (id_db_instance_node, position, host, port) VALUES (${id}, ${position}, ${host}, ${port})`

    await accepted(insert(0, null, null))
    await accepted(insert(1, 'db1.example', null))
    await accepted(insert(2, null, 1))
    await accepted(insert(3, '10.0.0.1', 65535))
    for (const port of [0, 65536]) await rejected(insert(4, null, port), '23514', 'db_instance_node_address_port_range')
    await rejected(insert(-1, null, null), '23514', 'db_instance_node_address_position_not_negative')
    await rejected(insert(0, null, null), '23505', 'db_instance_node_address_node_position_unique')
    await rejected(
      sql`INSERT INTO qpanel.db_instance_node_address (id_db_instance_node, position) VALUES (uuidv7(), 0)`,
      '23503',
      'id_db_instance_node'
    )
    await rejected(sql`INSERT INTO qpanel.db_instance_node_address (id_db_instance_node) VALUES (${id})`, '23502')

    await accepted(sql`DELETE FROM qpanel.db_instance_node WHERE id = ${id}`)
    expect(await count('db_instance_node_address')).toBe(0)
  })

  it('keeps a datacenter and a server that a node is on, and lets them go once the node is gone', async () => {
    const [instance, center] = [await dbInstance(), await datacenter()]
    const server = await serverIn(center)
    await node(instance, center, server)

    await rejected(sql`DELETE FROM qpanel.server WHERE id = ${server}`, '23001', 'id_server')

    await accepted(sql`DELETE FROM qpanel.db_instance WHERE id = ${instance}`)
    expect(await count('db_instance_node')).toBe(0)
    await accepted(sql`DELETE FROM qpanel.server WHERE id = ${server}`)
    await accepted(sql`DELETE FROM qpanel.datacenter WHERE id = ${center}`)
  })
})

describe('db_account', () => {
  it('has a secret that is optional, unique, and refuses to be deleted while the account points at it', async () => {
    const instance = await dbInstance()
    const secretId = await secret()
    await dbAccount(instance, secretId, 'root')
    await dbAccount(instance, null, 'no-secret-one')
    await dbAccount(instance, null, 'no-secret-two')

    await rejected(
      sql`INSERT INTO qpanel.db_account (id_db_instance, username, id_secret) VALUES (${instance}, 'other', ${secretId})`,
      '23505',
      'db_account_id_secret_unique'
    )
    await rejected(
      sql`INSERT INTO qpanel.db_account (id_db_instance, username, id_secret) VALUES (${instance}, 'other', uuidv7())`,
      '23503',
      'id_secret'
    )
    await rejected(sql`DELETE FROM qpanel.secret WHERE id = ${secretId}`, '23001', 'id_secret')
  })

  it('deletes its secret when the account is deleted, so no ciphertext is left behind', async () => {
    const instance = await dbInstance()
    const [kept, dropped] = [await secret(), await secret()]
    const account = await dbAccount(instance, dropped, 'root')
    await dbAccount(instance, kept, 'other')
    expect(await count('secret')).toBe(2)

    await accepted(sql`DELETE FROM qpanel.db_account WHERE id = ${account}`)

    expect(await count('secret', sql`id = ${dropped}`)).toBe(0)
    expect(await count('secret', sql`id = ${kept}`)).toBe(1)
  })

  it('deletes the secret when the app role deletes the account, which owns nothing', async () => {
    const instance = await dbInstance()
    const secretId = await secret()
    const account = await dbAccount(instance, secretId)

    await accepted(sql`DELETE FROM qpanel.db_account WHERE id = ${account}`, app)

    expect(await count('secret')).toBe(0)
  })

  it('deletes a secret-less account without touching any secret', async () => {
    const instance = await dbInstance()
    const unrelated = await secret()
    const account = await dbAccount(instance, null)

    await accepted(sql`DELETE FROM qpanel.db_account WHERE id = ${account}`)

    expect(await count('secret', sql`id = ${unrelated}`)).toBe(1)
  })

  it('goes with its instance, and takes its secret along', async () => {
    const instance = await dbInstance()
    await dbAccount(instance, await secret())

    await accepted(sql`DELETE FROM qpanel.db_instance WHERE id = ${instance}`)

    expect(await count('db_account')).toBe(0)
    expect(await count('secret')).toBe(0)
  })

  it('defaults the host pattern to %, the roles to none, and requires an instance and a username', async () => {
    const instance = await dbInstance()
    const account = await dbAccount(instance, null)

    expect(
      await one(
        sql<{ host_pattern: string; roles: string[] }>`SELECT host_pattern, roles FROM qpanel.db_account WHERE id = ${account}`
      )
    ).toEqual({ host_pattern: '%', roles: [] })
    await accepted(
      sql`UPDATE qpanel.db_account SET roles = ARRAY['userAdminAnyDatabase', 'readWriteAnyDatabase'], host_pattern = NULL WHERE id = ${account}`
    )
    await rejected(sql`INSERT INTO qpanel.db_account (id_db_instance) VALUES (${instance})`, '23502')
    await rejected(sql`INSERT INTO qpanel.db_account (username) VALUES ('root')`, '23502')
    await rejected(
      sql`INSERT INTO qpanel.db_account (id_db_instance, username) VALUES (uuidv7(), 'root')`,
      '23503',
      'id_db_instance'
    )
  })
})

describe('app_database, app_database_user and subdomain_app_database', () => {
  it('has a database name that is unique per instance', async () => {
    const [first, second] = [await dbInstance('one'), await dbInstance('two')]
    await appDatabase(first, 'shop')

    await rejected(
      sql`INSERT INTO qpanel.app_database (id_db_instance, name) VALUES (${first}, 'shop')`,
      '23505',
      'app_database_id_db_instance_name_unique'
    )
    await accepted(sql`INSERT INTO qpanel.app_database (id_db_instance, name) VALUES (${second}, 'shop')`)
  })

  it('keeps an instance that still has an app database, and lets it go once they are gone', async () => {
    const instance = await dbInstance()
    const database = await appDatabase(instance)

    await rejected(sql`DELETE FROM qpanel.db_instance WHERE id = ${instance}`, '23001', 'id_db_instance')

    await accepted(sql`DELETE FROM qpanel.app_database WHERE id = ${database}`)
    await accepted(sql`DELETE FROM qpanel.db_instance WHERE id = ${instance}`)
  })

  it('has a username that is unique per database', async () => {
    const instance = await dbInstance()
    const [first, second] = [await appDatabase(instance, 'one'), await appDatabase(instance, 'two')]
    await appDatabaseUser(first, null, 'shop_app')

    await rejected(
      sql`INSERT INTO qpanel.app_database_user (id_app_database, username) VALUES (${first}, 'shop_app')`,
      '23505',
      'app_database_user_id_app_database_username_unique'
    )
    await accepted(sql`INSERT INTO qpanel.app_database_user (id_app_database, username) VALUES (${second}, 'shop_app')`)
  })

  it('has an authentication database that is optional', async () => {
    const database = await appDatabase(await dbInstance())
    await appDatabaseUser(database, null, 'unset')
    await accepted(
      sql`INSERT INTO qpanel.app_database_user (id_app_database, username, auth_database) VALUES (${database}, 'set', 'admin')`
    )

    const stored = (username: string): Promise<{ auth_database: string | null }> =>
      one(sql<{ auth_database: string | null }>`SELECT auth_database FROM qpanel.app_database_user WHERE username = ${username}`)

    expect(await stored('unset')).toEqual({ auth_database: null })
    expect(await stored('set')).toEqual({ auth_database: 'admin' })
  })

  it('has a secret that is optional, unique and restricting, like an account has', async () => {
    const database = await appDatabase(await dbInstance())
    const secretId = await secret()
    await appDatabaseUser(database, secretId, 'one')
    await appDatabaseUser(database, null, 'two')
    await appDatabaseUser(database, null, 'three')

    await rejected(
      sql`INSERT INTO qpanel.app_database_user (id_app_database, username, id_secret) VALUES (${database}, 'four', ${secretId})`,
      '23505',
      'app_database_user_id_secret_unique'
    )
    await rejected(sql`DELETE FROM qpanel.secret WHERE id = ${secretId}`, '23001', 'id_secret')
    expect(
      await one(
        sql<{
          host_pattern: string
          roles: string[]
        }>`SELECT host_pattern, roles FROM qpanel.app_database_user WHERE username = 'two'`
      )
    ).toEqual({ host_pattern: '%', roles: [] })
  })

  it('deletes its secret when the user is deleted, and when its database is', async () => {
    const instance = await dbInstance()
    const [one_, two] = [await appDatabase(instance, 'one'), await appDatabase(instance, 'two')]
    const user = await appDatabaseUser(one_, await secret(), 'direct')
    await appDatabaseUser(two, await secret(), 'cascaded')
    expect(await count('secret')).toBe(2)

    await accepted(sql`DELETE FROM qpanel.app_database_user WHERE id = ${user}`)
    expect(await count('secret')).toBe(1)

    await accepted(sql`DELETE FROM qpanel.app_database WHERE id = ${two}`)
    expect(await count('app_database_user')).toBe(0)
    expect(await count('secret')).toBe(0)
  })

  it('links one database user to several subdomains, once each', async () => {
    const domainId = await domain(await registrar(), await client())
    const [www, api] = [await subdomain(domainId, 'www'), await subdomain(domainId, 'api')]
    const user = await appDatabaseUser(await appDatabase(await dbInstance()), null)
    await accepted(sql`INSERT INTO qpanel.subdomain_app_database (id_subdomain, id_app_database_user) VALUES (${www}, ${user})`)
    await accepted(sql`INSERT INTO qpanel.subdomain_app_database (id_subdomain, id_app_database_user) VALUES (${api}, ${user})`)

    await rejected(
      sql`INSERT INTO qpanel.subdomain_app_database (id_subdomain, id_app_database_user) VALUES (${www}, ${user})`,
      '23505',
      'subdomain_app_database_pkey'
    )
    await rejected(
      sql`INSERT INTO qpanel.subdomain_app_database (id_subdomain, id_app_database_user) VALUES (uuidv7(), ${user})`,
      '23503',
      'id_subdomain'
    )
    await rejected(
      sql`INSERT INTO qpanel.subdomain_app_database (id_subdomain, id_app_database_user) VALUES (${www}, uuidv7())`,
      '23503',
      'id_app_database_user'
    )
    expect(await count('subdomain_app_database')).toBe(2)
  })

  it('drops a link when either end goes, and leaves the other end alone', async () => {
    const domainId = await domain(await registrar(), await client())
    const [www, api] = [await subdomain(domainId, 'www'), await subdomain(domainId, 'api')]
    const database = await appDatabase(await dbInstance())
    const [first, second] = [await appDatabaseUser(database, null, 'first'), await appDatabaseUser(database, null, 'second')]
    for (const [sub, user] of [
      [www, first],
      [api, first],
      [api, second]
    ] as const) {
      await accepted(
        sql`INSERT INTO qpanel.subdomain_app_database (id_subdomain, id_app_database_user) VALUES (${sub}, ${user})`
      )
    }

    await accepted(sql`DELETE FROM qpanel.subdomain WHERE id = ${www}`)
    expect(await count('subdomain_app_database')).toBe(2)

    await accepted(sql`DELETE FROM qpanel.app_database_user WHERE id = ${first}`)
    expect(await count('subdomain_app_database')).toBe(1)
    expect(await count('subdomain', sql`id = ${api}`)).toBe(1)
    expect(await count('app_database_user', sql`id = ${second}`)).toBe(1)
  })
})

describe('secret', () => {
  it('stores ciphertext, its IV, its tag and its wrapped key, all required, and a key version', async () => {
    const insert = (columns: string[]): RawBuilder<unknown> => {
      const present = new Set(columns)
      const bytes = (name: string): Buffer | null => (present.has(name) ? Buffer.from([1]) : null)
      return sql`
        INSERT INTO qpanel.secret (purpose, ciphertext, iv, auth_tag, wrapped_dek, key_version)
        VALUES (${present.has('purpose') ? 'db_account' : null}, ${bytes('ciphertext')}, ${bytes('iv')}, ${bytes('auth_tag')}, ${bytes('wrapped_dek')}, ${present.has('key_version') ? 1 : null})
      `
    }
    const all = ['purpose', 'ciphertext', 'iv', 'auth_tag', 'wrapped_dek', 'key_version']

    await accepted(insert(all))
    for (const missing of all) await rejected(insert(all.filter((column) => column !== missing)), '23502')
  })

  it('has no rotation date until it is rotated', async () => {
    const secretId = await secret()

    expect(await one(sql<{ rotated_at: Date | null }>`SELECT rotated_at FROM qpanel.secret WHERE id = ${secretId}`)).toEqual({
      rotated_at: null
    })
    await accepted(sql`UPDATE qpanel.secret SET rotated_at = now(), key_version = 2 WHERE id = ${secretId}`)
  })

  it('dates its value from the insert, and requires the date: value_changed_at defaults to now() and is never null', async () => {
    const secretId = await secret()

    expect(
      await one(sql<{ same: boolean; recent: boolean }>`
        SELECT value_changed_at = created_at AND value_changed_at = updated_at AS same,
               value_changed_at > now() - interval '1 minute' AND value_changed_at <= now() AS recent
        FROM qpanel.secret WHERE id = ${secretId}
      `)
    ).toEqual({ same: true, recent: true })
    await rejected(sql`UPDATE qpanel.secret SET value_changed_at = NULL WHERE id = ${secretId}`, '23502')
    await rejected(
      sql`
        INSERT INTO qpanel.secret (purpose, ciphertext, iv, auth_tag, wrapped_dek, key_version, value_changed_at)
        VALUES ('db_account', ${Buffer.from([1])}, ${Buffer.from([2])}, ${Buffer.from([3])}, ${Buffer.from([4])}, 1, NULL)
      `,
      '23502'
    )
  })

  it('keeps value_changed_at through every other update, which moves updated_at and only that', async () => {
    const secretId = await secret()
    await accepted(sql`UPDATE qpanel.secret SET value_changed_at = '2025-01-15T10:00:00Z' WHERE id = ${secretId}`)

    await accepted(
      sql`UPDATE qpanel.secret SET rotated_at = now(), key_version = 2, wrapped_dek = ${Buffer.from([9])} WHERE id = ${secretId}`
    )

    expect(
      await one(sql<{ kept: boolean; moved: boolean }>`
        SELECT value_changed_at = '2025-01-15T10:00:00Z'::timestamptz AS kept, updated_at > value_changed_at AS moved
        FROM qpanel.secret WHERE id = ${secretId}
      `)
    ).toEqual({ kept: true, moved: true })
  })

  it('lets the app role insert a secret without naming the date, and read and write it afterwards', async () => {
    const created = await one(
      sql<{ id: string }>`
        INSERT INTO qpanel.secret (purpose, ciphertext, iv, auth_tag, wrapped_dek, key_version)
        VALUES ('db_account', ${Buffer.from([1])}, ${Buffer.from([2])}, ${Buffer.from([3])}, ${Buffer.from([4])}, 1)
        RETURNING id
      `,
      app
    )
    const readDate = async (): Promise<Date> =>
      (await one(sql<{ value_changed_at: Date }>`SELECT value_changed_at FROM qpanel.secret WHERE id = ${created.id}`, app))
        .value_changed_at

    // Compared with the server's clock, which is the one that wrote it.
    expect(
      await one(
        sql<{
          recent: boolean
        }>`SELECT value_changed_at > now() - interval '1 minute' AS recent FROM qpanel.secret WHERE id = ${created.id}`,
        app
      )
    ).toEqual({ recent: true })
    await accepted(sql`UPDATE qpanel.secret SET value_changed_at = '2025-01-15T10:00:00Z' WHERE id = ${created.id}`, app)
    expect(await readDate()).toEqual(new Date('2025-01-15T10:00:00Z'))
  })
})

// Every secret that is created, replaced or removed leaves a row in audit_event, wherever the change comes from (S-24). The service
// that changes a secret does not need to remember: a secret that goes with its owner is removed by a trigger, and no service call
// sees that. The row names the secret and its purpose and never a value.
describe('the audit of secret changes', () => {
  const secretEvents = async (): Promise<
    { action: string; entity_type: string | null; entity_id: string | null; detail: unknown }[]
  > =>
    (
      await sql<{ action: string; entity_type: string | null; entity_id: string | null; detail: unknown }>`
        SELECT action, entity_type, entity_id, detail FROM qpanel.audit_event WHERE action LIKE 'secret\_%' ORDER BY id
      `.execute(db)
    ).rows

  it('writes secret_created, with the id of the secret and its purpose, when a secret is created', async () => {
    const secretId = await secret()

    expect(await secretEvents()).toEqual([
      { action: 'secret_created', entity_type: 'secret', entity_id: secretId, detail: { purpose: 'db_account' } }
    ])
  })

  it('writes nothing of the value, the key or the tag: the detail holds the purpose and no more', async () => {
    await secret()

    const { rows } = await sql<{ text: string }>`SELECT detail::text AS text FROM qpanel.audit_event`.execute(db)

    expect(rows).toEqual([{ text: '{"purpose": "db_account"}' }])
  })

  it('writes secret_replaced when the ciphertext, the IV or the tag changes, one row for each change', async () => {
    const secretId = await secret()

    await accepted(sql`UPDATE qpanel.secret SET ciphertext = ${Buffer.from([9])} WHERE id = ${secretId}`)
    await accepted(sql`UPDATE qpanel.secret SET iv = ${Buffer.from([9])} WHERE id = ${secretId}`)
    await accepted(sql`UPDATE qpanel.secret SET auth_tag = ${Buffer.from([9])} WHERE id = ${secretId}`)

    expect((await secretEvents()).map((event) => event.action)).toEqual([
      'secret_created',
      'secret_replaced',
      'secret_replaced',
      'secret_replaced'
    ])
    expect((await secretEvents()).at(-1)).toEqual({
      action: 'secret_replaced',
      entity_type: 'secret',
      entity_id: secretId,
      detail: { purpose: 'db_account' }
    })
  })

  // `master-key rewrap` changes the wrapped data key, the key version and `rotated_at`, and not the value: it writes its own row.
  it('writes no row for a re-wrap, or for an update that leaves the ciphertext, the IV and the tag as they were', async () => {
    const secretId = await secret()

    await accepted(
      sql`UPDATE qpanel.secret SET wrapped_dek = ${Buffer.from([8])}, key_version = 2, rotated_at = now() WHERE id = ${secretId}`
    )
    await accepted(
      sql`UPDATE qpanel.secret SET ciphertext = ${Buffer.from([1])}, iv = ${Buffer.from([2])}, auth_tag = ${Buffer.from([3])} WHERE id = ${secretId}`
    )
    await accepted(sql`UPDATE qpanel.secret SET purpose = purpose WHERE id = ${secretId}`)

    expect((await secretEvents()).map((event) => event.action)).toEqual(['secret_created'])
  })

  it('writes secret_removed, with the purpose, when a secret is deleted', async () => {
    const secretId = await secret()

    await accepted(sql`DELETE FROM qpanel.secret WHERE id = ${secretId}`)

    expect(await secretEvents()).toEqual([
      { action: 'secret_created', entity_type: 'secret', entity_id: secretId, detail: { purpose: 'db_account' } },
      { action: 'secret_removed', entity_type: 'secret', entity_id: secretId, detail: { purpose: 'db_account' } }
    ])
  })

  it('writes secret_removed for a secret that goes with its owner, and for every one of an owner that cascades from its parent', async () => {
    const instanceId = await dbInstance()
    const first = await secret()
    const second = await secret()

    await accepted(
      sql`INSERT INTO qpanel.db_account (id_db_instance, username, id_secret) VALUES (${instanceId}, 'a', ${first})`
    )
    await accepted(
      sql`INSERT INTO qpanel.db_account (id_db_instance, username, id_secret) VALUES (${instanceId}, 'b', ${second})`
    )
    await accepted(sql`DELETE FROM qpanel.db_instance WHERE id = ${instanceId}`)

    const removed = (await secretEvents()).filter((event) => event.action === 'secret_removed')

    expect(removed.map((event) => event.entity_id).sort()).toEqual([first, second].sort())
    expect(removed.every((event) => (event.detail as { purpose: string }).purpose === 'db_account')).toBe(true)
  })

  it('leaves no address and no user agent: the database does not know the caller', async () => {
    await secret()

    expect(
      await one(sql<{ ip: string | null; user_agent: string | null }>`SELECT ip::text AS ip, user_agent FROM qpanel.audit_event`)
    ).toEqual({ ip: null, user_agent: null })
  })

  it('works for the app role, which may insert into audit_event and nothing else of it', async () => {
    const created = await one(
      sql<{ id: string }>`
        INSERT INTO qpanel.secret (purpose, ciphertext, iv, auth_tag, wrapped_dek, key_version)
        VALUES ('ssh_key.pin', ${Buffer.from([1])}, ${Buffer.from([2])}, ${Buffer.from([3])}, ${Buffer.from([4])}, 1)
        RETURNING id
      `,
      app
    )

    await accepted(sql`UPDATE qpanel.secret SET ciphertext = ${Buffer.from([7])} WHERE id = ${created.id}`, app)
    await accepted(sql`DELETE FROM qpanel.secret WHERE id = ${created.id}`, app)

    expect((await secretEvents()).map((event) => [event.action, event.entity_id, event.detail])).toEqual([
      ['secret_created', created.id, { purpose: 'ssh_key.pin' }],
      ['secret_replaced', created.id, { purpose: 'ssh_key.pin' }],
      ['secret_removed', created.id, { purpose: 'ssh_key.pin' }]
    ])
  })

  it('writes a row for each secret of a statement that changes several', async () => {
    await secret()
    await secret()
    await accepted(sql`UPDATE qpanel.secret SET ciphertext = ${Buffer.from([5])}`)
    await accepted(sql`DELETE FROM qpanel.secret`)

    expect((await secretEvents()).map((event) => event.action)).toEqual([
      'secret_created',
      'secret_created',
      'secret_replaced',
      'secret_replaced',
      'secret_removed',
      'secret_removed'
    ])
  })
})

describe('service_credential', () => {
  const aService = async (name = 'web'): Promise<string> => {
    const domainId = await domain(await registrar(`r ${name}`), await client(`c ${name}`), `${name}.example.com`)
    return id(sql`INSERT INTO qpanel.service (id_subdomain, name) VALUES (${await subdomain(domainId)}, ${name}) RETURNING id`)
  }
  const credential = async (serviceId: string, label = 'panel', secretId?: string): Promise<string> =>
    id(sql`
      INSERT INTO qpanel.service_credential (id_service, kind, label, id_secret)
      VALUES (${serviceId}, 'control_panel', ${label}, ${secretId ?? (await secret())}) RETURNING id
    `)

  it('needs a service that exists, a kind, a label and a secret', async () => {
    const serviceId = await aService()
    const secretId = await secret()
    const insert = (columns: string[]) =>
      sql`
        INSERT INTO qpanel.service_credential (id_service, kind, label, id_secret)
        VALUES (${columns.includes('service') ? serviceId : null}, ${columns.includes('kind') ? 'other' : null},
                ${columns.includes('label') ? 'a' : null}, ${columns.includes('secret') ? secretId : null})
      `
    const all = ['service', 'kind', 'label', 'secret']

    for (const missing of all) await rejected(insert(all.filter((column) => column !== missing)), '23502')
    await rejected(
      sql`INSERT INTO qpanel.service_credential (id_service, kind, label, id_secret) VALUES (${secretId}, 'other', 'a', ${secretId})`,
      '23503',
      'id_service'
    )
    await accepted(insert(all))
    expect(await one(sql<{ url: string | null }>`SELECT url, username, notes FROM qpanel.service_credential`)).toEqual({
      url: null,
      username: null,
      notes: null
    })
  })

  it.each(['control_panel', 'sftp', 'ftp', 'api_key', 'other'])('takes the kind %s', async (kind) => {
    await credential(await aService())

    await accepted(sql`UPDATE qpanel.service_credential SET kind = ${kind}`)
  })

  it('takes no other kind', async () => {
    await credential(await aService())

    await rejected(sql`UPDATE qpanel.service_credential SET kind = 'ssh'`, '22P02')
  })

  it.each([
    'https://panel.example.lan',
    'http://192.0.2.201:8080/admin?next=a@b#top',
    'HTTPS://PANEL.EXAMPLE',
    'sftp://files.example.lan:22/srv/www',
    'ftp://[2001:db8::1]:21',
    'ftps://files.example.lan/a b'
  ])('takes the url %s', async (url) => {
    await credential(await aService())

    await accepted(sql`UPDATE qpanel.service_credential SET url = ${url}`)
  })

  it.each([
    '',
    'panel.example.lan',
    'https://',
    'https:///path',
    'ssh://host',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://root@panel.example.lan',
    'https://root:hunter2@panel.example.lan/',
    'sftp://:hunter2@files.example.lan',
    ' https://panel.example.lan'
  ])('refuses the url %j', async (url) => {
    await credential(await aService())

    await rejected(sql`UPDATE qpanel.service_credential SET url = ${url}`, '23514', 'service_credential_url')
  })

  it('has a label that is unique for its service, and another service may use it', async () => {
    const [first, second] = [await aService('a'), await aService('b')]
    await credential(first, 'panel')

    await rejected(
      sql`INSERT INTO qpanel.service_credential (id_service, kind, label, id_secret) VALUES (${first}, 'ftp', 'panel', ${await secret()})`,
      '23505',
      'service_credential_id_service_label_unique'
    )
    await credential(second, 'panel')
  })

  it('keeps its secret, which no second credential can name', async () => {
    const serviceId = await aService()
    const secretId = await secret()
    await credential(serviceId, 'a', secretId)

    await rejected(
      sql`INSERT INTO qpanel.service_credential (id_service, kind, label, id_secret) VALUES (${serviceId}, 'ftp', 'b', ${secretId})`,
      '23505',
      'service_credential_id_secret_unique'
    )
    await rejected(sql`DELETE FROM qpanel.secret WHERE id = ${secretId}`, '23001', 'id_secret')
    await rejected(sql`UPDATE qpanel.service_credential SET id_secret = uuidv7()`, '23503', 'id_secret')
  })

  it('takes its secret with it when it is deleted, alone or with its service or its domain', async () => {
    const [first, second] = [await aService('a'), await aService('b')]
    const kept = await secret()
    const alone = await credential(first, 'alone')
    await credential(first, 'with the service')
    await credential(second, 'with the domain')

    await accepted(sql`DELETE FROM qpanel.service_credential WHERE id = ${alone}`)
    expect(await count('secret')).toBe(3)
    await accepted(sql`DELETE FROM qpanel.service WHERE id = ${first}`)
    expect(await count('secret')).toBe(2)
    await accepted(sql`DELETE FROM qpanel.domain`)

    expect(await count('service_credential')).toBe(0)
    expect(await count('secret')).toBe(1)
    expect(await count('secret', sql`id = ${kept}`)).toBe(1)
  })

  it('is read and written by the app role', async () => {
    const serviceId = await aService()
    const secretId = await secret()

    await accepted(
      sql`INSERT INTO qpanel.service_credential (id_service, kind, label, id_secret) VALUES (${serviceId}, 'sftp', 'a', ${secretId})`,
      app
    )
    await accepted(sql`UPDATE qpanel.service_credential SET notes = 'x'`, app)
    await accepted(sql`DELETE FROM qpanel.service_credential`, app)

    expect(await count('secret')).toBe(0)
  })
})

describe('domain_reminder', () => {
  const aDomain = async (name = 'example.com'): Promise<string> =>
    domain(await registrar(`r ${name}`), await client(`c ${name}`), name)
  const reminder = (domainId: string, expiresOn = '2027-01-31', daysBefore = 30) =>
    sql`INSERT INTO qpanel.domain_reminder (id_domain, expires_on, days_before) VALUES (${domainId}, ${expiresOn}, ${daysBefore})`

  it('needs a domain that exists, an expiry date and a threshold, and dates the sending itself', async () => {
    const domainId = await aDomain()

    await rejected(sql`INSERT INTO qpanel.domain_reminder (expires_on, days_before) VALUES ('2027-01-31', 30)`, '23502')
    await rejected(sql`INSERT INTO qpanel.domain_reminder (id_domain, days_before) VALUES (${domainId}, 30)`, '23502')
    await rejected(sql`INSERT INTO qpanel.domain_reminder (id_domain, expires_on) VALUES (${domainId}, '2027-01-31')`, '23502')
    await rejected(reminder(await registrar('not a domain')), '23503', 'id_domain')
    await accepted(reminder(domainId))

    expect(
      await one(sql<{ recent: boolean }>`
        SELECT sent_at > now() - interval '1 minute' AND sent_at <= now() AS recent FROM qpanel.domain_reminder
      `)
    ).toEqual({ recent: true })
    await rejected(sql`UPDATE qpanel.domain_reminder SET sent_at = NULL`, '23502')
  })

  it('takes a positive number of days', async () => {
    const domainId = await aDomain()

    await accepted(reminder(domainId, '2027-01-31', 1))
    for (const days of [0, -1]) {
      await rejected(reminder(domainId, '2027-01-31', days), '23514', 'domain_reminder_days_before_positive')
    }
  })

  it('records one mail per domain, expiry date and threshold', async () => {
    const [first, second] = [await aDomain('a.example.com'), await aDomain('b.example.com')]
    await accepted(reminder(first, '2027-01-31', 30))

    await rejected(reminder(first, '2027-01-31', 30), '23505', 'domain_reminder_id_domain_expires_on_days_before_unique')
    await accepted(reminder(first, '2027-01-31', 7))
    await accepted(reminder(first, '2028-01-31', 30))
    await accepted(reminder(second, '2027-01-31', 30))
  })

  it('goes with its domain', async () => {
    const domainId = await aDomain()
    await accepted(reminder(domainId))

    await accepted(sql`DELETE FROM qpanel.domain WHERE id = ${domainId}`)

    expect(await count('domain_reminder')).toBe(0)
  })

  it('is read and written by the app role', async () => {
    const domainId = await aDomain()

    await accepted(reminder(domainId), app)
    await accepted(sql`UPDATE qpanel.domain_reminder SET days_before = 7`, app)
    await accepted(sql`DELETE FROM qpanel.domain_reminder`, app)
  })
})

describe('email_change', () => {
  const DIGEST = 'a'.repeat(64)
  const anAdmin = () => accepted(sql`INSERT INTO qpanel.admin (email, password_hash) VALUES ('admin@example.com', 'hash')`)

  // Every column a request must give, by name, so that one test can leave each out in turn.
  const COLUMNS: Record<string, unknown> = {
    token_digest: DIGEST,
    old_email: 'admin@example.com',
    new_email: 'new@example.com',
    password_changed_at: '2026-12-01T00:00:00Z',
    admin_updated_at: '2026-12-01T00:00:00Z',
    expires_at: '2027-12-01T00:00:00Z'
  }
  const pending = (values: Record<string, unknown> = COLUMNS) =>
    sql`INSERT INTO qpanel.email_change (${sql.join(Object.keys(values).map((column) => sql.ref(column)))})
        VALUES (${sql.join(Object.values(values))})`

  it('needs every column of a request, and fills in the rest itself', async () => {
    await anAdmin()

    for (const left of Object.keys(COLUMNS)) {
      await rejected(pending(Object.fromEntries(Object.entries(COLUMNS).filter(([column]) => column !== left))), '23502')
    }
    await accepted(pending())

    expect(
      await one(sql<{ id_admin: number; stamped: boolean }>`
        SELECT id_admin, created_at <= now() AND updated_at <= now() AS stamped FROM qpanel.email_change
      `)
    ).toEqual({ id_admin: 1, stamped: true })
  })

  it('holds one pending change: a second one fails', async () => {
    await anAdmin()
    await accepted(pending())

    await rejected(pending({ ...COLUMNS, token_digest: 'b'.repeat(64) }), '23505', 'email_change_pkey')
    expect(await count('email_change')).toBe(1)
  })

  it('belongs to the admin that exists, and to no other', async () => {
    await rejected(pending(), '23503', 'id_admin')
    await anAdmin()

    await rejected(pending({ ...COLUMNS, id_admin: 2 }), '23503', 'id_admin')
  })

  it.each([
    ['a token as it is mailed', 'q'.repeat(43)],
    ['one character short', 'a'.repeat(63)],
    ['one character long', 'a'.repeat(65)],
    ['upper-case hex', 'A'.repeat(64)],
    ['a letter that is not hex', `${'a'.repeat(63)}g`],
    ['a digest after other text', `x${DIGEST}`],
    ['nothing', '']
  ])('stores a SHA-256 digest only, not %s', async (_what, digest) => {
    await anAdmin()

    await rejected(pending({ ...COLUMNS, token_digest: digest }), '23514', 'email_change_token_digest_sha256')
  })

  it('goes with its admin', async () => {
    await anAdmin()
    await accepted(pending())

    await accepted(sql`DELETE FROM qpanel.admin`)

    expect(await count('email_change')).toBe(0)
  })

  it('is written, replaced, read and removed by the app role, which cannot truncate it', async () => {
    await anAdmin()

    await accepted(pending(), app)
    await accepted(sql`UPDATE qpanel.email_change SET new_email = 'other@example.com'`, app)
    expect(await one(sql<{ new_email: string }>`SELECT new_email FROM qpanel.email_change`, app)).toEqual({
      new_email: 'other@example.com'
    })
    await rejected(sql`TRUNCATE qpanel.email_change`, '42501', undefined, app)
    await accepted(sql`DELETE FROM qpanel.email_change`, app)
  })
})

describe('iso_image', () => {
  const isoImage = (name: string): Promise<string> => id(sql`INSERT INTO qpanel.iso_image (name) VALUES (${name}) RETURNING id`)

  it('has a name of its own, ignoring case', async () => {
    await isoImage('Debian 13')

    await rejected(sql`INSERT INTO qpanel.iso_image (name) VALUES ('debian 13')`, '23505', 'iso_image_name_unique')
    await rejected(sql`INSERT INTO qpanel.iso_image (image_mime) VALUES (NULL)`, '23502')
  })

  it.each(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'])('takes a %s picture of 128 KB', async (mime) => {
    await accepted(
      sql`INSERT INTO qpanel.iso_image (name, image_mime, image_bytes) VALUES ('Debian', ${mime}, ${Buffer.alloc(131072)})`
    )
  })

  it.each([
    ['another type', 'image/gif', Buffer.from([1]), 'iso_image_image_mime_allowed'],
    ['a picture over 128 KB', 'image/png', Buffer.alloc(131073), 'iso_image_image_size_limit'],
    ['a type with no bytes', 'image/png', null, 'iso_image_image_both_or_none'],
    ['bytes with no type', null, Buffer.from([1]), 'iso_image_image_both_or_none']
  ])('refuses %s', async (_what, mime, bytes, constraint) => {
    await rejected(
      sql`INSERT INTO qpanel.iso_image (name, image_mime, image_bytes) VALUES ('Debian', ${mime}, ${bytes})`,
      '23514',
      constraint
    )
  })

  it('cannot go while a server names it', async () => {
    const isoImageId = await isoImage('Debian 13')
    const serverId = await server(await datacenter())
    await accepted(sql`UPDATE qpanel.server SET id_iso_image = ${isoImageId} WHERE id = ${serverId}`)

    await rejected(sql`DELETE FROM qpanel.iso_image`, '23001', 'id_iso_image')

    await accepted(sql`DELETE FROM qpanel.server`)
    await accepted(sql`DELETE FROM qpanel.iso_image`)
  })
})

describe('the hardware and price of a server', () => {
  const set = (column: string, value: number): RawBuilder<unknown> => sql`UPDATE qpanel.server SET ${sql.ref(column)} = ${value}`

  beforeEach(async () => {
    await server(await datacenter())
  })

  it('keeps the day it renews, with a period or without one, and only a real day', async () => {
    await accepted(sql`UPDATE qpanel.server SET renewal_date = '2028-02-29'`)
    await accepted(sql`UPDATE qpanel.server SET renewal_months = 12`)

    await rejected(sql`UPDATE qpanel.server SET renewal_date = '2027-02-29'`, '22008')
  })

  it.each([1, 2, 4, 6, 12, 24, 36, 48])('is renewed every %i months', async (months) => {
    await accepted(set('renewal_months', months))
  })

  it.each([0, 3, 5, 18, 60])('is not renewed every %i months', async (months) => {
    await rejected(set('renewal_months', months), '23514', 'server_renewal_months_allowed')
  })

  it.each([
    ['cpu_count', 1, 0, 'server_cpu_count_positive'],
    ['ram_gb', 1, 0, 'server_ram_gb_positive'],
    ['monthly_price_cents', 0, -1, 'server_monthly_price_cents_not_negative']
  ])('takes a %s of %i and not of %i', async (column, least, under, constraint) => {
    await accepted(set(column, least))
    await rejected(set(column, under), '23514', constraint)
  })

  it('prices a month in euro unless another currency is said', async () => {
    const currency = sql<{ currency: string }>`SELECT monthly_price_currency AS currency FROM qpanel.server`
    expect(await one(currency)).toEqual({ currency: 'eur' })

    for (const other of ['usd', 'gbp', 'chf']) {
      await accepted(sql`UPDATE qpanel.server SET monthly_price_currency = ${other}`)
      expect(await one(currency)).toEqual({ currency: other })
    }

    await rejected(sql`UPDATE qpanel.server SET monthly_price_currency = 'jpy'`, '22P02')
    await rejected(sql`UPDATE qpanel.server SET monthly_price_currency = NULL`, '23502')
  })

  it('names an ISO image that exists', async () => {
    await rejected(sql`UPDATE qpanel.server SET id_iso_image = uuidv7()`, '23503', 'id_iso_image')
  })
})

describe('server_disk', () => {
  let serverId: string

  beforeEach(async () => {
    serverId = await server(await datacenter())
  })

  const disk = (position: number, sizeGb: number, technology: string, of: string = serverId): RawBuilder<unknown> => sql`
    INSERT INTO qpanel.server_disk (id_server, position, size_gb, technology) VALUES (${of}, ${position}, ${sizeGb}, ${technology})
  `

  it('takes several disks of a server, of each technology', async () => {
    await accepted(disk(0, 1, 'hdd'), app)
    await accepted(disk(1, 1, 'sata'), app)
    await accepted(disk(2, 1, 'nvme'), app)

    expect(await count('server_disk')).toBe(3)
  })

  it('refuses another technology, an empty disk, a position taken or negative, and no server', async () => {
    await accepted(disk(0, 500, 'nvme'))

    await rejected(disk(1, 500, 'ssd'), '22P02')
    await rejected(disk(1, 0, 'nvme'), '23514', 'server_disk_size_gb_positive')
    await rejected(disk(0, 500, 'nvme'), '23505', 'server_disk_id_server_id_raid_group_position_unique')
    await rejected(disk(-1, 500, 'nvme'), '23514', 'server_disk_position_not_negative')
    await rejected(disk(0, 500, 'nvme', '01900000-0000-7000-8000-000000000000'), '23503', 'id_server')
  })

  it('goes with its server', async () => {
    await accepted(disk(0, 500, 'hdd'))

    await accepted(sql`DELETE FROM qpanel.server`)

    expect(await count('server_disk')).toBe(0)
  })
})

describe('gpu and server_gpu', () => {
  let serverId: string
  let gpuId: string

  const gpu = (name: string): Promise<string> => id(sql`INSERT INTO qpanel.gpu (name) VALUES (${name}) RETURNING id`)

  beforeEach(async () => {
    serverId = await server(await datacenter())
    gpuId = await gpu('NVIDIA RTX 4090')
  })

  const fitted = (position: number, quantity: number, of: string = gpuId, on: string = serverId): RawBuilder<unknown> => sql`
    INSERT INTO qpanel.server_gpu (id_server, id_gpu, position, quantity) VALUES (${on}, ${of}, ${position}, ${quantity})
  `

  it('names each model once, ignoring case', async () => {
    await rejected(sql`INSERT INTO qpanel.gpu (name) VALUES ('nvidia rtx 4090')`, '23505', 'gpu_name_unique')
    await rejected(sql`INSERT INTO qpanel.gpu (id) VALUES (uuidv7())`, '23502')
  })

  it('takes several models of a server, each with how many of it', async () => {
    await accepted(fitted(0, 1), app)
    await accepted(fitted(1, 8, await gpu('NVIDIA A100')), app)

    expect(await count('server_gpu')).toBe(2)
  })

  it('refuses a model twice, none of a model, a position taken or negative, no server and no model', async () => {
    const other = await gpu('NVIDIA A100')
    const nothing = '01900000-0000-7000-8000-000000000000'
    await accepted(fitted(0, 2))

    await rejected(fitted(1, 1), '23505', 'server_gpu_id_server_id_gpu_unique')
    await rejected(fitted(1, 0, other), '23514', 'server_gpu_quantity_positive')
    await rejected(fitted(0, 1, other), '23505', 'server_gpu_id_server_position_unique')
    await rejected(fitted(-1, 1, other), '23514', 'server_gpu_position_not_negative')
    await rejected(fitted(1, 1, other, nothing), '23503', 'id_server')
    await rejected(fitted(1, 1, nothing), '23503', 'id_gpu')
  })

  it('keeps a model a server has, and goes with its server', async () => {
    await accepted(fitted(0, 2))

    await rejected(sql`DELETE FROM qpanel.gpu`, '23001', 'id_gpu')

    await accepted(sql`DELETE FROM qpanel.server`)
    expect(await count('server_gpu')).toBe(0)
    await accepted(sql`DELETE FROM qpanel.gpu`, app)
  })
})

describe('the CPU, the disk models and the network cards of a server', () => {
  let serverId: string

  beforeEach(async () => {
    serverId = await server(await datacenter())
  })

  const set = (values: RawBuilder<unknown>): RawBuilder<unknown> => sql`UPDATE qpanel.server SET ${values}`
  const disk = (technology: string, extra: RawBuilder<unknown>): RawBuilder<unknown> => sql`
    INSERT INTO qpanel.server_disk (id_server, position, size_gb, technology, model, nvme_gen, sata_speed_mbps)
    VALUES (${serverId}, 0, 500, ${technology}, ${extra})
  `
  const card = (position: number, ports: number, speed: number, model: string | null = null): RawBuilder<unknown> => sql`
    INSERT INTO qpanel.server_network_card (id_server, position, ports, speed_mbps, model)
    VALUES (${serverId}, ${position}, ${ports}, ${speed}, ${model})
  `

  it('takes a model of a server and of its CPU, 1 to 100 characters', async () => {
    await accepted(set(sql`model = 'PowerEdge R640', cpu_model = 'EPYC 7302'`), app)

    await rejected(set(sql`model = ''`), '23514', 'server_model_length')
    await rejected(set(sql`cpu_model = ${'x'.repeat(101)}`), '23514', 'server_cpu_model_length')
  })

  it('takes a virtual CPU with or without a count, and no core or thread', async () => {
    await accepted(set(sql`cpu_kind = 'virtual'`), app)
    await accepted(set(sql`cpu_kind = 'virtual', cpu_count = 4`), app)

    await rejected(set(sql`cpu_kind = 'virtual', cpu_cores = 4`), '23514', 'server_cpu_cores_physical_only')
    await rejected(set(sql`cpu_kind = NULL, cpu_threads = 8`), '23514', 'server_cpu_cores_physical_only')
  })

  it('takes a physical CPU only with its sockets, cores and threads, each at least 1', async () => {
    await accepted(set(sql`cpu_kind = 'physical', cpu_count = 2, cpu_cores = 16, cpu_threads = 32`), app)

    await rejected(set(sql`cpu_count = NULL`), '23514', 'server_cpu_physical_complete')
    await rejected(set(sql`cpu_cores = NULL`), '23514', 'server_cpu_physical_complete')
    await rejected(set(sql`cpu_threads = NULL`), '23514', 'server_cpu_physical_complete')
    await rejected(set(sql`cpu_cores = 0`), '23514', 'server_cpu_cores_positive')
    await rejected(set(sql`cpu_threads = 0`), '23514', 'server_cpu_threads_positive')
  })

  it('takes a generation on an NVMe disk alone and a link speed on a SATA one alone', async () => {
    await accepted(disk('nvme', sql`'PM9A3', 4, NULL`), app)
    await accepted(sql`DELETE FROM qpanel.server_disk`)
    await accepted(disk('sata', sql`NULL, NULL, 6000`), app)
    await accepted(sql`DELETE FROM qpanel.server_disk`)

    await rejected(disk('hdd', sql`NULL, 4, NULL`), '23514', 'server_disk_nvme_gen_nvme_only')
    await rejected(disk('nvme', sql`NULL, NULL, 6000`), '23514', 'server_disk_sata_speed_sata_only')
    await rejected(disk('nvme', sql`NULL, 0, NULL`), '23514', 'server_disk_nvme_gen_positive')
    await rejected(disk('sata', sql`NULL, NULL, 0`), '23514', 'server_disk_sata_speed_mbps_positive')
    await rejected(disk('hdd', sql`'', NULL, NULL`), '23514', 'server_disk_model_length')
  })

  it('takes the network cards of a server, each with ports of one speed, and drops them with it', async () => {
    await accepted(card(0, 2, 25_000, 'ConnectX-5'), app)
    await accepted(card(1, 4, 1000), app)

    await rejected(card(0, 1, 1000), '23505', 'server_network_card_id_server_position_unique')
    await rejected(card(-1, 1, 1000), '23514', 'server_network_card_position_not_negative')
    await rejected(card(2, 0, 1000), '23514', 'server_network_card_ports_positive')
    await rejected(card(2, 1, 0), '23514', 'server_network_card_speed_mbps_positive')
    await rejected(card(2, 1, 1000, ''), '23514', 'server_network_card_model_length')

    await accepted(sql`DELETE FROM qpanel.server`)
    expect(await count('server_network_card')).toBe(0)
  })
})

describe('server_raid_group', () => {
  let serverId: string

  beforeEach(async () => {
    serverId = await server(await datacenter())
  })

  const insert = (position: number, kind = 'hardware', level = 'raid1', of: string = serverId): RawBuilder<{ id: string }> =>
    sql`INSERT INTO qpanel.server_raid_group (id_server, position, kind, level)
      VALUES (${of}, ${position}, ${kind}, ${level}) RETURNING id`
  const group = (position: number, kind?: string, level?: string): Promise<string> => id(insert(position, kind, level))
  const disk = (position: number, idRaidGroup: string | null, of: string = serverId): RawBuilder<unknown> => sql`
    INSERT INTO qpanel.server_disk (id_server, id_raid_group, position, size_gb, technology)
    VALUES (${of}, ${idRaidGroup}, ${position}, 500, 'nvme')
  `

  it('takes several groups of a server, of each kind and level, beside disks in none', async () => {
    const first = await group(0, 'hardware', 'raid0')

    for (const [index, level] of ['raid1', 'raid5', 'raid6', 'raid10', 'raid50', 'raid60'].entries()) {
      await group(index + 1, 'software', level)
    }

    await accepted(disk(0, first), app)
    await accepted(disk(1, first), app)
    await accepted(disk(0, null), app)

    expect(await count('server_raid_group')).toBe(7)
    expect(await count('server_disk')).toBe(3)
  })

  it('refuses another kind or level, a position taken or negative, and no server', async () => {
    await group(0)

    await rejected(insert(1, 'firmware'), '22P02')
    await rejected(insert(1, 'software', 'raid2'), '22P02')
    await rejected(insert(0), '23505', 'server_raid_group_id_server_position_unique')
    await rejected(insert(-1), '23514', 'server_raid_group_position_not_negative')
    await rejected(insert(0, 'hardware', 'raid1', '01900000-0000-7000-8000-000000000000'), '23503', 'id_server')
  })

  it('counts the position of a disk within its group, and refuses a group that does not exist', async () => {
    const one = await group(0)
    const two = await group(1)
    await accepted(disk(0, one))
    await accepted(disk(0, two))
    await accepted(disk(0, null))

    await rejected(disk(0, one), '23505', 'server_disk_id_server_id_raid_group_position_unique')
    await rejected(disk(0, null), '23505', 'server_disk_id_server_id_raid_group_position_unique')
    await rejected(disk(1, '01900000-0000-7000-8000-000000000000'), '23503', 'id_raid_group')
  })

  it('takes its disks when it goes, and goes with its server', async () => {
    await accepted(disk(0, await group(0)))
    await accepted(disk(0, null))

    await accepted(sql`DELETE FROM qpanel.server_raid_group`, app)
    expect(await count('server_disk')).toBe(1)

    await group(0)
    await accepted(sql`DELETE FROM qpanel.server`)
    expect(await count('server_raid_group')).toBe(0)
  })
})

describe('server_reverse_dns', () => {
  let serverId: string

  beforeEach(async () => {
    serverId = await server(await datacenter())
  })

  const named = (address: string, name: string, on: string = serverId): RawBuilder<unknown> => sql`
    INSERT INTO qpanel.server_reverse_dns (id_server, address, name) VALUES (${on}, ${address}, ${name})
  `

  it('takes a name for each address, a single host or a network, and one name for several', async () => {
    await accepted(named('203.0.113.5', 'web1.example.com'), app)
    await accepted(named('2001:db8::/64', 'web1.example.com'), app)
    await accepted(named('2001:db8::1', 'web1.example.com'), app)

    expect(await count('server_reverse_dns')).toBe(3)
  })

  it('refuses a second name for an address however it is written, an empty or too long name, no address and no server', async () => {
    const nothing = '01900000-0000-7000-8000-000000000000'
    await accepted(named('2001:db8::1', 'web1.example.com'))

    await rejected(named('2001:0DB8:0000::0001', 'web2.example.com'), '23505', 'server_reverse_dns_id_server_address_unique')
    await rejected(named('203.0.113.5', ''), '23514', 'server_reverse_dns_name_length')
    await rejected(named('203.0.113.5', 'a'.repeat(254)), '23514', 'server_reverse_dns_name_length')
    await rejected(named('localhost', 'web1.example.com'), '22P02')
    await rejected(named('203.0.113.5', 'web1.example.com', nothing), '23503', 'id_server')
  })

  it('drops the name of an address that leaves the public lists, and keeps the others', async () => {
    await accepted(sql`UPDATE qpanel.server SET public_ipv4 = '{203.0.113.5}', public_ipv6 = '{2001:db8::/64}'`, app)
    await accepted(named('203.0.113.5', 'web1.example.com'))
    await accepted(named('2001:db8::/64', 'web1.example.com'))

    await accepted(sql`UPDATE qpanel.server SET public_ipv4 = '{203.0.113.6}'`, app)

    expect(await one(sql<{ address: string }>`SELECT address::text FROM qpanel.server_reverse_dns`)).toEqual({
      address: '2001:db8::/64'
    })
    expect(await count('server_reverse_dns')).toBe(1)
  })

  it('goes with its server', async () => {
    await accepted(named('203.0.113.5', 'web1.example.com'))
    await accepted(sql`DELETE FROM qpanel.server`)

    expect(await count('server_reverse_dns')).toBe(0)
  })
})

describe('the GEO Region of a datacenter', () => {
  const insert = (values: {
    name: string
    region?: string
    geo_region?: string
    latitude?: number | string
    longitude?: number | string
  }): RawBuilder<unknown> =>
    sql`INSERT INTO qpanel.datacenter (${sql.join(Object.keys(values).map((column) => sql.ref(column)))})
      VALUES (${sql.join(Object.values(values))})`
  const geo = { geo_region: 'Falkenstein, Saxony, Germany', latitude: 50.4779, longitude: 12.3713 }

  it('takes a region, a GEO Region or both, and refuses neither', async () => {
    await accepted(insert({ name: 'text', region: 'fsn1' }))
    await accepted(insert({ name: 'map', ...geo }))
    await accepted(insert({ name: 'both', region: 'fsn1', ...geo }))
    await rejected(insert({ name: 'neither' }), '23514', 'datacenter_region_required')
  })

  it('refuses a change that would leave a datacenter with neither', async () => {
    await accepted(insert({ name: 'text', region: 'fsn1' }))

    await rejected(sql`UPDATE qpanel.datacenter SET region = NULL`, '23514', 'datacenter_region_required')
  })

  it.each(['geo_region', 'latitude', 'longitude'] as const)(
    'wants the name and both coordinates: without %s',
    async (column) => {
      const partial = Object.fromEntries(Object.entries(geo).filter(([key]) => key !== column))

      await rejected(insert({ name: 'partial', region: 'fsn1', ...partial }), '23514', 'datacenter_geo_complete')
    }
  )

  it.each([
    ['latitude', -90, 90, 'datacenter_latitude_range'],
    ['longitude', -180, 180, 'datacenter_longitude_range']
  ] as const)('keeps the %s on the globe', async (column, lowest, highest, constraint) => {
    await accepted(insert({ name: 'lowest', ...geo, [column]: lowest }))
    await accepted(insert({ name: 'highest', ...geo, [column]: highest }))
    await rejected(insert({ name: 'below', ...geo, [column]: lowest - 0.001 }), '23514', constraint)
    await rejected(insert({ name: 'above', ...geo, [column]: highest + 0.001 }), '23514', constraint)
    await rejected(insert({ name: 'not a number', ...geo, [column]: 'NaN' }), '23514', constraint)
  })
})

describe('datacenter_map_view', () => {
  const save = (latitude: number, longitude: number, zoom: number, idAdmin = 1): RawBuilder<unknown> =>
    sql`INSERT INTO qpanel.datacenter_map_view (id_admin, latitude, longitude, zoom)
      VALUES (${idAdmin}, ${latitude}, ${longitude}, ${zoom})`
  const admin = (): Promise<void> =>
    accepted(sql`INSERT INTO qpanel.admin (email, password_hash) VALUES ('admin@example.com', 'hash')`)

  it('holds one row per admin, stamped, and goes with its admin', async () => {
    await admin()
    await accepted(save(50.4779, 12.3713, 6))

    expect(
      await one(sql<{ stamped: boolean }>`
        SELECT created_at <= now() AND updated_at <= now() AS stamped FROM qpanel.datacenter_map_view
      `)
    ).toEqual({ stamped: true })
    await rejected(save(0, 0, 1), '23505', 'datacenter_map_view_pkey')

    await accepted(sql`DELETE FROM qpanel.admin`)
    expect(await count('datacenter_map_view')).toBe(0)
  })

  it('belongs to an admin that exists', async () => {
    await rejected(save(0, 0, 1), '23503', 'id_admin')
  })

  it.each([
    [90.001, 0, 1, 'datacenter_map_view_latitude_range'],
    [-90.001, 0, 1, 'datacenter_map_view_latitude_range'],
    [0, 180.001, 1, 'datacenter_map_view_longitude_range'],
    [0, -180.001, 1, 'datacenter_map_view_longitude_range'],
    [0, 0, -1, 'datacenter_map_view_zoom_range'],
    [0, 0, 20, 'datacenter_map_view_zoom_range']
  ])('refuses a view off the map: %s, %s at zoom %s', async (latitude, longitude, zoom, constraint) => {
    await admin()

    await rejected(save(latitude, longitude, zoom), '23514', constraint)
  })

  it('takes the ends of the map', async () => {
    await admin()
    await accepted(save(-90, -180, 0))
    await accepted(sql`UPDATE qpanel.datacenter_map_view SET latitude = 90, longitude = 180, zoom = 19`)
  })

  it('is read and written by the app role, which cannot truncate it', async () => {
    await admin()

    await accepted(save(1, 2, 3), app)
    await accepted(sql`UPDATE qpanel.datacenter_map_view SET zoom = 4`, app)
    expect(await one(sql<{ zoom: number }>`SELECT zoom FROM qpanel.datacenter_map_view`, app)).toEqual({ zoom: 4 })
    await rejected(sql`TRUNCATE qpanel.datacenter_map_view`, '42501', undefined, app)
    await accepted(sql`DELETE FROM qpanel.datacenter_map_view`, app)
  })
})

describe('datacenter_detail_map_view', () => {
  const save = (idDatacenter: string, latitude = 1, longitude = 2, zoom = 3): RawBuilder<unknown> =>
    sql`INSERT INTO qpanel.datacenter_detail_map_view (id_datacenter, latitude, longitude, zoom)
      VALUES (${idDatacenter}, ${latitude}, ${longitude}, ${zoom})`
  const placed = (name = 'Hetzner FSN1'): Promise<string> =>
    id(sql`
      INSERT INTO qpanel.datacenter (name, geo_region, latitude, longitude)
      VALUES (${name}, 'Falkenstein, Germany', 50.5, 12.4) RETURNING id
    `)
  const views = (): Promise<number> => count('datacenter_detail_map_view')

  it('holds one row per datacenter, stamped, and goes with its datacenter', async () => {
    const first = await placed()
    await accepted(save(first))
    await accepted(save(await placed('Aruba IT1')))

    expect(
      await one(sql<{ stamped: boolean }>`
        SELECT bool_and(created_at <= now() AND updated_at <= now()) AS stamped FROM qpanel.datacenter_detail_map_view
      `)
    ).toEqual({ stamped: true })
    await rejected(save(first), '23505', 'datacenter_detail_map_view_pkey')

    await accepted(sql`DELETE FROM qpanel.datacenter WHERE id = ${first}`)
    expect(await views()).toBe(1)
  })

  it('belongs to a datacenter that exists', async () => {
    await rejected(save('00000000-0000-7000-8000-000000000000'), '23503', 'id_datacenter')
  })

  it.each([
    [90.001, 0, 1, 'datacenter_detail_map_view_latitude_range'],
    [-90.001, 0, 1, 'datacenter_detail_map_view_latitude_range'],
    [0, 180.001, 1, 'datacenter_detail_map_view_longitude_range'],
    [0, -180.001, 1, 'datacenter_detail_map_view_longitude_range'],
    [0, 0, -1, 'datacenter_detail_map_view_zoom_range'],
    [0, 0, 20, 'datacenter_detail_map_view_zoom_range']
  ])('refuses a view off the map: %s, %s at zoom %s', async (latitude, longitude, zoom, constraint) => {
    await rejected(save(await placed(), latitude, longitude, zoom), '23514', constraint)
  })

  it('takes the ends of the map', async () => {
    await accepted(save(await placed(), -90, -180, 0))
    await accepted(sql`UPDATE qpanel.datacenter_detail_map_view SET latitude = 90, longitude = 180, zoom = 19`)
  })

  it.each([
    ['its latitude changes', sql`latitude = 51`, 0],
    ['its longitude changes', sql`longitude = 13`, 0],
    ['its place is taken away', sql`geo_region = NULL, latitude = NULL, longitude = NULL, region = 'rack 1'`, 0],
    ['the same place is saved again', sql`latitude = 50.5, longitude = 12.4`, 1],
    ['another field changes', sql`notes = 'moved racks'`, 1]
  ])('is forgotten with the place it was of, when %s', async (_case, change, left) => {
    const idDatacenter = await placed()
    await accepted(save(idDatacenter))

    await accepted(sql`UPDATE qpanel.datacenter SET ${change} WHERE id = ${idDatacenter}`, app)

    expect(await views()).toBe(left)
  })

  it('keeps the view of every other datacenter', async () => {
    const moved = await placed()
    await accepted(save(moved))
    await accepted(save(await placed('Aruba IT1')))

    await accepted(sql`UPDATE qpanel.datacenter SET latitude = 0 WHERE id = ${moved}`)

    expect(await views()).toBe(1)
  })

  it('is read and written by the app role, which cannot truncate it', async () => {
    await accepted(save(await placed()), app)
    await accepted(sql`UPDATE qpanel.datacenter_detail_map_view SET zoom = 4`, app)
    await rejected(sql`TRUNCATE qpanel.datacenter_detail_map_view`, '42501', undefined, app)
    await accepted(sql`DELETE FROM qpanel.datacenter_detail_map_view`, app)
  })
})

describe('page_note', () => {
  const note = (page: string, body = 'call back'): RawBuilder<unknown> =>
    sql`INSERT INTO qpanel.page_note (page, body) VALUES (${page}, ${body})`

  it('holds one stamped note per page', async () => {
    await accepted(note('/clients'))
    await accepted(note('/domains'))

    expect(
      await one(sql<{ stamped: boolean }>`
        SELECT bool_and(created_at <= now() AND updated_at <= now()) AS stamped FROM qpanel.page_note
      `)
    ).toEqual({ stamped: true })
    await rejected(note('/clients'), '23505', 'page_note_pkey')
  })

  it('names its page by a path', async () => {
    await rejected(note('clients'), '23514', 'page_note_page_path')
    await accepted(note('/'))
  })

  it('is never empty', async () => {
    await rejected(note('/', ''), '23514', 'page_note_body_not_empty')
  })

  it('is read and written by the app role, which cannot truncate it', async () => {
    await accepted(note('/audit'), app)
    await accepted(sql`UPDATE qpanel.page_note SET body = 'done'`, app)
    await rejected(sql`TRUNCATE qpanel.page_note`, '42501', undefined, app)
    await accepted(sql`DELETE FROM qpanel.page_note`, app)
  })
})

describe('datacenter_provider', () => {
  const provider = (name: string, secretId: string | null = null): Promise<string> =>
    id(sql`INSERT INTO qpanel.datacenter_provider (name, id_secret) VALUES (${name}, ${secretId}) RETURNING id`)

  it('needs a name of its own, ignoring case, and nothing else', async () => {
    await provider('Hetzner')

    await rejected(
      sql`INSERT INTO qpanel.datacenter_provider (name) VALUES ('HETZNER')`,
      '23505',
      'datacenter_provider_name_unique'
    )
    await rejected(sql`INSERT INTO qpanel.datacenter_provider (username) VALUES ('ada')`, '23502')
    expect(
      await one(sql<{ website_url: string | null }>`SELECT website_url, username, id_secret FROM qpanel.datacenter_provider`)
    ).toEqual({ website_url: null, username: null, id_secret: null })
  })

  it.each(['https://provider.example', 'http://provider.example/path?q=1#top', 'HTTPS://PROVIDER.EXAMPLE'])(
    'accepts %s as the website',
    async (url) => {
      await accepted(sql`INSERT INTO qpanel.datacenter_provider (name, website_url) VALUES ('Site', ${url})`)
    }
  )

  it.each(['javascript:alert(1)', 'data:text/html,x', 'ftp://provider.example', 'provider.example', 'https://', ''])(
    'refuses %j as the website',
    async (url) => {
      await rejected(
        sql`INSERT INTO qpanel.datacenter_provider (name, website_url) VALUES ('Site', ${url})`,
        '23514',
        'datacenter_provider_website_url_scheme'
      )
    }
  )

  it('keeps its secret, which no second provider can name', async () => {
    const secretId = await secret()
    await provider('a', secretId)

    await rejected(
      sql`INSERT INTO qpanel.datacenter_provider (name, id_secret) VALUES ('b', ${secretId})`,
      '23505',
      'datacenter_provider_id_secret_unique'
    )
    await rejected(sql`DELETE FROM qpanel.secret WHERE id = ${secretId}`, '23001', 'id_secret')
    await rejected(sql`UPDATE qpanel.datacenter_provider SET id_secret = uuidv7()`, '23503', 'id_secret')
  })

  it('takes its secret with it when it is deleted, and only its own', async () => {
    const kept = await secret()
    await provider('with', await secret())
    await provider('without')

    await accepted(sql`DELETE FROM qpanel.datacenter_provider`)

    expect(await count('secret')).toBe(1)
    expect(await count('secret', sql`id = ${kept}`)).toBe(1)
  })

  it('is named by a datacenter or not at all, and cannot go while one names it', async () => {
    const providerId = await provider('Hetzner')
    const datacenterId = await datacenter()

    await rejected(sql`UPDATE qpanel.datacenter SET id_datacenter_provider = uuidv7()`, '23503', 'id_datacenter_provider')
    await accepted(sql`UPDATE qpanel.datacenter SET id_datacenter_provider = ${providerId} WHERE id = ${datacenterId}`)
    await rejected(sql`DELETE FROM qpanel.datacenter_provider`, '23001', 'id_datacenter_provider')

    await accepted(sql`UPDATE qpanel.datacenter SET id_datacenter_provider = NULL`)
    await accepted(sql`DELETE FROM qpanel.datacenter_provider`)
  })

  it('is read and written by the app role, which cannot truncate it', async () => {
    const secretId = await secret()

    await accepted(sql`INSERT INTO qpanel.datacenter_provider (name, id_secret) VALUES ('a', ${secretId})`, app)
    await accepted(sql`UPDATE qpanel.datacenter_provider SET username = 'ada'`, app)
    await rejected(sql`TRUNCATE qpanel.datacenter_provider`, '42501', undefined, app)
    await accepted(sql`DELETE FROM qpanel.datacenter_provider`, app)

    expect(await count('secret')).toBe(0)
  })
})

describe('the logo and the colour of a datacenter provider', () => {
  const insert = (column: string, value: unknown): RawBuilder<unknown> =>
    sql`INSERT INTO qpanel.datacenter_provider (name, ${sql.ref(column)}) VALUES ('a', ${value})`

  it.each(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'])('takes a %s logo of 128 KB', async (mime) => {
    await accepted(
      sql`INSERT INTO qpanel.datacenter_provider (name, logo_mime, logo_bytes) VALUES ('a', ${mime}, ${Buffer.alloc(131072)})`
    )
  })

  it.each([
    ['another type', 'image/gif', Buffer.from([1]), 'datacenter_provider_logo_mime_allowed'],
    ['a logo over 128 KB', 'image/png', Buffer.alloc(131073), 'datacenter_provider_logo_size_limit'],
    ['a type with no bytes', 'image/png', null, 'datacenter_provider_logo_both_or_none'],
    ['bytes with no type', null, Buffer.from([1]), 'datacenter_provider_logo_both_or_none']
  ])('refuses %s', async (_what, mime, bytes, constraint) => {
    await rejected(
      sql`INSERT INTO qpanel.datacenter_provider (name, logo_mime, logo_bytes) VALUES ('a', ${mime}, ${bytes})`,
      '23514',
      constraint
    )
  })

  it.each(['#000000', '#ffffff', '#1a2b3c'])('takes the colour %s', async (color) => {
    await accepted(insert('color', color))
  })

  it.each(['#FFFFFF', '#fff', '000000', '#0000000', 'red', '#00000g', '#000000\n', ''])(
    'refuses %j as a colour',
    async (color) => {
      await rejected(insert('color', color), '23514', 'datacenter_provider_color_hex')
    }
  )
})
