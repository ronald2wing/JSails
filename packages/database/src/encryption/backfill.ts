/**
 * The encryption backfill behind `jsails db:encrypt`: rewrite every stored
 * value of the encrypted columns that is not yet an envelope under the
 * keyring's primary key, so plaintext left by a migration and envelopes of
 * an older key are gone, and record that the column is complete.
 *
 * Per column it records the primary as in use first, then walks the table
 * in primary-key order in batches over the raw stored bytes. A value that is
 * already a primary envelope is left alone; any other non-null value is
 * resealed by the column's seal layer (what an envelope of another ring key
 * holds, or plaintext the column accepts; anything else fails the run),
 * below the data contract and enum, which neither change what it holds nor
 * have to accept it, and written back by a conditional set-form `UPDATE` whose
 * condition is the primary key and the old bytes, so a value a concurrent
 * write replaced in the meantime is never overwritten. Each batch is one
 * transaction that also saves the cursor, so an interrupted run resumes
 * where it stopped, and holds the lock of a unique column against concurrent
 * writes of the same values (`unique-writes.ts`); one a deadlock or another
 * transient failure ended runs again. The statements go through the guarded compile with the
 * tenant scope off (every tenant's rows are rewritten, and the query ledger
 * records the opt-out); no hook, effect or change record runs, since the
 * application value does not change.
 *
 * A verification pass then walks the whole table again and must find no
 * value that is not a primary envelope, whether or not its rewrite landed
 * (one that lost to a concurrent write may have left another key's envelope
 * behind); if concurrent writers still sealed values under
 * another key it rewrites them and tries again, three times at most, then
 * stops with `column_encryption.backfill_raced`. Two rows whose equal values
 * a unique index told apart only by their stored forms stop it with
 * `column_encryption.duplicate_values`. On success the column's
 * completion under the primary is recorded, its cursor removed, and every
 * other key id's in-use record pruned: the ring may then drop those keys.
 */

import { introspect } from '../schema/introspect.js';
import { SCHEMA_META_TABLE, writeMeta } from '../schema/schema-ledger.js';
import { reportedName } from '../codec/codec-errors.js';
import type { CodecColumn, ModelCodecs } from '../codec/model-codecs.js';
import type { SealLayer } from '../codec/seal-provider.js';
import type { Conn, Dialect, SqlValue } from '../engine/contract.js';
import { isDatabaseError } from '../engine/database-error.js';
import type { Predicate } from '../engine/statement.js';
import { keysetAfter, keysetOrder, keysetTerms, type SortTerm } from '../query/keyset.js';
import { internalsOf, type JsailsDataSource } from '../record/data-source.js';
import { and, col, eq, select, TRUE, update } from '../statement/builders.js';
import { executeStatement } from '../statement/guarded-compile.js';
import type { StatementCatalog } from '../statement/statement-catalog.js';
import { withoutTenantScope } from '../statement/tenant-scope.js';
import { transaction } from '../transaction/run-transaction.js';
import { detached } from '../transaction/transaction-scope.js';
import { encryptedColumns, type EncryptedColumn } from './encrypted-columns.js';
import {
  columnRecords,
  cursorKey,
  deleteRecords,
  doneKey,
  keyInUseKey,
  readEncryptionLedger,
} from './encryption-ledger.js';
import { EncryptionErrors } from './encryption-errors.js';
import { parseEnvelope } from './envelope.js';
import { lockUniqueColumn } from './unique-writes.js';

/** Options of {@link encryptColumns}. */
export interface EncryptColumnsOptions {
  /** Only these models (by name); every model with encrypted columns when unset. */
  readonly models?: readonly string[];
  /** Rows per batch and transaction. Default 500, at most 10,000. */
  readonly batchSize?: number;
}

/** What the backfill did to one column. */
export interface EncryptedColumnReport {
  readonly model: string;
  readonly table: string;
  readonly column: string;
  /** Values rewritten under the primary, over every pass. */
  readonly rewritten: number;
  /** Walks over the table: the first, then one or more verifications. */
  readonly passes: number;
}

/** What {@link encryptColumns} did. */
export interface EncryptReport {
  /** The key id every value of the columns is now sealed under. */
  readonly primaryKeyId: string;
  readonly columns: readonly EncryptedColumnReport[];
}

const DEFAULT_BATCH = 500;
const MAX_BATCH = 10_000;
const MAX_VERIFICATIONS = 3;
/** Runs of a batch that a deadlock or another transient failure ends. */
const BATCH_ATTEMPTS = 5;

/** One encoded cursor value: tagged, so a bigint or bytes survive JSON. */
type CursorValue =
  null | boolean | number | string | { readonly bigint: string } | { readonly bytes: string };

