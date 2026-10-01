/**
 * What the schema ledger records about encrypted columns, as rows of
 * `jsails_schema_meta` keyed by the column's location `<table>.<column>`:
 *
 * - `encryption:aad:<location>`: the additional authenticated data the
 *   column's stored values were sealed under, so a rename that would change
 *   it is refused (`encryption-continuity.ts`).
 * - `encryption:key:<location>:<keyId>`: a key id that may have sealed
 *   values of the column. A process records its primary before it writes,
 *   so the boot check can refuse a ring that lacks one.
 * - `encryption:done:<location>:<keyId>`: the backfill under that primary
 *   finished, so no plaintext is left; `@created` instead of a key id when
 *   the push created the column encrypted, so none ever existed.
 * - `encryption:cursor:<location>:<keyId>`: where an interrupted backfill
 *   under that primary resumes.
 *
 * Every accessor takes the connection it runs on.
 */

import type { Conn, Dialect, SqlValue } from '../engine/contract.js';
import { compileStatement } from '../engine/render.js';
import type { Statement } from '../engine/statement.js';
import { SCHEMA_META_TABLE } from '../schema/schema-ledger.js';

const ORIGIN = 'schema';
const PREFIX = 'encryption:';

/** The completion record of a column the push created encrypted. */
export const CREATED_MARK = '@created';

/** The meta key of the AAD record of `location`. */
export function aadKey(location: string): string {
  return `${PREFIX}aad:${location}`;
}

/** The meta key recording that `keyId` may have sealed values of `location`. */
export function keyInUseKey(location: string, keyId: string): string {
  return `${PREFIX}key:${location}:${keyId}`;
}

/** The meta key of the completion record of `location` under `keyId` (or {@link CREATED_MARK}). */
export function doneKey(location: string, keyId: string): string {
  return `${PREFIX}done:${location}:${keyId}`;
}

/** The meta key of the backfill cursor of `location` under `keyId`. */
export function cursorKey(location: string, keyId: string): string {
  return `${PREFIX}cursor:${location}:${keyId}`;
}

/** What the ledger records about one encrypted column. */
export interface ColumnRecords {
  /** The AAD its stored values were sealed under. */
  readonly aad?: string;
  /** Key ids that may have sealed its values. */
  readonly keys: ReadonlySet<string>;
  /** Key ids (or {@link CREATED_MARK}) a completion is recorded under. */
  readonly done: ReadonlySet<string>;
  /** Backfill cursors by primary key id. */
  readonly cursors: ReadonlyMap<string, string>;
}

/** The records of every encrypted column, by location. */
export type EncryptionLedger = ReadonlyMap<string, ColumnRecords>;

const EMPTY: ColumnRecords = Object.freeze({
  keys: new Set<string>(),
  done: new Set<string>(),
  cursors: new Map<string, string>(),
});

/** The records of `location`, empty when there are none. */
export function columnRecords(ledger: EncryptionLedger, location: string): ColumnRecords {
  return ledger.get(location) ?? EMPTY;
}

async function run(
  conn: Conn,
  dialect: Dialect,
  statement: Statement,
): Promise<readonly Record<string, SqlValue>[]> {
  const { sql, params } = compileStatement(statement, dialect);
  return (await conn.query(sql, params, { origin: ORIGIN })).rows;
}

interface MutableRecords {
  aad?: string;
  readonly keys: Set<string>;
  readonly done: Set<string>;
  readonly cursors: Map<string, string>;
}

/** Every encryption record of the ledger. The meta table must exist. */
export async function readEncryptionLedger(
  conn: Conn,
  dialect: Dialect,
): Promise<EncryptionLedger> {
  const rows = await run(conn, dialect, {
    kind: 'select',
    from: { table: SCHEMA_META_TABLE },
    columns: [{ column: 'key' }, { column: 'value' }],
    where: { op: 'like', column: 'key', pattern: `${PREFIX}%` },
  });
  const ledger = new Map<string, MutableRecords>();
  for (const row of rows) {
    const [, kind, location, keyId] = String(row.key).split(':');
    if (kind === undefined || location === undefined) continue;
    let records = ledger.get(location);
    if (records === undefined) {
      records = { keys: new Set(), done: new Set(), cursors: new Map() };
      ledger.set(location, records);
    }
    const value = row.value === null || row.value === undefined ? '' : String(row.value);
    if (kind === 'aad') records.aad = value;
    else if (keyId === undefined) continue;
    else if (kind === 'key') records.keys.add(keyId);
    else if (kind === 'done') records.done.add(keyId);
    else if (kind === 'cursor') records.cursors.set(keyId, value);
  }
  return ledger;
}

/** Remove the meta rows under `keys`. */
export async function deleteRecords(
  conn: Conn,
  dialect: Dialect,
  keys: readonly string[],
): Promise<void> {
  if (keys.length === 0) return;
  await run(conn, dialect, {
    kind: 'delete',
    table: SCHEMA_META_TABLE,
    where: { op: 'in', column: 'key', values: keys },
  });
}

/** Every meta key of `location`'s records in `ledger`. */
export function recordKeys(ledger: EncryptionLedger, location: string): string[] {
  const records = ledger.get(location);
  if (records === undefined) return [];
  return [
    ...(records.aad === undefined ? [] : [aadKey(location)]),
    ...[...records.keys].map((id) => keyInUseKey(location, id)),
    ...[...records.done].map((id) => doneKey(location, id)),
    ...[...records.cursors.keys()].map((id) => cursorKey(location, id)),
  ];
}
