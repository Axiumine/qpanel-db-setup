import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import type { Migrator } from 'kysely/migration'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createMigrator } from '../../src/migrator.mts'
import { describeSchema, openMigratorDatabase, resetTestDatabase, revertAll, succeeds } from '../support/db.mts'

// What describeSchema reports with no migration applied: Kysely's two bookkeeping tables, which it creates
// before the first migration and to which bootstrap.sql's default privileges give the app role its four.
const NOTHING_APPLIED = [
  'app role on kysely_migration: DELETE, INSERT, SELECT, UPDATE',
  'app role on kysely_migration_lock: DELETE, INSERT, SELECT, UPDATE'
]

let db: Kysely<unknown>
let migrator: Migrator

beforeAll(async () => {
  db = openMigratorDatabase()
  migrator = createMigrator(db)
  await resetTestDatabase(db)
})

afterAll(async () => {
  await db.destroy()
})

describe('the migrations, one at a time, against a real PostgreSQL', () => {
  it('each one changes the schema going up, and going down restores exactly what was there before', async () => {
    const names = (await migrator.getMigrations()).map((migration) => migration.name)
    expect(names.length).toBeGreaterThan(0)

    const before = await describeSchema(db)
    expect(before).toEqual(NOTHING_APPLIED)

    const states = [before]
    for (const name of names) {
      await succeeds(migrator.migrateTo(name))
      states.push(await describeSchema(db))
    }

    // Going up changed something at every step, so none of them is an empty migration.
    for (let step = 1; step < states.length; step += 1) {
      expect(states[step], `${names[step - 1] ?? ''} left the schema as it was`).not.toEqual(states[step - 1])
    }

    // Going down, one migration at a time, restores the state that preceded it.
    for (let step = names.length - 1; step >= 0; step -= 1) {
      await succeeds(migrator.migrateDown())
      expect(await describeSchema(db), `reverting ${names[step] ?? ''}`).toEqual(states[step])
    }
  })

  it('applies every migration, reverts every one, and applies them again to the same schema', async () => {
    await succeeds(migrator.migrateToLatest())
    const first = await describeSchema(db)

    await revertAll(migrator)
    expect(await describeSchema(db)).toEqual(NOTHING_APPLIED)

    await succeeds(migrator.migrateToLatest())
    expect(await describeSchema(db)).toEqual(first)
  })

  it('has nothing left to apply, and nothing to revert once everything is reverted', async () => {
    const latest = await migrator.migrateToLatest()
    expect(latest.error).toBeUndefined()
    expect(latest.results).toEqual([])

    await revertAll(migrator)
    const down = await migrator.migrateDown()
    expect(down.error).toBeUndefined()
    expect(down.results).toEqual([])

    await succeeds(migrator.migrateToLatest())
  })

  it('billing-fields carries the rows that exist: a domain keeps its price, becomes annual with 30 days, and goes back', async () => {
    const before = '20261127001700-create-subdomain-app-database'
    await succeeds(migrator.migrateTo(before))
    const { rows: registrars } = await sql<{
      id: string
    }>`INSERT INTO qpanel.registrar (name) VALUES ('Registrar') RETURNING id`.execute(db)
    const { rows: clients } = await sql<{
      id: string
    }>`INSERT INTO qpanel.client (legal_name) VALUES ('Acme') RETURNING id`.execute(db)
    const [registrarId, clientId] = [registrars[0]?.id, clients[0]?.id]
    await sql`
      INSERT INTO qpanel.domain (name, id_registrar, id_client, expires_on, annual_fee_cents, currency)
      VALUES ('example.com', ${registrarId}, ${clientId}, '2027-01-31', 1500, 'USD')
    `.execute(db)
    const { rows: subdomains } = await sql<{ id: string }>`
      INSERT INTO qpanel.subdomain (id_domain, label) SELECT id, 'www' FROM qpanel.domain RETURNING id
    `.execute(db)
    await sql`INSERT INTO qpanel.service (id_subdomain, name) VALUES (${subdomains[0]?.id}, 'web')`.execute(db)

    await succeeds(migrator.migrateToLatest())
    expect((await sql`SELECT price_cents, invoice_frequency, payment_terms_days FROM qpanel.domain`.execute(db)).rows).toEqual([
      { price_cents: 1500, invoice_frequency: 'annual', payment_terms_days: 30 }
    ])
    expect((await sql`SELECT price_cents, invoice_frequency, payment_terms_days FROM qpanel.service`.execute(db)).rows).toEqual([
      { price_cents: null, invoice_frequency: null, payment_terms_days: null }
    ])

    // Going back keeps the price under its old name; EUR is what the only currency was, whatever the column held. Later
    // migrations are reverted on the way: this one is not the last any more.
    await succeeds(migrator.migrateTo(before))
    expect((await sql`SELECT annual_fee_cents, currency FROM qpanel.domain`.execute(db)).rows).toEqual([
      { annual_fee_cents: 1500, currency: 'EUR' }
    ])

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('svg-logos going down drops the SVG logos and leaves the others', async () => {
    await succeeds(migrator.migrateTo('20261227030000-svg-logos'))
    const logo = Buffer.from([1])
    await sql`
      INSERT INTO qpanel.registrar (name, icon_mime, icon_bytes)
      VALUES ('Vector', 'image/svg+xml', ${logo}), ('Raster', 'image/png', ${logo})
    `.execute(db)
    await sql`INSERT INTO qpanel.iso_image (name, image_mime, image_bytes) VALUES ('Vector', 'image/svg+xml', ${logo})`.execute(
      db
    )
    await sql`
      INSERT INTO qpanel.datacenter_provider (name, logo_mime, logo_bytes) VALUES ('Vector', 'image/svg+xml', ${logo})
    `.execute(db)

    await succeeds(migrator.migrateTo('20261227020000-app-database-user-auth-database'))
    expect((await sql`SELECT name, icon_mime, icon_bytes FROM qpanel.registrar ORDER BY name`.execute(db)).rows).toEqual([
      { name: 'Raster', icon_mime: 'image/png', icon_bytes: logo },
      { name: 'Vector', icon_mime: null, icon_bytes: null }
    ])
    expect((await sql`SELECT image_mime, image_bytes FROM qpanel.iso_image`.execute(db)).rows).toEqual([
      { image_mime: null, image_bytes: null }
    ])
    expect((await sql`SELECT logo_mime, logo_bytes FROM qpanel.datacenter_provider`.execute(db)).rows).toEqual([
      { logo_mime: null, logo_bytes: null }
    ])

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('secret-value-changed-at dates the secrets that exist by their last update, leaves updated_at alone and keeps the trigger armed', async () => {
    await succeeds(migrator.migrateTo('20261127001800-billing-fields'))
    await sql`
      INSERT INTO qpanel.secret (purpose, ciphertext, iv, auth_tag, wrapped_dek, key_version, created_at, updated_at)
      VALUES ('db_account.password', ${Buffer.from([1])}, ${Buffer.from([2])}, ${Buffer.from([3])}, ${Buffer.from([4])}, 1,
              '2025-01-10T08:00:00Z', '2025-03-05T09:30:00Z'),
             ('app_database_user.password', ${Buffer.from([5])}, ${Buffer.from([6])}, ${Buffer.from([7])}, ${Buffer.from([8])}, 2,
              '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z')
    `.execute(db)
    const dates = async (): Promise<{ created: string; updated: string; value: string | null }[]> =>
      (
        await sql<{ created: Date; updated: Date; value: Date | null }>`
          SELECT created_at AS created, updated_at AS updated, value_changed_at AS value FROM qpanel.secret ORDER BY created_at
        `.execute(db)
      ).rows.map((row) => ({
        created: row.created.toISOString(),
        updated: row.updated.toISOString(),
        value: row.value?.toISOString() ?? null
      }))

    await succeeds(migrator.migrateTo('20261128000000-secret-value-changed-at'))
    expect(await dates()).toEqual([
      { created: '2025-01-10T08:00:00.000Z', updated: '2025-03-05T09:30:00.000Z', value: '2025-03-05T09:30:00.000Z' },
      { created: '2025-02-01T00:00:00.000Z', updated: '2025-02-01T00:00:00.000Z', value: '2025-02-01T00:00:00.000Z' }
    ])

    // The trigger is on again (tgenabled 'O' is "fires on origin"), and it still moves updated_at, and only that.
    const trigger = await sql<{ tgenabled: string }>`
      SELECT tgenabled FROM pg_trigger WHERE tgrelid = 'qpanel.secret'::regclass AND tgname = 'secret_set_updated_at'
    `.execute(db)
    expect(trigger.rows).toEqual([{ tgenabled: 'O' }])
    await sql`UPDATE qpanel.secret SET rotated_at = now() WHERE key_version = 1`.execute(db)
    const [touched, untouched] = await dates()
    expect(touched?.value).toBe('2025-03-05T09:30:00.000Z')
    expect(new Date(touched?.updated ?? 0).getTime()).toBeGreaterThan(new Date('2026-01-01T00:00:00Z').getTime())
    expect(untouched).toEqual({
      created: '2025-02-01T00:00:00.000Z',
      updated: '2025-02-01T00:00:00.000Z',
      value: '2025-02-01T00:00:00.000Z'
    })

    // Going back drops the column and nothing else: both rows stay, with the dates they had.
    await succeeds(migrator.migrateDown())
    const columns = await sql<{ column_name: string }>`
      SELECT column_name FROM information_schema.columns WHERE table_schema = 'qpanel' AND table_name = 'secret' AND column_name = 'value_changed_at'
    `.execute(db)
    expect(columns.rows).toEqual([])
    const kept = await sql<{ n: string }>`SELECT count(*) AS n FROM qpanel.secret`.execute(db)
    expect(kept.rows).toEqual([{ n: '2' }])

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('db-instance-environments turns a shared instance into all four, keeps the others and leaves updated_at alone, both ways', async () => {
    await succeeds(migrator.migrateTo('20261128000000-secret-value-changed-at'))
    await sql`
      INSERT INTO qpanel.db_instance (engine, name, topology, environment, updated_at)
      VALUES ('postgres', 'a-shared', 'standalone', NULL, '2025-01-10T08:00:00Z'),
             ('postgres', 'b-development', 'standalone', 'development', '2025-02-01T00:00:00Z'),
             ('postgres', 'c-testing', 'standalone', 'testing', '2025-03-05T09:30:00Z'),
             ('postgres', 'd-staging', 'standalone', 'staging', '2025-04-01T00:00:00Z'),
             ('postgres', 'e-production', 'standalone', 'production', '2025-05-01T00:00:00Z')
    `.execute(db)
    const all = ['development', 'testing', 'staging', 'production']
    const instances = async (column: 'environment' | 'environments'): Promise<[string, unknown, string][]> =>
      (
        await sql<{ name: string; value: unknown; updated: Date }>`
          SELECT name, ${sql.ref(column)} AS value, updated_at AS updated FROM qpanel.db_instance ORDER BY name
        `.execute(db)
      ).rows.map((row) => [row.name, row.value, row.updated.toISOString()])

    await succeeds(migrator.migrateTo('20261130000000-db-instance-environments'))
    expect(await instances('environments')).toEqual([
      ['a-shared', all, '2025-01-10T08:00:00.000Z'],
      ['b-development', ['development'], '2025-02-01T00:00:00.000Z'],
      ['c-testing', ['testing'], '2025-03-05T09:30:00.000Z'],
      ['d-staging', ['staging'], '2025-04-01T00:00:00.000Z'],
      ['e-production', ['production'], '2025-05-01T00:00:00.000Z']
    ])

    // The trigger still moves updated_at on a real change. Two instances now serve what the old column cannot say.
    await sql`UPDATE qpanel.db_instance SET environments = ARRAY['testing', 'staging'] WHERE name = 'c-testing'`.execute(db)
    await sql`UPDATE qpanel.db_instance SET environments = ARRAY['testing'] WHERE name = 'd-staging'`.execute(db)
    const changed = await instances('environments')
    expect(new Date(changed[2]?.[2] ?? 0).getTime()).toBeGreaterThan(new Date('2026-01-01T00:00:00Z').getTime())

    // Going back: one environment is kept, several (all four included) are shared, and no date moves.
    await succeeds(migrator.migrateDown())
    expect(await instances('environment')).toEqual([
      ['a-shared', null, '2025-01-10T08:00:00.000Z'],
      ['b-development', 'development', '2025-02-01T00:00:00.000Z'],
      ['c-testing', null, changed[2]?.[2]],
      ['d-staging', 'testing', changed[3]?.[2]],
      ['e-production', 'production', '2025-05-01T00:00:00.000Z']
    ])

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('ssh-login-per-way gives each way the secrets and notes of its user, keeps the secret rows, and gives them back', async () => {
    const before = '20261130200000-create-server-ssh-access'
    await succeeds(migrator.migrateTo(before))
    const { rows: servers } = await sql<{ id: string }>`
      WITH center AS (INSERT INTO qpanel.datacenter (name, region) VALUES ('home', 'rack 1') RETURNING id)
      INSERT INTO qpanel.server (id_datacenter, name) SELECT id, 'web1' FROM center RETURNING id
    `.execute(db)
    const secret = async (byte: number): Promise<string> => {
      const { rows } = await sql<{ id: string }>`
        INSERT INTO qpanel.secret (purpose, ciphertext, iv, auth_tag, wrapped_dek, key_version)
        VALUES ('ssh_user.password', ${Buffer.from([byte])}, ${Buffer.from([2])}, ${Buffer.from([3])}, ${Buffer.from([4])}, 1)
        RETURNING id
      `.execute(db)
      return rows[0]?.id ?? ''
    }
    const [adaPassword, adaOtp, bobPassword, bobOtp] = [await secret(1), await secret(2), await secret(3), await secret(4)]
    const secrets = async (): Promise<unknown[]> => (await sql`SELECT * FROM qpanel.secret ORDER BY ciphertext`.execute(db)).rows
    const stored = await secrets()
    const created = '2025-01-10T08:00:00.000Z'
    const updated = '2025-03-05T09:30:00.000Z'
    const adaWays = ['publickey', 'publickey,password', 'publickey,keyboard-interactive', 'password,keyboard-interactive']
    const bobWays = ['publickey', 'publickey,publickey']
    await sql`
      INSERT INTO qpanel.ssh_user
        (id_server, username, logins, id_password_secret, id_otp_secret, notes, created_at, updated_at)
      VALUES
        (${servers[0]?.id}, 'ada', ${adaWays}, ${adaPassword}, ${adaOtp}, 'ada notes', ${created}, ${updated}),
        (${servers[0]?.id}, 'bob', ${bobWays}, ${bobPassword}, ${bobOtp}, NULL, ${created}, ${updated}),
        (${servers[0]?.id}, 'cleo', ${['password']}, NULL, NULL, 'cleo notes', ${created}, ${updated})
    `.execute(db)
    const ways = async (): Promise<unknown[]> =>
      (
        await sql<{ created: Date; updated: Date }>`
          SELECT u.username, l.position, l.methods, l.id_password_secret AS password, l.id_otp_secret AS otp, l.notes,
                 l.created_at AS created, l.updated_at AS updated
          FROM qpanel.ssh_login l JOIN qpanel.ssh_user u ON u.id = l.id_ssh_user ORDER BY u.username, l.position
        `.execute(db)
      ).rows.map((row) => ({ ...row, created: row.created.toISOString(), updated: row.updated.toISOString() }))
    const way = (username: string, position: number, methods: string, rest: Record<string, string> = {}) => ({
      username,
      position,
      methods,
      password: null,
      otp: null,
      notes: null,
      created,
      updated,
      ...rest
    })

    const after = '20261201000000-ssh-login-per-way'
    await succeeds(migrator.migrateTo(after))
    // The password to the first way that asks one, the one-time secret to the first with a prompt, else to the first way.
    expect(await ways()).toEqual([
      way('ada', 0, 'publickey', { notes: 'ada notes' }),
      way('ada', 1, 'publickey,password', { password: adaPassword }),
      way('ada', 2, 'publickey,keyboard-interactive', { otp: adaOtp }),
      way('ada', 3, 'password,keyboard-interactive'),
      way('bob', 0, 'publickey', { password: bobPassword, otp: bobOtp }),
      way('bob', 1, 'publickey,publickey'),
      way('cleo', 0, 'password', { notes: 'cleo notes' })
    ])
    expect(await secrets()).toEqual(stored)

    // A way is stamped on an update. What the admin then moves is what going back reads.
    const of = (username: string, position: number) =>
      sql`position = ${position} AND id_ssh_user = (SELECT id FROM qpanel.ssh_user WHERE username = ${username})`
    await sql`UPDATE qpanel.ssh_login SET id_password_secret = NULL WHERE ${of('ada', 1)}`.execute(db)
    await sql`UPDATE qpanel.ssh_login SET id_password_secret = ${adaPassword} WHERE ${of('ada', 3)}`.execute(db)
    await sql`UPDATE qpanel.ssh_login SET notes = 'second notes' WHERE ${of('ada', 2)}`.execute(db)
    const { rows: moved } = await sql<{ later: boolean; kept: boolean }>`
      SELECT updated_at > ${updated} AS later, created_at = ${created} AS kept FROM qpanel.ssh_login WHERE ${of('ada', 2)}
    `.execute(db)
    expect(moved).toEqual([{ later: true, kept: true }])

    await succeeds(migrator.migrateTo(before))
    const users = async (): Promise<unknown[]> =>
      (
        await sql<{ updated: Date }>`
          SELECT username, logins, id_password_secret AS password, id_otp_secret AS otp, notes, updated_at AS updated
          FROM qpanel.ssh_user ORDER BY username
        `.execute(db)
      ).rows.map((row) => ({ ...row, updated: row.updated.toISOString() }))
    expect(await users()).toEqual([
      { username: 'ada', logins: adaWays, password: adaPassword, otp: adaOtp, notes: 'ada notes\n\nsecond notes', updated },
      { username: 'bob', logins: bobWays, password: bobPassword, otp: bobOtp, notes: null, updated },
      { username: 'cleo', logins: ['password'], password: null, otp: null, notes: 'cleo notes', updated }
    ])
    expect(await secrets()).toEqual(stored)
    const trigger = await sql<{ tgenabled: string }>`
      SELECT tgenabled FROM pg_trigger WHERE tgrelid = 'qpanel.ssh_user'::regclass AND tgname = 'ssh_user_set_updated_at'
    `.execute(db)
    expect(trigger.rows).toEqual([{ tgenabled: 'O' }])

    // A second password, or a second one-time secret, has no place in the old columns: nothing is reverted, nothing is lost.
    await succeeds(migrator.migrateTo(after))
    const extra = await secret(5)
    for (const column of ['id_password_secret', 'id_otp_secret']) {
      await sql`UPDATE qpanel.ssh_login SET ${sql.ref(column)} = ${extra} WHERE ${of('ada', 3)}`.execute(db)
      const kept = await ways()

      const { error } = await migrator.migrateTo(before)

      expect(error).toMatchObject({
        code: 'P0001',
        message: 'an SSH user keeps two passwords or two one-time code secrets: remove all but one of each first'
      })
      expect(await ways()).toEqual(kept)
      expect(await secrets()).toHaveLength(5)
      await sql`UPDATE qpanel.ssh_login SET ${sql.ref(column)} = NULL WHERE ${of('ada', 3)}`.execute(db)
    }

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('ssh-login-gssapi-hostbased refuses to go back while a way uses one of the two, and goes back once none does', async () => {
    const before = '20261221000200-create-ssh-identity'
    const after = '20261221000300-ssh-login-gssapi-hostbased'
    await succeeds(migrator.migrateTo(after))
    await sql`
      WITH center AS (INSERT INTO qpanel.datacenter (name, region) VALUES ('gssapi', 'rack 1') RETURNING id),
           machine AS (INSERT INTO qpanel.server (id_datacenter, name) SELECT id, 'web1' FROM center RETURNING id)
      INSERT INTO qpanel.ssh_user (id_server, username) SELECT id, 'ada' FROM machine
    `.execute(db)
    await sql`INSERT INTO qpanel.ssh_login (id_ssh_user, position, methods) SELECT id, 0, 'password' FROM qpanel.ssh_user`.execute(
      db
    )

    for (const methods of ['gssapi-with-mic', 'publickey,hostbased']) {
      await sql`UPDATE qpanel.ssh_login SET methods = ${methods}`.execute(db)

      const { error } = await migrator.migrateTo(before)

      expect(error).toMatchObject({
        code: 'P0001',
        message: 'a way to log in uses gssapi-with-mic or hostbased: remove it first'
      })
      expect((await sql`SELECT methods FROM qpanel.ssh_login`.execute(db)).rows).toEqual([{ methods }])
    }

    await sql`UPDATE qpanel.ssh_login SET methods = 'password'`.execute(db)
    await succeeds(migrator.migrateTo(before))
    await expect(sql`UPDATE qpanel.ssh_login SET methods = 'hostbased'`.execute(db)).rejects.toMatchObject({
      code: '23514',
      constraint: 'ssh_login_methods'
    })

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('going back from the identities and the service credentials leaves no secret without an owner', async () => {
    await succeeds(migrator.migrateToLatest())
    const secret = async (): Promise<string> => {
      const { rows } = await sql<{ id: string }>`
        INSERT INTO qpanel.secret (purpose, ciphertext, iv, auth_tag, wrapped_dek, key_version)
        VALUES ('revert', ${Buffer.from([1])}, ${Buffer.from([2])}, ${Buffer.from([3])}, ${Buffer.from([4])}, 1) RETURNING id
      `.execute(db)
      return rows[0]?.id ?? ''
    }
    const kept = await secret()
    await sql`
      WITH center AS (INSERT INTO qpanel.datacenter (name, region) VALUES ('owners', 'rack 1') RETURNING id),
           machine AS (INSERT INTO qpanel.server (id_datacenter, name) SELECT id, 'web1' FROM center RETURNING id),
           account AS (INSERT INTO qpanel.ssh_user (id_server, username) SELECT id, 'ada' FROM machine RETURNING id),
           identity AS (INSERT INTO qpanel.ssh_identity (kind, label, id_private_key_secret)
                        VALUES ('key', 'ops', ${await secret()}) RETURNING id)
      INSERT INTO qpanel.ssh_user_identity (id_ssh_user, id_ssh_identity) SELECT account.id, identity.id FROM account, identity
    `.execute(db)
    await sql`
      WITH seller AS (INSERT INTO qpanel.registrar (name) VALUES ('owners') RETURNING id),
           buyer AS (INSERT INTO qpanel.client (legal_name) VALUES ('owners') RETURNING id),
           zone AS (INSERT INTO qpanel.domain (name, id_registrar, id_client, expires_on, price_cents)
                    SELECT 'owners.example.com', seller.id, buyer.id, '2027-01-31', 0 FROM seller, buyer RETURNING id),
           host AS (INSERT INTO qpanel.subdomain (id_domain, label) SELECT id, 'www' FROM zone RETURNING id),
           app AS (INSERT INTO qpanel.service (id_subdomain, name) SELECT id, 'web' FROM host RETURNING id)
      INSERT INTO qpanel.service_credential (id_service, kind, label, id_secret)
      SELECT id, 'ftp', 'a', ${await secret()} FROM app
    `.execute(db)

    // A user keeps at least one way to log in (the service's rule), which the older way back relies on.
    await sql`INSERT INTO qpanel.ssh_login (id_ssh_user, position, methods) SELECT id, 0, 'publickey' FROM qpanel.ssh_user`.execute(
      db
    )

    await succeeds(migrator.migrateTo('20261221000100-create-ssh-host-key'))

    expect((await sql`SELECT id FROM qpanel.secret`.execute(db)).rows).toEqual([{ id: kept }])

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('service-url-version-repository leaves the services that exist, blank going up and whole going back', async () => {
    const before = '20261221000500-create-domain-reminder'
    await succeeds(migrator.migrateTo(before))
    await sql`
      WITH seller AS (INSERT INTO qpanel.registrar (name) VALUES ('fields') RETURNING id),
           buyer AS (INSERT INTO qpanel.client (legal_name) VALUES ('fields') RETURNING id),
           zone AS (INSERT INTO qpanel.domain (name, id_registrar, id_client, expires_on, price_cents)
                    SELECT 'fields.example.com', seller.id, buyer.id, '2027-01-31', 0 FROM seller, buyer RETURNING id),
           host AS (INSERT INTO qpanel.subdomain (id_domain, label) SELECT id, 'www' FROM zone RETURNING id)
      INSERT INTO qpanel.service (id_subdomain, name) SELECT id, 'web' FROM host
    `.execute(db)

    await succeeds(migrator.migrateTo('20261222000000-service-url-version-repository'))
    expect((await sql`SELECT name, url, version, repository_url FROM qpanel.service`.execute(db)).rows).toEqual([
      { name: 'web', url: null, version: null, repository_url: null }
    ])
    await sql`UPDATE qpanel.service SET url = 'https://app.example.lan', version = '1.0', repository_url = 'git@h:app'`.execute(
      db
    )

    await succeeds(migrator.migrateTo(before))
    expect((await sql`SELECT name FROM qpanel.service`.execute(db)).rows).toEqual([{ name: 'web' }])

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('server-ip-addresses leaves the servers that exist, with empty lists going up and whole going back', async () => {
    const before = '20261222120000-create-email-change'
    await succeeds(migrator.migrateTo(before))
    await sql`
      WITH center AS (INSERT INTO qpanel.datacenter (name) VALUES ('addresses') RETURNING id)
      INSERT INTO qpanel.server (id_datacenter, name) SELECT id, 'web1' FROM center
    `.execute(db)

    await succeeds(migrator.migrateTo('20261223000000-server-ip-addresses'))
    expect(
      (
        await sql`SELECT name, public_ipv4::text, public_ipv6::text, private_ipv4::text, private_ipv6::text, floating_ips::text FROM qpanel.server`.execute(
          db
        )
      ).rows
    ).toEqual([
      { name: 'web1', public_ipv4: '{}', public_ipv6: '{}', private_ipv4: '{}', private_ipv6: '{}', floating_ips: '{}' }
    ])
    await sql`UPDATE qpanel.server SET public_ipv4 = '{192.0.2.1}', private_ipv6 = '{fd00::1}', floating_ips = '{192.0.2.9}'`.execute(
      db
    )

    await succeeds(migrator.migrateTo(before))
    expect((await sql`SELECT name FROM qpanel.server`.execute(db)).rows).toEqual([{ name: 'web1' }])

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('server-public-ipv6-prefix takes a prefix going up, and goes back only while no server holds one', async () => {
    const before = '20261226200000-create-page-note'
    await succeeds(migrator.migrateTo(before))
    await sql`
      WITH center AS (INSERT INTO qpanel.datacenter (name, region) VALUES ('prefixes', 'rack 1') RETURNING id)
      INSERT INTO qpanel.server (id_datacenter, name) SELECT id, 'web1' FROM center
    `.execute(db)
    const set = (addresses: string) => sql`UPDATE qpanel.server SET public_ipv6 = ${addresses}`.execute(db)
    await expect(set('{2001:db8::/64}')).rejects.toMatchObject({ code: '23514', constraint: 'server_public_ipv6' })

    await succeeds(migrator.migrateTo('20261226210000-server-public-ipv6-prefix'))
    await set('{2001:db8::/64}')
    expect((await migrator.migrateDown()).error).toMatchObject({ code: '23514' })

    await set('{2001:db8::1}')
    await succeeds(migrator.migrateDown())
    await expect(set('{2001:db8::/64}')).rejects.toMatchObject({ code: '23514', constraint: 'server_public_ipv6' })

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('server-raid-groups keeps every disk going back, numbered again with those in no group first', async () => {
    await succeeds(migrator.migrateTo('20261227000000-server-raid-groups'))
    await sql`
      WITH center AS (INSERT INTO qpanel.datacenter (name, region) VALUES ('raid', 'rack 1') RETURNING id),
        machine AS (INSERT INTO qpanel.server (id_datacenter, name) SELECT id, 'web1' FROM center RETURNING id),
        mirror AS (
          INSERT INTO qpanel.server_raid_group (id_server, position, kind, level)
          SELECT id, 0, 'software', 'raid1' FROM machine RETURNING id, id_server
        ),
        mirrored AS (
          INSERT INTO qpanel.server_disk (id_server, id_raid_group, position, size_gb, technology)
          SELECT mirror.id_server, mirror.id, n, 10 + n, 'nvme' FROM mirror, generate_series(0, 1) AS n
        )
      INSERT INTO qpanel.server_disk (id_server, position, size_gb, technology) SELECT id, 0, 99, 'hdd' FROM machine
    `.execute(db)

    await succeeds(migrator.migrateTo('20261226235900-server-gpus'))
    expect((await sql`SELECT position, size_gb FROM qpanel.server_disk ORDER BY position`.execute(db)).rows).toEqual([
      { position: 0, size_gb: 99 },
      { position: 1, size_gb: 10 },
      { position: 2, size_gb: 11 }
    ])

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('datacenter-geo-region keeps a datacenter with no region, and asks it for one the next time it is saved', async () => {
    const before = '20261222120000-create-email-change'
    await succeeds(migrator.migrateTo(before))
    await sql`INSERT INTO qpanel.datacenter (name) VALUES ('nowhere')`.execute(db)

    await succeeds(migrator.migrateTo('20261223123000-datacenter-geo-region'))
    expect((await sql`SELECT name, region, geo_region FROM qpanel.datacenter`.execute(db)).rows).toEqual([
      { name: 'nowhere', region: null, geo_region: null }
    ])
    await expect(sql`UPDATE qpanel.datacenter SET notes = 'x'`.execute(db)).rejects.toMatchObject({
      code: '23514',
      constraint: 'datacenter_region_required'
    })
    await sql`UPDATE qpanel.datacenter SET notes = 'x', region = 'rack 1'`.execute(db)

    await succeeds(migrator.migrateTo(before))
    expect((await sql`SELECT name, region, notes FROM qpanel.datacenter`.execute(db)).rows).toEqual([
      { name: 'nowhere', region: 'rack 1', notes: 'x' }
    ])

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('records every applied migration in qpanel.kysely_migration, and nothing else is a bookkeeping table', async () => {
    const names = (await migrator.getMigrations()).map((migration) => migration.name)
    const { rows } = await sql<{ name: string }>`SELECT name FROM qpanel.kysely_migration ORDER BY name`.execute(db)
    const tables = await sql<{ tablename: string }>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'qpanel' AND tablename LIKE 'kysely\_%' ORDER BY tablename
    `.execute(db)

    expect(rows.map((row) => row.name)).toEqual(names)
    expect(tables.rows.map((row) => row.tablename)).toEqual(['kysely_migration', 'kysely_migration_lock'])
  })

  it('db-instance-node-server moves the host and port of a node to its addresses, and writes a default back as what it stood for', async () => {
    await succeeds(migrator.migrateTo('20261223123000-datacenter-geo-region'))
    await sql`
      WITH center AS (INSERT INTO qpanel.datacenter (name, region) VALUES ('Center', 'rack 1') RETURNING id),
        instance AS (
          INSERT INTO qpanel.db_instance (engine, name, topology, environments)
          VALUES ('redis', 'cache', 'standalone', ARRAY['testing']) RETURNING id
        )
      INSERT INTO qpanel.db_instance_node (id_db_instance, id_datacenter, host, port)
      SELECT instance.id, center.id, 'db1.example', 6380 FROM instance, center
    `.execute(db)

    await succeeds(migrator.migrateTo('20261224000000-db-instance-node-server'))
    const moved = await sql<{ position: number; host: string; port: number }>`
      SELECT position, host, port FROM qpanel.db_instance_node_address
    `.execute(db)
    expect(moved.rows).toEqual([{ position: 0, host: 'db1.example', port: 6380 }])

    // A node on the defaults alone, and one whose address has no host and no port, get the server's name and the engine's port.
    await sql`
      WITH server AS (
        INSERT INTO qpanel.server (id_datacenter, name) SELECT id, 'Alpha' FROM qpanel.datacenter RETURNING id, id_datacenter
      )
      UPDATE qpanel.db_instance_node AS node SET id_server = server.id FROM server
    `.execute(db)
    await sql`UPDATE qpanel.db_instance_node_address SET host = NULL, port = NULL`.execute(db)

    // A node with neither a server nor an address gets a host the old column takes.
    await sql`
      INSERT INTO qpanel.db_instance_node (id_db_instance, id_datacenter, position)
      SELECT id_db_instance, id_datacenter, 1 FROM qpanel.db_instance_node
    `.execute(db)

    await succeeds(migrator.migrateDown())
    const restored = await sql<{ host: string; port: number }>`
      SELECT host, port FROM qpanel.db_instance_node ORDER BY position
    `.execute(db)
    expect(restored.rows).toEqual([
      { host: 'Alpha', port: 6379 },
      { host: 'localhost', port: 6379 }
    ])

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('datacenter-providers makes a provider of each text, gives every datacenter its own, and writes the name back', async () => {
    // A datacenter with neither region can only be written before the check on it, and the backfill has to get past it.
    await succeeds(migrator.migrateTo('20261222120000-create-email-change'))
    await sql`INSERT INTO qpanel.datacenter (name, provider) VALUES ('nowhere', 'ovh')`.execute(db)
    await succeeds(migrator.migrateTo('20261224000000-db-instance-node-server'))
    await sql`
      INSERT INTO qpanel.datacenter (name, region, provider, created_at)
      VALUES ('first', 'rack 1', ' Hetzner ', '2020-01-01'), ('second', 'rack 2', 'HETZNER', '2021-01-01'),
             ('blank', 'rack 3', '  ', now()), ('none', 'rack 4', NULL, now())
    `.execute(db)
    const stamps = async (): Promise<unknown[]> =>
      (await sql`SELECT name, updated_at FROM qpanel.datacenter ORDER BY name`.execute(db)).rows
    const before = await stamps()

    await succeeds(migrator.migrateTo('20261226000000-datacenter-providers'))

    const named = await sql<{ name: string; provider: string | null }>`
      SELECT center.name, provider.name::text AS provider
      FROM qpanel.datacenter AS center
      LEFT JOIN qpanel.datacenter_provider AS provider ON provider.id = center.id_datacenter_provider
      ORDER BY center.name
    `.execute(db)
    expect(named.rows).toEqual([
      { name: 'blank', provider: null },
      { name: 'first', provider: 'Hetzner' },
      { name: 'none', provider: null },
      { name: 'nowhere', provider: 'ovh' },
      { name: 'second', provider: 'Hetzner' }
    ])
    expect((await sql`SELECT name::text FROM qpanel.datacenter_provider ORDER BY name`.execute(db)).rows).toEqual([
      { name: 'Hetzner' },
      { name: 'ovh' }
    ])
    expect(await stamps()).toEqual(before)

    // A password of a provider must not outlive the table that names it.
    await sql`
      WITH password AS (
        INSERT INTO qpanel.secret (purpose, ciphertext, iv, auth_tag, wrapped_dek, key_version)
        VALUES ('revert', ${Buffer.from([1])}, ${Buffer.from([2])}, ${Buffer.from([3])}, ${Buffer.from([4])}, 1) RETURNING id
      )
      UPDATE qpanel.datacenter_provider SET id_secret = password.id FROM password WHERE name = 'ovh'
    `.execute(db)

    await succeeds(migrator.migrateDown())

    expect((await sql`SELECT name, provider FROM qpanel.datacenter ORDER BY name`.execute(db)).rows).toEqual([
      { name: 'blank', provider: null },
      { name: 'first', provider: 'Hetzner' },
      { name: 'none', provider: null },
      { name: 'nowhere', provider: 'ovh' },
      { name: 'second', provider: 'Hetzner' }
    ])
    expect((await sql`SELECT id FROM qpanel.secret`.execute(db)).rows).toEqual([])
    expect(await stamps()).toEqual(before)
    const { rows } = await sql<{ enabled: string }>`
      SELECT tgenabled AS enabled FROM pg_trigger WHERE tgname = 'datacenter_set_updated_at'
    `.execute(db)
    expect(rows).toEqual([{ enabled: 'O' }])

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('ssh-user-account refuses to go back while a user keeps an account password, and goes back once none does', async () => {
    const before = '20261227030000-svg-logos'
    const after = '20261227040000-ssh-user-account'
    await revertAll(migrator)
    await succeeds(migrator.migrateTo(after))
    await sql`
      WITH center AS (INSERT INTO qpanel.datacenter (name, region) VALUES ('account', 'rack 1') RETURNING id),
           machine AS (INSERT INTO qpanel.server (id_datacenter, name) SELECT id, 'web1' FROM center RETURNING id),
           password AS (
             INSERT INTO qpanel.secret (purpose, ciphertext, iv, auth_tag, wrapped_dek, key_version)
             VALUES ('ssh_user.password', '\\x01', '\\x02', '\\x03', '\\x04', 1) RETURNING id
           )
      INSERT INTO qpanel.ssh_user (id_server, username, shell, id_password_secret)
      SELECT machine.id, 'ada', '/bin/sh', password.id FROM machine, password
    `.execute(db)

    const { error } = await migrator.migrateTo(before)

    expect(error).toMatchObject({ code: 'P0001', message: 'an SSH user keeps an account password: remove it first' })
    expect((await sql`SELECT shell FROM qpanel.ssh_user`.execute(db)).rows).toEqual([{ shell: '/bin/sh' }])

    await sql`UPDATE qpanel.ssh_user SET id_password_secret = NULL`.execute(db)
    await succeeds(migrator.migrateTo(before))
    // The user has no way to log in, which the revert of `ssh-login-per-way` cannot write back.
    await sql`DELETE FROM qpanel.ssh_user`.execute(db)

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('create-server-system-user going down removes the system users and their passwords', async () => {
    const before = '20261227040000-ssh-user-account'
    await revertAll(migrator)
    await succeeds(migrator.migrateTo('20261227050000-create-server-system-user'))
    await sql`
      WITH center AS (INSERT INTO qpanel.datacenter (name, region) VALUES ('system', 'rack 1') RETURNING id),
           machine AS (INSERT INTO qpanel.server (id_datacenter, name) SELECT id, 'web1' FROM center RETURNING id),
           password AS (
             INSERT INTO qpanel.secret (purpose, ciphertext, iv, auth_tag, wrapped_dek, key_version)
             VALUES ('system_user.password', '\\x01', '\\x02', '\\x03', '\\x04', 1) RETURNING id
           )
      INSERT INTO qpanel.server_system_user (id_server, username, id_password_secret)
      SELECT machine.id, 'ada', password.id FROM machine, password
    `.execute(db)

    await succeeds(migrator.migrateTo(before))

    expect((await sql`SELECT id FROM qpanel.secret`.execute(db)).rows).toEqual([])
    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('drop-ssh-user-account refuses while an SSH user holds a shell, a note or a password, and goes once none does', async () => {
    const before = '20261227050000-create-server-system-user'
    const after = '20261227060000-drop-ssh-user-account'
    await revertAll(migrator)
    await succeeds(migrator.migrateTo(before))
    await sql`
      WITH center AS (INSERT INTO qpanel.datacenter (name, region) VALUES ('dropped', 'rack 1') RETURNING id),
           machine AS (INSERT INTO qpanel.server (id_datacenter, name) SELECT id, 'web1' FROM center RETURNING id)
      INSERT INTO qpanel.ssh_user (id_server, username) SELECT id, 'ada' FROM machine
    `.execute(db)
    const refused = async (set: ReturnType<typeof sql>): Promise<void> => {
      await sql`UPDATE qpanel.ssh_user SET ${set}`.execute(db)

      const { error } = await migrator.migrateTo(after)

      expect(error).toMatchObject({
        code: 'P0001',
        message: 'an SSH user keeps a shell, a note or an account password: remove them first'
      })
      await sql`UPDATE qpanel.ssh_user SET shell = NULL, notes = NULL, id_password_secret = NULL`.execute(db)
    }
    const { rows } = await sql<{ id: string }>`
      INSERT INTO qpanel.secret (purpose, ciphertext, iv, auth_tag, wrapped_dek, key_version)
      VALUES ('ssh_user.password', '\\x01', '\\x02', '\\x03', '\\x04', 1) RETURNING id
    `.execute(db)

    await refused(sql`shell = '/bin/sh'`)
    await refused(sql`notes = 'a note'`)
    await refused(sql`id_password_secret = ${rows[0]?.id}`)

    await succeeds(migrator.migrateTo(after))

    // The user has no way to log in, which the revert of `ssh-login-per-way` cannot write back.
    await sql`DELETE FROM qpanel.ssh_user`.execute(db)
    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('lan-domains keeps the domains as public ones, and refuses to go back while a LAN website exists', async () => {
    const before = '20261227060000-drop-ssh-user-account'
    const after = '20261228000000-lan-domains'
    await revertAll(migrator)
    await succeeds(migrator.migrateTo(before))
    await sql`
      WITH seller AS (INSERT INTO qpanel.registrar (name) VALUES ('lan') RETURNING id),
           holder AS (INSERT INTO qpanel.client (legal_name) VALUES ('lan') RETURNING id)
      INSERT INTO qpanel.domain (name, id_registrar, id_client, expires_on, price_cents)
      SELECT 'example.com', seller.id, holder.id, '2027-01-31', 0 FROM seller, holder
    `.execute(db)

    await succeeds(migrator.migrateTo(after))

    expect((await sql`SELECT name, kind FROM qpanel.domain`.execute(db)).rows).toEqual([{ name: 'example.com', kind: 'public' }])

    await sql`
      INSERT INTO qpanel.domain (name, kind, invoice_frequency, payment_terms_days) VALUES ('app.example.lan', 'lan', NULL, NULL)
    `.execute(db)

    const { error } = await migrator.migrateTo(before)

    expect(error).toMatchObject({ code: 'P0001', message: 'a LAN website exists: delete it first' })
    expect((await sql`SELECT name FROM qpanel.domain ORDER BY name`.execute(db)).rows).toEqual([
      { name: 'app.example.lan' },
      { name: 'example.com' }
    ])

    await sql`DELETE FROM qpanel.domain WHERE kind = 'lan'`.execute(db)
    await succeeds(migrator.migrateTo(before))

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('db-engine-neo4j-qdrant keeps the instances, and refuses to go back while one runs Neo4j or Qdrant', async () => {
    const before = '20261231000000-server-cpu-network-cards-and-models'
    const after = '20261231120000-db-engine-neo4j-qdrant'
    const instance = (engine: string): Promise<unknown> =>
      sql`
        INSERT INTO qpanel.db_instance (engine, name, topology, environments)
        VALUES (${engine}::qpanel.db_engine, ${engine}, 'standalone', ARRAY['testing'])
      `.execute(db)
    const engines = async (): Promise<unknown[]> =>
      (await sql`SELECT engine::text AS engine FROM qpanel.db_instance ORDER BY name`.execute(db)).rows
    await revertAll(migrator)
    await succeeds(migrator.migrateTo(before))
    await instance('mysql')
    await expect(instance('neo4j')).rejects.toMatchObject({ code: '22P02' })
    await succeeds(migrator.migrateTo(after))

    for (const engine of ['neo4j', 'qdrant']) {
      await instance(engine)

      const { error } = await migrator.migrateTo(before)

      expect(error).toMatchObject({ code: '22P02' })
      expect(await engines()).toEqual([{ engine: 'mysql' }, { engine }])
      await sql`DELETE FROM qpanel.db_instance WHERE name = ${engine}`.execute(db)
    }

    await succeeds(migrator.migrateTo(before))
    expect(await engines()).toEqual([{ engine: 'mysql' }])

    await revertAll(migrator)
    await succeeds(migrator.migrateToLatest())
  })

  it('leaves the schema as the committed snapshot says (test/__snapshots__/schema.txt)', async () => {
    await expect((await describeSchema(db)).join('\n') + '\n').toMatchFileSnapshot('../__snapshots__/schema.txt')
  })

  it('creates nothing outside the qpanel schema and no extension besides citext and plpgsql', async () => {
    const outside = await sql<{ relname: string }>`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'v', 'm', 'S', 'i')
    `.execute(db)
    const extensions = await sql<{ extname: string }>`SELECT extname FROM pg_extension ORDER BY extname`.execute(db)

    expect(outside.rows).toEqual([])
    expect(extensions.rows.map((row) => row.extname)).toEqual(['citext', 'plpgsql'])
  })
})