function encodeCursor(values: readonly SqlValue[]): string {
  return JSON.stringify(
    values.map((value): CursorValue => {
      if (typeof value === 'bigint') return { bigint: value.toString() };
      if (value instanceof Uint8Array) return { bytes: Buffer.from(value).toString('hex') };
      return value;
    }),
  );
}

function decodeCursor(text: string): SqlValue[] | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return undefined;
    return parsed.map((value: CursorValue): SqlValue => {
      if (value !== null && typeof value === 'object') {
        return 'bigint' in value
          ? BigInt(value.bigint)
          : new Uint8Array(Buffer.from(value.bytes, 'hex'));
      }
      return value;
    });
  } catch {
    // A cursor that does not parse is one this code never wrote: start over.
    return undefined;
  }
}

/** The column, primary key and order of one backfill walk. */
interface Walk {
  readonly target: EncryptedColumn;
  readonly codecs: ModelCodecs;
  readonly codec: CodecColumn;
  readonly keys: readonly CodecColumn[];
  readonly terms: readonly SortTerm[];
  readonly table: string;
}

function walkOf(catalog: StatementCatalog, target: EncryptedColumn): Walk {
  const codecs: ModelCodecs = catalog.codecs(target.model);
  const codec = codecs.property(target.column.property) as CodecColumn;
  const keys = codecs.spec.primaryKey.map((property) => codecs.property(property) as CodecColumn);
  return { target, codecs, codec, keys, terms: keysetTerms(codecs, []), table: codecs.spec.table };
}

function sealedUnder(value: SqlValue, keyId: string): boolean {
  return value instanceof Uint8Array && parseEnvelope(value)?.keyId === keyId;
}

interface PassResult {
  /** Values that were not a primary envelope when read. */
  readonly found: number;
  /** Those this pass rewrote; the rest lost to a concurrent write. */
  readonly rewritten: number;
}

/**
 * One walk over the table from `start` (the beginning when unset), saving
 * the cursor after each batch when `cursorKeyName` is given.
 */
async function walkPass(
  dataSource: JsailsDataSource,
  walk: Walk,
  primaryId: string,
  batchSize: number,
  start: readonly SqlValue[] | undefined,
  cursorKeyName: string | undefined,
): Promise<PassResult> {
  const internals = internalsOf(dataSource);
  const { catalog } = internals;
  const engine = await internals.engine();
  const dialect: Dialect = dataSource.dialect;
  const { table, codec, keys, terms } = walk;
  const names = { table, column: codec.column };
  const seal = codec.seal as SealLayer;
  let cursor = start;
  let found = 0;
  let rewritten = 0;
  for (;;) {
    const where: Predicate =
      cursor === undefined ? TRUE : keysetAfter(terms, cursor, table, dialect);
    const walkBatch = async () => {
      const conn = await engine.lease();
      try {
        let stale = 0;
        let resealed = 0;
        await lockUniqueColumn(conn, walk.codecs, codec.property);
        const { rows } = await executeStatement(
          conn,
          catalog,
          select(table, {
            columns: [...keys, codec].map((column) => ({
              column: col(table, column.column),
              as: column.column,
            })),
            where,
            orderBy: keysetOrder(terms, table),
            limit: batchSize,
          }),
        );
        for (const row of rows) {
          const stored = row[codec.column] ?? null;
          if (stored === null || sealedUnder(stored, primaryId)) continue;
          stale += 1;
          const sealed = seal.reseal(stored);
          const condition = and(
            ...keys.map((key) => eq(col(table, key.column), row[key.column] ?? null)),
            eq(col(table, codec.column), stored),
          );
          const result = await executeStatement(
            conn,
            catalog,
            update(table, [{ column: codec.column, value: sealed }], condition),
          );
          resealed += result.affected;
        }
        const last = rows.at(-1);
        const next = last === undefined ? undefined : keys.map((key) => last[key.column] ?? null);
        if (cursorKeyName !== undefined && next !== undefined) {
          await writeMeta(conn, dialect, cursorKeyName, encodeCursor(next));
        }
        return { size: rows.length, next, stale, resealed };
      } finally {
        await conn.release();
      }
    };
    const batch = await transaction(dataSource, walkBatch, {
      retry: { attempts: BATCH_ATTEMPTS },
    }).catch((error: unknown) => {
      if (!isDatabaseError(error, 'unique_violation')) throw error;
      throw new EncryptionErrors.Error('duplicate_values', names, { cause: error });
    });
    found += batch.stale;
    rewritten += batch.resealed;
    if (batch.size < batchSize || batch.next === undefined) return { found, rewritten };
    cursor = batch.next;
  }
}

