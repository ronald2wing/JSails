/**
 * The encryption boot check: can this process read and write every
 * encrypted column of its data source, and is no column left half migrated?
 *
 * It first records the keyring's primary as in use for every encrypted
 * column (once per key: the record is skipped when it exists), so a key is
 * always recorded before the process seals anything under it. Then, per
 * column:
 *
 * - a key id recorded in use that the ring lacks is
 *   `column_encryption.key_not_in_ring`: values sealed under it would fail
 *   to open;
 * - a column without `acceptPlaintext` and without a completion record (a
 *   finished `db:encrypt`, or creation by the push) is
 *   `column_encryption.backfill_incomplete`: it may still hold plaintext
 *   that would fail closed on read;
 * - a column that still accepts plaintext after a completion is a warning:
 *   the migration mode is no longer needed.
 *
 * Encrypted columns with no keyring are `column_encryption.missing_keyring`
 * in every environment, since they can be neither read nor written. The
 * other problems are fatal outside development and test, and returned
 * there. A database that was never pushed has no ledger: nothing is
 * recorded, and every column without `acceptPlaintext` is incomplete.
 */

import type { JsailsError } from 'jsails/errors';

import type { Conn } from '../engine/contract.js';
import { internalsOf, type JsailsDataSource } from '../record/data-source.js';
import { introspect } from '../schema/introspect.js';
import { SCHEMA_META_TABLE, writeMeta } from '../schema/schema-ledger.js';
import { detached } from '../transaction/transaction-scope.js';
import { encryptedColumns } from './encrypted-columns.js';
import {
  columnRecords,
  keyInUseKey,
  readEncryptionLedger,
  type EncryptionLedger,
} from './encryption-ledger.js';
import { EncryptionErrors } from './encryption-errors.js';

/** Options of {@link verifyEncryption}. */
export interface VerifyEncryptionOptions {
  /** The environment the process runs in. Default `production`, where a problem is fatal. */
  readonly environment?: string;
}

/** A column that is fine to run with but should change. */
export interface EncryptionWarning {
  /** `accepts_plaintext`: the column still accepts plaintext after its backfill completed. */
  readonly code: 'accepts_plaintext';
  readonly table: string;
  readonly column: string;
}

/** The outcome of {@link verifyEncryption}. */
export interface EncryptionVerification {
  /** The problems found; empty when every column is ready (always, outside development and test). */
  readonly problems: readonly JsailsError[];
  readonly warnings: readonly EncryptionWarning[];
}

const LENIENT_ENVIRONMENTS: ReadonlySet<string> = new Set(['development', 'test']);

async function ledgerOf(
  conn: Conn,
  dataSource: JsailsDataSource,
): Promise<EncryptionLedger | undefined> {
  const live = await introspect(conn, dataSource.dialect, [SCHEMA_META_TABLE]);
  if (live.tables.length === 0) return undefined;
  return readEncryptionLedger(conn, dataSource.dialect);
}

/**
 * Check the encrypted columns of `dataSource` against its keyring and the
 * schema ledger (see the module header).
 *
 * @throws `column_encryption.missing_keyring` in every environment, and
 *   outside development and test the first of `key_not_in_ring` and
 *   `backfill_incomplete`.
 */
export async function verifyEncryption(
  dataSource: JsailsDataSource,
  options: VerifyEncryptionOptions = {},
): Promise<EncryptionVerification> {
  const environment = options.environment ?? 'production';
  const internals = internalsOf(dataSource);
  const columns = encryptedColumns(dataSource.models);
  if (columns.length === 0) return Object.freeze({ problems: [], warnings: [] });
  const { keyring } = internals;
  if (keyring === undefined) {
    throw new EncryptionErrors.Error('missing_keyring', {
      model: (columns[0] as (typeof columns)[number]).spec.name,
    });
  }
  const engine = await internals.engine();
  const ledger = await detached(async () => {
    const conn = await engine.lease();
    try {
      const read = await ledgerOf(conn, dataSource);
      if (read === undefined) return undefined;
      for (const column of columns) {
        if (!columnRecords(read, column.location).keys.has(keyring.primaryId)) {
          await writeMeta(
            conn,
            dataSource.dialect,
            keyInUseKey(column.location, keyring.primaryId),
            new Date().toISOString(),
          );
        }
      }
      return read;
    } finally {
      await conn.release();
    }
  });
  const problems: JsailsError[] = [];
  const warnings: EncryptionWarning[] = [];
  for (const column of columns) {
    const names = { table: column.spec.table, column: column.column.column };
    const records = ledger === undefined ? undefined : columnRecords(ledger, column.location);
    if (records !== undefined && [...records.keys].some((id) => !keyring.has(id))) {
      problems.push(new EncryptionErrors.Error('key_not_in_ring', names));
    }
    const complete = records !== undefined && records.done.size > 0;
    if (column.column.encrypted?.acceptPlaintext === true) {
      if (complete) warnings.push(Object.freeze({ code: 'accepts_plaintext', ...names }));
    } else if (!complete) {
      problems.push(new EncryptionErrors.Error('backfill_incomplete', names));
    }
  }
  if (problems.length > 0 && !LENIENT_ENVIRONMENTS.has(environment)) throw problems[0];
  return Object.freeze({ problems: Object.freeze(problems), warnings: Object.freeze(warnings) });
}
