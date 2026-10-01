/**
 * Uniqueness of a deterministic column while its equal values have more than
 * one stored form: an envelope per key of the ring, and the raw plaintext of
 * a column that accepts it. A unique index compares stored bytes, so on its
 * own it lets a value in again under the primary that is already stored
 * under another key or as plaintext.
 *
 * A write to a unique index with such a column therefore first brings every
 * stored copy of the values it writes to the primary's form, in its own
 * transaction, and the database's index then decides, exactly as it does
 * with one key: the write fails with its `unique_violation`, or the row
 * holding the value is the one being written. An update that changes only
 * the index's other columns does the same for the values its rows already
 * hold. Bringing a copy to the primary changes no application value; it is
 * what `jsails db:encrypt` does to it later.
 *
 * Two processes whose rings name a different primary would each write a form
 * the other does not see before it commits, so a write, and a batch of the
 * backfill, first takes the column's lock: a write of its AAD record in the
 * schema ledger (`encryption-ledger.ts`), which the next one waits for, and
 * which fails a repeatable-read transaction older than it instead of letting
 * it check an old snapshot. A column whose ring has one key and which
 * accepts no plaintext takes no lock and runs no extra statement. A process
 * whose ring lacks a key cannot look for its form: a value it lets in twice
 * is what the backfill reports as `column_encryption.duplicate_values`.
 */

import type { CodecColumn, ModelCodecs } from '../codec/model-codecs.js';
import type { SealLayer } from '../codec/seal-provider.js';
import type { Conn, Dialect, SqlValue } from '../engine/contract.js';
import { isDatabaseError } from '../engine/database-error.js';
import { BIND_LIMITS, compileStatement } from '../engine/render.js';
import type { InsertStatement, Statement, UpdateStatement } from '../engine/statement.js';
import { SCHEMA_META_TABLE } from '../schema/schema-ledger.js';
import { and, col, eq, inList, isNull, select, update } from '../statement/builders.js';
import { executeStatement } from '../statement/guarded-compile.js';
import type { StatementCatalog } from '../statement/statement-catalog.js';
import { withoutTenantScope } from '../statement/tenant-scope.js';
import { aadKey } from './encryption-ledger.js';
import { EncryptionErrors } from './encryption-errors.js';

const ORIGIN = 'schema';

/** A column of a unique index whose equal values have more than one stored form. */
interface UniqueSealedColumn {
  readonly codec: CodecColumn;
  readonly table: string;
  readonly aad: string;
  readonly storedForms: NonNullable<SealLayer['storedForms']>;
  /** The physical columns of every unique index it is part of. */
  readonly indexed: ReadonlySet<string>;
  /** Whether one of those indexes spans the tenants of a tenant-scoped model. */
  readonly everyTenant: boolean;
}

const known = new WeakMap<ModelCodecs, readonly UniqueSealedColumn[]>();

function uniqueSealedColumns(codecs: ModelCodecs): readonly UniqueSealedColumn[] {
  const cached = known.get(codecs);
  if (cached !== undefined) return cached;
  const { spec } = codecs;
  const unique = spec.indexes.filter((index) => index.unique);
  const columns: UniqueSealedColumn[] = [];
  for (const codec of codecs.columns) {
    const storedForms = codec.seal?.storedForms;
    if (storedForms === undefined) continue;
    const indexes = unique.filter((index) => index.columns.includes(codec.property));
    if (indexes.length === 0) continue;
    const indexed = new Set<string>();
    for (const property of indexes.flatMap((index) => index.columns)) {
      const column = codecs.property(property);
      if (column !== undefined) indexed.add(column.column);
    }
    columns.push(
      Object.freeze({
        codec,
        table: spec.table,
        aad: codec.resolved.encrypted?.aad ?? `${spec.table}.${codec.column}`,
        storedForms,
        indexed,
        everyTenant: spec.tenant !== undefined && indexes.some((index) => index.global),
      }),
    );
  }
  const result = Object.freeze(columns);
  known.set(codecs, result);
  return result;
}

/** An insert, or an update of a unique index's columns, and the columns it must prepare. */
export interface UniqueWrite {
  readonly statement: InsertStatement | UpdateStatement;
  readonly columns: readonly UniqueSealedColumn[];
}

/** What `statement` must prepare before it runs, or `undefined` when nothing. */
export function uniqueWrite(
  catalog: StatementCatalog,
  statement: Statement,
): UniqueWrite | undefined {
  if (statement.kind !== 'insert' && statement.kind !== 'update') return undefined;
  const model = catalog.model(statement.table);
  if (model === undefined) return undefined;
  const sealed = uniqueSealedColumns(catalog.codecs(model));
  if (sealed.length === 0) return undefined;
  const written =
    statement.kind === 'insert'
      ? statement.columns
      : statement.set.map((assignment) => assignment.column);
  const columns = sealed.filter(({ codec, indexed }) =>
    statement.kind === 'insert'
      ? written.includes(codec.column)
      : written.some((column) => indexed.has(column)),
  );
  return columns.length === 0 ? undefined : { statement, columns };
}