async function withMeta<T>(
  dataSource: JsailsDataSource,
  fn: (conn: Conn) => Promise<T>,
): Promise<T> {
  const engine = await internalsOf(dataSource).engine();
  const conn = await engine.lease();
  try {
    return await fn(conn);
  } finally {
    await conn.release();
  }
}

async function backfillColumn(
  dataSource: JsailsDataSource,
  walk: Walk,
  primaryId: string,
  batchSize: number,
): Promise<EncryptedColumnReport> {
  const { location, spec, column } = walk.target;
  const dialect = dataSource.dialect;
  const names = { table: spec.table, column: column.column };
  const resume = await withMeta(dataSource, async (conn) => {
    const records = columnRecords(await readEncryptionLedger(conn, dialect), location);
    if (!records.keys.has(primaryId)) {
      await writeMeta(conn, dialect, keyInUseKey(location, primaryId), new Date().toISOString());
    }
    const saved = records.cursors.get(primaryId);
    return saved === undefined ? undefined : decodeCursor(saved);
  });
  const cursorName = cursorKey(location, primaryId);
  let rewritten = (await walkPass(dataSource, walk, primaryId, batchSize, resume, cursorName))
    .rewritten;
  let passes = 1;
  for (;;) {
    const verification = await walkPass(
      dataSource,
      walk,
      primaryId,
      batchSize,
      undefined,
      undefined,
    );
    passes += 1;
    rewritten += verification.rewritten;
    if (verification.found === 0) break;
    if (passes > MAX_VERIFICATIONS) throw new EncryptionErrors.Error('backfill_raced', names);
  }
  await withMeta(dataSource, async (conn) => {
    const records = columnRecords(await readEncryptionLedger(conn, dialect), location);
    await writeMeta(conn, dialect, doneKey(location, primaryId), new Date().toISOString());
    await deleteRecords(conn, dialect, [
      cursorName,
      ...[...records.keys].filter((id) => id !== primaryId).map((id) => keyInUseKey(location, id)),
    ]);
  });
  return Object.freeze({
    model: spec.name,
    table: spec.table,
    column: column.column,
    rewritten,
    passes,
  });
}

/**
 * Seal every value of the encrypted columns of `dataSource` under its
 * keyring's primary key and record each column complete (see the module
 * header).
 *
 * @throws `column_encryption.invalid_options`, `unknown_model` for a name
 *   with no encrypted column, `missing_keyring`, `not_pushed` for a database
 *   without the schema ledger, `backfill_raced`, `duplicate_values`, and a
 *   stored value's `decryption_failed` or `unknown_key`.
 */
export async function encryptColumns(
  dataSource: JsailsDataSource,
  options: EncryptColumnsOptions = {},
): Promise<EncryptReport> {
  if (options === null || typeof options !== 'object') {
    throw new EncryptionErrors.Error('invalid_options', { field: 'options' });
  }
  const batchSize = options.batchSize ?? DEFAULT_BATCH;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH) {
    throw new EncryptionErrors.Error('invalid_options', { field: 'batchSize' });
  }
  const internals = internalsOf(dataSource);
  internals.assertOpen();
  let columns = encryptedColumns(dataSource.models);
  if (options.models !== undefined) {
    if (!Array.isArray(options.models)) {
      throw new EncryptionErrors.Error('invalid_options', { field: 'models' });
    }
    for (const name of options.models as readonly unknown[]) {
      if (typeof name !== 'string') {
        throw new EncryptionErrors.Error('invalid_options', { field: 'models' });
      }
      if (!columns.some((column) => column.spec.name === name)) {
        throw new EncryptionErrors.Error('unknown_model', { model: reportedName(name) });
      }
    }
    const wanted = new Set(options.models);
    columns = columns.filter((column) => wanted.has(column.spec.name));
  }
  const { keyring } = internals;
  const first = columns[0];
  if (first === undefined) {
    // Nothing to seal: the report names the primary when there is a keyring.
    return Object.freeze({ primaryKeyId: keyring?.primaryId ?? '', columns: Object.freeze([]) });
  }
  if (keyring === undefined) {
    throw new EncryptionErrors.Error('missing_keyring', { model: first.spec.name });
  }
  return detached(() =>
    withoutTenantScope(async () => {
      await withMeta(dataSource, async (conn) => {
        const live = await introspect(conn, dataSource.dialect, [SCHEMA_META_TABLE]);
        if (live.tables.length === 0) throw new EncryptionErrors.Error('not_pushed');
      });
      const reports: EncryptedColumnReport[] = [];
      for (const column of columns) {
        reports.push(
          await backfillColumn(
            dataSource,
            walkOf(internals.catalog, column),
            keyring.primaryId,
            batchSize,
          ),
        );
      }
      return Object.freeze({
        primaryKeyId: keyring.primaryId,
        columns: Object.freeze(reports),
      });
    }),
  );
}
