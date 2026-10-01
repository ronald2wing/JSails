/**
 * The schema ledger: three tables the push creates idempotently before it
 * plans, declared as models so they lower through `physicalTable` and the
 * emitter like every other table.
 *
 * - `jsails_schema_objects(table_name, owner, created_at)`: which tables the
 *   reconciler created or adopted, and for whom. It alters and drops only
 *   these; any other table is unmanaged and left alone.
 * - `jsails_data_migrations(owner, name, applied_at, duration_ms, baseline)`:
 *   the forward-only data migrations each owner's pushes ran, or recorded
 *   without running (`baseline`) when the owner's schema was created fresh
 *   (`data-migrations.ts`).
 * - `jsails_schema_meta(key, value)`: per owner the digest of the declared
 *   schema once it is wholly in place (`digest:<owner>`) and once everything
 *   but its contract work is (`expanded:<owner>`), the owners a managed
 *   plugin's schema came from (`managed:<owner>`), the test-database marker
 *   (`test:marker`) and the unmanaged tables already reported
 *   (`unmanaged:<table>`).
 *
 * Every accessor takes the connection it runs on, so a push reads and writes
 * the ledger inside its own lock (and, on SQLite, its own transaction).
 */

import type { Conn, Dialect, SqlValue } from '../engine/contract.js';
import { compileStatement } from '../engine/render.js';
import type { Statement } from '../engine/statement.js';
import {
  column,
  defineTable,
  physicalTable,
  portableCodec,
  type TableDefinition,
} from '../model/index.js';
import { createTableStatements } from './emit.js';

const ORIGIN = 'schema';

/** The ownership table. */
export const SCHEMA_OBJECTS_TABLE = 'jsails_schema_objects';
/** The data-migration table. */
export const DATA_MIGRATIONS_TABLE = 'jsails_data_migrations';
/** The key-value meta table. */
export const SCHEMA_META_TABLE = 'jsails_schema_meta';

/** One row per managed table: its owner (`app` or `plugin:<name>`). */
export const SchemaObjects: TableDefinition = defineTable({
  table: SCHEMA_OBJECTS_TABLE,
  primaryKey: 'tableName',
  columns: {
    tableName: column.string(64),
    owner: column.string(128),
    createdAt: column.timestamp(),
  },
});

/** One row per data migration an owner's push ran or baselined. */
export const DataMigrations: TableDefinition = defineTable({
  table: DATA_MIGRATIONS_TABLE,
  primaryKey: ['owner', 'name'],
  columns: {
    owner: column.string(128),
    name: column.string(128),
    appliedAt: column.timestamp(),
    durationMs: column.integer(),
    baseline: column.boolean(),
  },
});

/** Key-value facts: applied digests, reported unmanaged tables, the test marker. */
export const SchemaMeta: TableDefinition = defineTable({
  table: SCHEMA_META_TABLE,
  primaryKey: 'key',
  columns: { key: column.string(191), value: column.text() },
});

const LEDGER: readonly TableDefinition[] = Object.freeze([
  SchemaObjects,
  DataMigrations,
  SchemaMeta,
]);

/** The ledger's table names, which no model may use. */
export const LEDGER_TABLE_NAMES: ReadonlySet<string> = new Set([
  SCHEMA_OBJECTS_TABLE,
  DATA_MIGRATIONS_TABLE,
  SCHEMA_META_TABLE,
]);

/** The meta key of an owner's applied schema digest. */
export function digestKey(owner: string): string {
  return `digest:${owner}`;
}

/** The meta key of the digest of an owner's schema with only its contract work pending. */
export function expandedKey(owner: string): string {
  return `expanded:${owner}`;
}

/** The meta key marking an owner whose schema a managed plugin applied at runtime. */
export function managedKey(owner: string): string {
  return `managed:${owner}`;
}

/** The meta key the test harness marks a test database with. */
export const TEST_MARKER_KEY = 'test:marker';

/** The meta key recording that an unmanaged table was reported. */
export function unmanagedKey(table: string): string {
  return `unmanaged:${table}`;
}

async function run(
  conn: Conn,
  dialect: Dialect,
  statement: Statement,
): Promise<readonly Record<string, SqlValue>[]> {
  const { sql, params } = compileStatement(statement, dialect);
  return (await conn.query(sql, params, { origin: ORIGIN })).rows;
}

function now(dialect: Dialect): SqlValue {
  return portableCodec({ kind: 'timestamp' }, dialect).encode(new Date());
}

/** Create the ledger tables that do not exist yet. Safe to run on every push. */
export async function bootstrapLedger(conn: Conn, dialect: Dialect): Promise<void> {
  for (const table of LEDGER) {
    for (const sql of createTableStatements(physicalTable(table, dialect), dialect, {
      ifNotExists: true,
    })) {
      await conn.query(sql, [], { origin: ORIGIN });
    }
  }
}

/** Every owned table and its owner. */
export async function readOwnership(conn: Conn, dialect: Dialect): Promise<Map<string, string>> {
  const rows = await run(conn, dialect, {
    kind: 'select',
    from: { table: SCHEMA_OBJECTS_TABLE },
    columns: [{ column: 'table_name' }, { column: 'owner' }],
  });
  return new Map(rows.map((row) => [String(row.table_name), String(row.owner)]));
}

/**
 * Record `table` as owned by `owner`, replacing a record left behind (a
 * table dropped by hand and created again by this push).
 */
