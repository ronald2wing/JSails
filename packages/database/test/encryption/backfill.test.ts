/**
 * The backfill's verification on SQLite: a pass that saw a value under
 * another key is not clean, even when its own rewrite lost to a concurrent
 * write and changed no row, so the column is never recorded complete and the
 * other key's in-use record is never pruned. A trigger that ignores the
 * rewrite of one row stands in for the writer that won the race.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  columnRecords,
  readEncryptionLedger,
  type ColumnRecords,
} from '../../src/encryption/encryption-ledger.js';
import {
  encryptColumns,
  EncryptionErrors,
  Keyring,
  verifyEncryption,
} from '../../src/encryption/index.js';
import { resolveDatabaseConfig } from '../../src/engine/index.js';
import { JsailsDataSource } from '../../src/record/index.js';
import { pushSchema } from '../../src/schema/index.js';
import { unguarded } from '../../src/unguarded/index.js';
import { Vault } from '../conformance/encryption/fixtures/encryption-models.js';

const key = (fill: number): string => Buffer.alloc(32, fill).toString('base64');
const RING_A = Keyring.parse(`a:${key(1)}`);
const RING_BA = Keyring.parse(`b:${key(2)},a:${key(1)}`);

async function secretRecords(dataSource: JsailsDataSource): Promise<ColumnRecords> {
  const conn = await unguarded(dataSource).lease();
  try {
    return columnRecords(await readEncryptionLedger(conn, dataSource.dialect), 'enc_vaults.secret');
  } finally {
    await conn.release();
  }
}

describe('the encryption backfill', () => {
  it('does not complete a column whose stale value it saw but could not rewrite', async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'jsails-backfill-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const config = resolveDatabaseConfig({ file: join(directory, 'app.sqlite') }, { env: {} });
    await pushSchema({ config, models: [Vault] });
    const before = new JsailsDataSource({ config, models: [Vault], keyring: RING_A });
    await verifyEncryption(before);
    await Vault.create({ secret: 'one' });
    await Vault.create({ secret: 'two' });
    await before.close();

    const during = new JsailsDataSource({ config, models: [Vault], keyring: RING_BA });
    try {
      await unguarded(during).sql`
        CREATE TRIGGER lost_race BEFORE UPDATE ON enc_vaults WHEN OLD.id = 2
        BEGIN SELECT RAISE(IGNORE); END`;
      await assert.rejects(encryptColumns(during), (error: unknown) =>
        EncryptionErrors.is(error, 'backfill_raced'),
      );
      const raced = await secretRecords(during);
      assert.deepEqual([...raced.keys].toSorted(), ['a', 'b']);
      assert.ok(!raced.done.has('b'));

      await unguarded(during).sql`DROP TRIGGER lost_race`;
      const report = await encryptColumns(during);
      assert.deepEqual(
        report.columns.map((column) => column.rewritten),
        [1],
      );
      const complete = await secretRecords(during);
      assert.deepEqual([...complete.keys], ['b']);
      assert.ok(complete.done.has('b'));
    } finally {
      await during.close();
    }
  });
});
