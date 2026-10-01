/**
 * The database flag store on the run's driver (SQLite in the default suite,
 * MariaDB and PostgreSQL in the database legs): the upsert contract on
 * `(scope, key)` (concurrent first writes and a test transaction's rollback
 * included), scope isolation, `updatedAt`, the statement count, value-free
 * refusal of invalid input, and the data sources it accepts and refuses.
 */

import assert from 'node:assert/strict';
import { after, before, beforeEach, it } from 'node:test';

import { query, transaction, withTestTransaction } from '@jsails/database';
import {
  countStatements,
  createTestDataSource,
  forEachDriver,
  matrixTestDatabase,
  storeContract,
  type TestDataSource,
} from '@jsails/database/testing';

import { FeatureFlagError, type FeatureStore } from '../../src/index.js';
import {
  createDatabaseFlagStore,
  flagsModels,
  JsailsFeatureFlag,
} from '../../src/database/index.js';

interface FlagKey {
  readonly key: string;
  readonly scope?: string;
}

void storeContract<FeatureStore, FlagKey, boolean>(
  'the database flag store',
  ({ dataSource, clock }) => createDatabaseFlagStore({ dataSource, now: () => clock.now() }),
  {
    models: flagsModels,
    table: JsailsFeatureFlag,
    keys: [{ key: 'checkout' }, { key: 'checkout', scope: 'user-1' }],
    values: [true, false],
    read: async (store, { key, scope }) => (await store.get(key, scope)) ?? undefined,
    upsert: (store, { key, scope }, value) => store.set(key, value, scope),
    concurrency: 8,
    remove: (store, { key, scope }) => store.delete(key, scope),
  },
);

/** Whether a rejection is a `FeatureFlagError` carrying `code`. */
function isFlagError(code: FeatureFlagError['code']): (error: unknown) => boolean {
  return (error: unknown) => error instanceof FeatureFlagError && error.code === code;
}

void forEachDriver('createDatabaseFlagStore', () => {
  let dataSource: TestDataSource;
  before(async () => {
    dataSource = await createTestDataSource(flagsModels, { database: matrixTestDatabase() });
  });
  beforeEach(async () => {
    await query(JsailsFeatureFlag).deleteAll();
  });
  after(() => dataSource.close());

  it('stamps updatedAt on every write and keeps one row per flag', async () => {
    let current = 1000;
    const store = createDatabaseFlagStore({ dataSource, now: () => new Date(current) });
    await store.set('beta', true);
    current = 2000;
    await store.set('beta', false);
    const rows = await JsailsFeatureFlag.where({ key: 'beta', scope: '' }).getMany();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.value, false);
    assert.equal(rows[0]?.updatedAt.getTime(), 2000);
  });

  it('lists a scope and leaves the others alone', async () => {
    const store = createDatabaseFlagStore({ dataSource });
    assert.deepEqual(await store.all(), {});
    await store.set('a', true);
    await store.set('b', false);
    await store.set('a', true, 'user-1');
    await store.set('A', false, 'user-1');
    assert.deepEqual(await store.all(), { a: true, b: false });
    assert.deepEqual(await store.all('user-1'), { a: true, A: false }, 'keys are case sensitive');
    await store.delete('a');
    assert.equal(await store.get('a'), null);
    assert.equal(await store.get('a', 'user-1'), true);
    await store.delete('never set');
  });

  it('sends one statement per call', async () => {
    const store = createDatabaseFlagStore({ dataSource });
    for (const call of [
      () => store.set('a', true),
      () => store.set('a', false),
      () => store.get('a'),
      () => store.all(),
      () => store.delete('a'),
    ]) {
      assert.equal((await countStatements(dataSource, call)).count, 1);
    }
  });

  it('joins the ambient transaction', async () => {
    const store = createDatabaseFlagStore({ dataSource });
    await withTestTransaction(dataSource, async () => {
      await store.set('new-checkout', true);
      assert.equal(await store.get('new-checkout'), true);
    });
    assert.equal(await store.get('new-checkout'), null);
    await assert.rejects(
      transaction(dataSource, async () => {
        await store.set('new-checkout', true);
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.deepEqual(await store.all(), {});
  });

  it('rejects an invalid key, scope or value before any statement', async () => {
    const store = createDatabaseFlagStore({ dataSource });
    const ledger = await countStatements(dataSource, async () => {
      await assert.rejects(store.set('', true), isFlagError('invalid_key'));
      await assert.rejects(store.set('nul\u0000', true), isFlagError('invalid_key'));
      await assert.rejects(store.get('ok', '\ud800'), isFlagError('invalid_scope'));
      await assert.rejects(store.set('ok', 'yes' as never), isFlagError('invalid_value'));
      await assert.rejects(store.get('ok', ''), isFlagError('invalid_scope'));
    });
    assert.equal(ledger.count, 0);
  });

  it('resolves its data source with its first call, and not before', async () => {
    let resolved = 0;
    const store = createDatabaseFlagStore({
      dataSource: async () => {
        resolved += 1;
        return dataSource;
      },
    });
    assert.equal(resolved, 0);
    await store.set('lazy', true);
    assert.equal(await store.get('lazy'), true);
    assert.equal(resolved, 2);
  });

  it('refuses malformed options and a data source without its model', async () => {
    assert.throws(() => createDatabaseFlagStore(null as never), TypeError);
    assert.throws(() => createDatabaseFlagStore({} as never), TypeError);
    assert.throws(() => createDatabaseFlagStore({ dataSource, now: 'later' as never }), TypeError);
    const bare = await createTestDataSource([], { database: 'memory' });
    try {
      await assert.rejects(createDatabaseFlagStore({ dataSource: bare }).get('x'), {
        code: 'data_source.not_bound',
      });
    } finally {
      await bare.close();
    }
  });
});