async function lockColumn(
  conn: Conn,
  dialect: Dialect,
  location: string,
  aad: string,
): Promise<void> {
  const { sql, params } = compileStatement(
    {
      kind: 'update',
      table: SCHEMA_META_TABLE,
      set: [{ column: 'value', value: aad }],
      where: and(eq('key', aadKey(location)), eq('value', aad)),
    },
    dialect,
  );
  let affected: number;
  try {
    ({ affected } = await conn.query(sql, params, { origin: ORIGIN }));
  } catch (error) {
    if (!isDatabaseError(error, 'query_failed')) throw error;
    throw new EncryptionErrors.Error('not_pushed', {}, { cause: error });
  }
  if (affected === 0) throw new EncryptionErrors.Error('not_pushed');
}

/**
 * Take the lock of `property`'s column for the rest of the transaction on
 * `conn`, if it is in a unique index and its values have several forms.
 *
 * @throws `column_encryption.not_pushed` when the schema ledger has no
 *   record of the column under its AAD.
 */
export async function lockUniqueColumn(
  conn: Conn,
  codecs: ModelCodecs,
  property: string,
): Promise<void> {
  const column = uniqueSealedColumns(codecs).find(({ codec }) => codec.property === property);
  if (column === undefined) return;
  await lockColumn(conn, codecs.dialect, `${column.table}.${column.codec.column}`, column.aad);
}

function bytesKey(value: SqlValue): string {
  return value instanceof Uint8Array ? Buffer.from(value).toString('hex') : `text:${String(value)}`;
}

/** The stored values `write` gives `column`, or those of the rows it matches. */
async function writtenValues(
  conn: Conn,
  catalog: StatementCatalog,
  write: UniqueWrite,
  column: UniqueSealedColumn,
): Promise<SqlValue[]> {
  const { statement } = write;
  const name = column.codec.column;
  if (statement.kind === 'insert') {
    const position = statement.columns.indexOf(name);
    return statement.rows.map((row) => row[position] ?? null);
  }
  const assigned = statement.set.find((assignment) => assignment.column === name);
  if (assigned !== undefined) return 'value' in assigned ? [assigned.value] : [];
  const ref = col(column.table, name);
  const { rows } = await executeStatement(
    conn,
    catalog,
    select(column.table, {
      columns: [{ column: ref, as: name }],
      where: and(statement.where, isNull(ref, true)),
      lock: { mode: 'update' },
    }),
  );
  return rows.map((row) => row[name] ?? null);
}

/** Bring every stored copy of `values` in `column` to the primary's form. */
async function bringToPrimary(
  conn: Conn,
  catalog: StatementCatalog,
  column: UniqueSealedColumn,
  values: readonly SqlValue[],
): Promise<void> {
  const name = column.codec.column;
  const primaryOf = new Map<string, { readonly form: SqlValue; readonly primary: SqlValue }>();
  const seen = new Set<string>();
  for (const value of values) {
    if (value === null || seen.has(bytesKey(value))) continue;
    seen.add(bytesKey(value));
    const [primary, ...others] = column.storedForms(value);
    for (const form of others) {
      primaryOf.set(bytesKey(form), { form, primary: primary as SqlValue });
    }
  }
  const forms = [...primaryOf.values()].map((entry) => entry.form);
  const ref = col(column.table, name);
  // Two spare parameters for the tenant condition the policy adds.
  const chunkSize = BIND_LIMITS[catalog.dialect] - 2;
  for (let start = 0; start < forms.length; start += chunkSize) {
    const { rows } = await executeStatement(
      conn,
      catalog,
      select(column.table, {
        columns: [{ column: ref, as: name }],
        where: inList(ref, forms.slice(start, start + chunkSize)),
        lock: { mode: 'update' },
      }),
    );
    for (const key of new Set(rows.map((row) => bytesKey(row[name] ?? null)))) {
      const found = primaryOf.get(key);
      if (found === undefined) continue;
      await executeStatement(
        conn,
        catalog,
        update(column.table, [{ column: name, value: found.primary }], eq(ref, found.form)),
      );
    }
  }
}

/**
 * Lock the columns of `write` and bring the stored copies of the values it
 * writes to the primary's form (see the module header), on `conn`, which
 * must be in the transaction the statement then runs in.
 *
 * @throws `column_encryption.not_pushed`, the `unique_violation` of a value
 *   already stored twice, and what opening a stored value throws.
 */
export async function prepareUniqueWrite(
  conn: Conn,
  catalog: StatementCatalog,
  write: UniqueWrite,
): Promise<void> {
  for (const column of write.columns) {
    await lockColumn(conn, catalog.dialect, `${column.table}.${column.codec.column}`, column.aad);
  }
  for (const column of write.columns) {
    const values = await writtenValues(conn, catalog, write, column);
    const bring = (): Promise<void> => bringToPrimary(conn, catalog, column, values);
    await (column.everyTenant ? withoutTenantScope(bring) : bring());
  }
}