export async function recordOwnership(
  conn: Conn,
  dialect: Dialect,
  table: string,
  owner: string,
): Promise<void> {
  await run(conn, dialect, {
    kind: 'insert',
    table: SCHEMA_OBJECTS_TABLE,
    columns: ['table_name', 'owner', 'created_at'],
    rows: [[table, owner, now(dialect)]],
    onConflict: { target: ['table_name'], action: 'update', update: ['owner', 'created_at'] },
  });
}

/** Remove the ownership record of `table`. */
export async function removeOwnership(conn: Conn, dialect: Dialect, table: string): Promise<void> {
  await run(conn, dialect, {
    kind: 'delete',
    table: SCHEMA_OBJECTS_TABLE,
    where: { op: 'compare', column: 'table_name', comparison: '=', value: table },
  });
}

/** The meta value under `key`, or `undefined`. */
export async function readMeta(
  conn: Conn,
  dialect: Dialect,
  key: string,
): Promise<string | undefined> {
  const rows = await run(conn, dialect, {
    kind: 'select',
    from: { table: SCHEMA_META_TABLE },
    columns: [{ column: 'value' }],
    where: { op: 'compare', column: 'key', comparison: '=', value: key },
  });
  const value = rows[0]?.value;
  return value === undefined || value === null ? undefined : String(value);
}

/** Every meta key starting with `prefix`. */
export async function readMetaKeys(
  conn: Conn,
  dialect: Dialect,
  prefix: string,
): Promise<Set<string>> {
  const pattern = `${prefix.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
  const rows = await run(conn, dialect, {
    kind: 'select',
    from: { table: SCHEMA_META_TABLE },
    columns: [{ column: 'key' }],
    where: { op: 'like', column: 'key', pattern },
  });
  return new Set(rows.map((row) => String(row.key)));
}

/** Set the meta value under `key`. */
export async function writeMeta(
  conn: Conn,
  dialect: Dialect,
  key: string,
  value: string,
): Promise<void> {
  await run(conn, dialect, {
    kind: 'insert',
    table: SCHEMA_META_TABLE,
    columns: ['key', 'value'],
    rows: [[key, value]],
    onConflict: { target: ['key'], action: 'update', update: ['value'] },
  });
}

/** A data migration an owner's push ran or baselined. */
export interface AppliedDataMigration {
  readonly owner: string;
  readonly name: string;
  readonly appliedAt: Date;
  readonly durationMs: number;
  /** Recorded without running, when the owner's schema was created fresh. */
  readonly baseline: boolean;
}

/** The data migrations recorded, oldest first. */
export async function appliedDataMigrations(
  conn: Conn,
  dialect: Dialect,
): Promise<AppliedDataMigration[]> {
  const timestamp = portableCodec({ kind: 'timestamp' }, dialect);
  const flag = portableCodec({ kind: 'boolean' }, dialect);
  const rows = await run(conn, dialect, {
    kind: 'select',
    from: { table: DATA_MIGRATIONS_TABLE },
    columns: [
      { column: 'owner' },
      { column: 'name' },
      { column: 'applied_at' },
      { column: 'duration_ms' },
      { column: 'baseline' },
    ],
    orderBy: [{ column: 'applied_at' }, { column: 'owner' }, { column: 'name' }],
  });
  return rows.map((row) =>
    Object.freeze({
      owner: String(row.owner),
      name: String(row.name),
      appliedAt: timestamp.decode(row.applied_at ?? null),
      durationMs: Number(row.duration_ms),
      baseline: flag.decode(row.baseline ?? null) === true,
    }),
  );
}

/** Record that `owner`'s data migration `name` ran in `durationMs`, or was baselined. */
export async function recordDataMigration(
  conn: Conn,
  dialect: Dialect,
  entry: {
    readonly owner: string;
    readonly name: string;
    readonly durationMs: number;
    readonly baseline: boolean;
  },
): Promise<void> {
  const flag = portableCodec({ kind: 'boolean' }, dialect);
  await run(conn, dialect, {
    kind: 'insert',
    table: DATA_MIGRATIONS_TABLE,
    columns: ['owner', 'name', 'applied_at', 'duration_ms', 'baseline'],
    rows: [
      [
        entry.owner,
        entry.name,
        now(dialect),
        Math.round(entry.durationMs),
        flag.encode(entry.baseline),
      ],
    ],
  });
}

/** Remove every data-migration record of `owner`. */
export async function forgetDataMigrations(
  conn: Conn,
  dialect: Dialect,
  owner: string,
): Promise<void> {
  await run(conn, dialect, {
    kind: 'delete',
    table: DATA_MIGRATIONS_TABLE,
    where: { op: 'compare', column: 'owner', comparison: '=', value: owner },
  });
}

/** Remove the meta value under `key`. */
export async function deleteMeta(conn: Conn, dialect: Dialect, key: string): Promise<void> {
  await run(conn, dialect, {
    kind: 'delete',
    table: SCHEMA_META_TABLE,
    where: { op: 'compare', column: 'key', comparison: '=', value: key },
  });
}

/** The meta values under `keys` that exist. */
export async function readMetaValues(
  conn: Conn,
  dialect: Dialect,
  keys: readonly string[],
): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const rows = await run(conn, dialect, {
    kind: 'select',
    from: { table: SCHEMA_META_TABLE },
    columns: [{ column: 'key' }, { column: 'value' }],
    where: { op: 'in', column: 'key', values: [...keys] },
  });
  return new Map(
    rows.filter((row) => row.value !== null).map((row) => [String(row.key), String(row.value)]),
  );
}
