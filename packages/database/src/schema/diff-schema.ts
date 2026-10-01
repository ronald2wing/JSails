/**
 * `diffSchema(source, options)`: the plan a push would apply now, without
 * taking the lock or changing anything (the ledger tables are not even
 * created), and the data migrations it would run or baseline. Each blocking
 * or destructive operation carries the digest a push accepts with `approve`;
 * a push recomputes the plan under the lock and refuses a digest whose
 * operation or table changed meanwhile.
 */

import type { Conn, Dialect } from '../engine/contract.js';
import { freshOwners } from './data-migrations.js';
import { introspect } from './introspect.js';
import {
  appliedDataMigrations,
  digestKey,
  DATA_MIGRATIONS_TABLE,
  expandedKey,
  readMetaValues,
  readOwnership,
  SCHEMA_META_TABLE,
  SCHEMA_OBJECTS_TABLE,
} from './schema-ledger.js';
import type { SchemaPlan } from './schema-plan.js';
import {
  checkOwner,
  checkSource,
  openSchemaEngine,
  planOnConnection,
  type CheckedOwner,
  type SchemaSource,
} from './schema-source.js';

/** Options of {@link diffSchema}. */
export interface DiffSchemaOptions {
  /** The owner of the source's `models`. Default `app`. */
  readonly owner?: string;
}

/**
 * A data migration a push would run, or record without running (`baseline`).
 * @public
 */
export interface PendingDataMigration {
  readonly owner: string;
  readonly name: string;
  readonly baseline: boolean;
}

/**
 * What a push of a source would do now.
 * @public
 */
export interface SchemaDiff extends SchemaPlan {
  /** The declared data migrations not yet recorded, in the order a push takes them. */
  readonly dataMigrations: readonly PendingDataMigration[];
}

async function pendingMigrations(
  conn: Conn,
  dialect: Dialect,
  owners: readonly CheckedOwner[],
  plan: SchemaPlan,
): Promise<PendingDataMigration[]> {
  if (owners.every((owner) => owner.migrations.length === 0)) return [];
  const live = new Set(
    (
      await introspect(conn, dialect, [
        DATA_MIGRATIONS_TABLE,
        SCHEMA_META_TABLE,
        SCHEMA_OBJECTS_TABLE,
      ])
    ).tables.map((table) => table.name),
  );
  const recorded = live.has(DATA_MIGRATIONS_TABLE)
    ? new Set(
        (await appliedDataMigrations(conn, dialect)).map((row) => `${row.owner}\u0000${row.name}`),
      )
    : new Set<string>();
  const ownership = live.has(SCHEMA_OBJECTS_TABLE)
    ? await readOwnership(conn, dialect)
    : new Map<string, string>();
  const digests = live.has(SCHEMA_META_TABLE)
    ? await readMetaValues(
        conn,
        dialect,
        owners.flatMap(({ owner }) => [digestKey(owner), expandedKey(owner)]),
      )
    : new Map<string, string>();
  const fresh = freshOwners(plan, ownership, digests);
  return owners.flatMap(({ owner, migrations }) =>
    migrations
      .filter((migration) => !recorded.has(`${owner}\u0000${migration.name}`))
      .map((migration) =>
        Object.freeze({ owner, name: migration.name, baseline: fresh.has(owner) }),
      ),
  );
}

/** The plan a push of `source` would apply now, with its pending data migrations. */
export async function diffSchema(
  source: SchemaSource,
  options: DiffSchemaOptions = {},
): Promise<SchemaDiff> {
  const owner = checkOwner(options.owner);
  const { config, owners, complete } = checkSource(source, owner);
  const engine = await openSchemaEngine(config);
  try {
    const conn = await engine.lease();
    try {
      const plan = await planOnConnection(conn, engine.dialect, owners, complete);
      const dataMigrations = await pendingMigrations(conn, engine.dialect, owners, plan);
      return Object.freeze({ ...plan, dataMigrations: Object.freeze(dataMigrations) });
    } finally {
      await conn.release();
    }
  } finally {
    await engine.close();
  }
}
