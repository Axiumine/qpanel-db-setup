import { type Kysely, sql } from 'kysely'

// The IP addresses of a server: public and private ones in a list per family, and floating ones in a single list of either
// family. 32 in each list at most, none by default, in the order they were given. `inet` refuses what is not an address and writes it in its canonical form. The checks
// hold each list to one dimension, no `NULL` and single hosts, and a list that is named after a family to it: `inet` writes a netmask only when it is
// shorter than the whole address, so the text of the list has a `/` only when an entry is a network. Which list an address is
// in is the admin's to say: no range is checked. Nothing is unique between servers: two of them can answer on one public
// address behind a NAT, a floating address moves between servers, and private ranges repeat between datacenters.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.server
      ADD COLUMN public_ipv4 inet[] NOT NULL DEFAULT '{}',
      ADD COLUMN public_ipv6 inet[] NOT NULL DEFAULT '{}',
      ADD COLUMN private_ipv4 inet[] NOT NULL DEFAULT '{}',
      ADD COLUMN private_ipv6 inet[] NOT NULL DEFAULT '{}',
      ADD COLUMN floating_ips inet[] NOT NULL DEFAULT '{}',
      ADD CONSTRAINT server_public_ipv4 CHECK (
        coalesce(array_ndims(public_ipv4), 1) = 1 AND cardinality(public_ipv4) <= 32 AND array_position(public_ipv4, NULL) IS NULL
        AND '0.0.0.0/0'::inet >>= ALL (public_ipv4) AND strpos(array_to_string(public_ipv4, ','), '/') = 0
      ),
      ADD CONSTRAINT server_public_ipv6 CHECK (
        coalesce(array_ndims(public_ipv6), 1) = 1 AND cardinality(public_ipv6) <= 32 AND array_position(public_ipv6, NULL) IS NULL
        AND '::/0'::inet >>= ALL (public_ipv6) AND strpos(array_to_string(public_ipv6, ','), '/') = 0
      ),
      ADD CONSTRAINT server_private_ipv4 CHECK (
        coalesce(array_ndims(private_ipv4), 1) = 1 AND cardinality(private_ipv4) <= 32 AND array_position(private_ipv4, NULL) IS NULL
        AND '0.0.0.0/0'::inet >>= ALL (private_ipv4) AND strpos(array_to_string(private_ipv4, ','), '/') = 0
      ),
      ADD CONSTRAINT server_private_ipv6 CHECK (
        coalesce(array_ndims(private_ipv6), 1) = 1 AND cardinality(private_ipv6) <= 32 AND array_position(private_ipv6, NULL) IS NULL
        AND '::/0'::inet >>= ALL (private_ipv6) AND strpos(array_to_string(private_ipv6, ','), '/') = 0
      ),
      ADD CONSTRAINT server_floating_ips CHECK (
        coalesce(array_ndims(floating_ips), 1) = 1 AND cardinality(floating_ips) <= 32
        AND array_position(floating_ips, NULL) IS NULL AND strpos(array_to_string(floating_ips, ','), '/') = 0
      );
  `.execute(db)
}

// The constraints go with their columns.
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.server
      DROP COLUMN public_ipv4,
      DROP COLUMN public_ipv6,
      DROP COLUMN private_ipv4,
      DROP COLUMN private_ipv6,
      DROP COLUMN floating_ips;
  `.execute(db)
}
