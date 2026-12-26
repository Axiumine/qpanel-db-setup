import { type Kysely, sql } from 'kysely'

// A public IPv6 address may carry a prefix length: a hosting provider gives a server a whole network, such as
// 2001:db8:c015:3025::/64. The other lists keep single hosts. `inet` writes no netmask for a /128, which is one host.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.server
      DROP CONSTRAINT server_public_ipv6,
      ADD CONSTRAINT server_public_ipv6 CHECK (
        coalesce(array_ndims(public_ipv6), 1) = 1 AND cardinality(public_ipv6) <= 32 AND array_position(public_ipv6, NULL) IS NULL
        AND '::/0'::inet >>= ALL (public_ipv6)
      );
  `.execute(db)
}

// Refused by the database while a server still holds a prefix: nothing is dropped from a list to make it fit.
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.server
      DROP CONSTRAINT server_public_ipv6,
      ADD CONSTRAINT server_public_ipv6 CHECK (
        coalesce(array_ndims(public_ipv6), 1) = 1 AND cardinality(public_ipv6) <= 32 AND array_position(public_ipv6, NULL) IS NULL
        AND '::/0'::inet >>= ALL (public_ipv6) AND strpos(array_to_string(public_ipv6, ','), '/') = 0
      );
  `.execute(db)
}
