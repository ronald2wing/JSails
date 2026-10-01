/**
 * The database config store on the run's driver (SQLite in the default
 * suite, MariaDB and PostgreSQL in the database legs): the upsert contract
 * on the set name (concurrent first writes and a test transaction's rollback
 * included), whole-set replacement, the all-or-nothing write of several
 * sets, JSON fidelity, and the data sources it accepts and refuses.
 */

import assert from 'node:assert/strict';
import { after, before, beforeEach, it } from 'node:test';

import { query, transaction } from '@jsails/database';
import {
  countStatements,
  createTestDataSource,
  forEachDriver,
  matrixTestDatabase,
  storeContract,
  type TestDataSource,
} from '@jsails/database/testing';

import { ConfigError, type ConfigStore } from '../../src/index.js';
import {
  configModels,
  createDatabaseConfigStore,
  JsailsConfigEntry,
} from '../../src/database/index.js';

type Values = Awaited<ReturnType<ConfigStore['read']>> & object;

void storeContract<ConfigStore, string, Values>(
  'the database config store',
  ({ dataSource, clock }) => createDatabaseConfigStore({ dataSource, now: () => clock.now() }),
  {
    models: configModels,
    table: JsailsConfigEntry,
    keys: ['site', 'shop'],
    values: [{ title: 'A', links: { home: '/' } }, { title: 'B' }],
    read: (store, name) => store.read(name),
    upsert: (store, name, values) => store.write([{ name, values }]),
    concurrency: 8,
  },
);

void forEachDriver('createDatabaseConfigStore', () => {
  let dataSource: TestDataSource;
  before(async () => {
    dataSource = await createTestDataSource(configModels, { database: matrixTestDatabase() });
  });
  beforeEach(async () => {
    await query(JsailsConfigEntry).deleteAll();
  });
  after(() => dataSource.close());

  it('replaces a whole set and stamps updatedAt', async () => {
    let current = 1000;
    const store = createDatabaseConfigStore({ dataSource, now: () => new Date(current) });
    await store.write([{ name: 'site', values: { title: 'A', links: { home: '/' } } }]);
    current = 2000;
    await store.write([{ name: 'site', values: { title: 'B' } }]);
    assert.deepEqual(await store.read('site'), { title: 'B' });
    const rows = await JsailsConfigEntry.all().getMany();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.updatedAt.getTime(), 2000);
  });

  it('writes several sets in one statement, and all or none of them', async () => {
    const store = createDatabaseConfigStore({ dataSource });
    await store.write([{ name: 'a', values: { x: 1 } }]);
    const ledger = await countStatements(dataSource, () =>
      store.write([
        { name: 'a', values: { x: 2 } },
        { name: 'b', values: { x: 3 } },
        { name: 'b', values: { x: 4 } },
      ]),
    );
    assert.equal(ledger.count, 1);
    assert.deepEqual([await store.read('a'), await store.read('b')], [{ x: 2 }, { x: 4 }]);
    await assert.rejects(
      store.write([
        { name: 'a', values: { x: 9 } },
        { name: 'n'.repeat(121), values: { x: 9 } },
      ]),
    );
    assert.deepEqual(await store.read('a'), { x: 2 });
    await store.write([]);
  });

  it('round-trips JSON values and hands out copies', async () => {
    const store = createDatabaseConfigStore({ dataSource });
    const values = {
      text: 'é "quoted" \\ 😀',
      count: 1.5,
      off: false,
      none: null,
      list: [1, 'a', { b: [] }],
    };
    await store.write([{ name: 'fidelity', values }]);
    const read = await store.read('fidelity');
    assert.deepEqual(read, values);
    assert.notEqual(await store.read('fidelity'), read);
  });

  it('updates a set from what is stored, and creates one that is not', async () => {
    let current = 1000;
    const store = createDatabaseConfigStore({ dataSource, now: () => new Date(current) });
    await store.update('site', (stored) => ({ ...stored, title: 'A' }));
    current = 2000;
    await store.update('site', (stored) => ({ ...stored, perPage: 5 }));
    assert.deepEqual(await store.read('site'), { title: 'A', perPage: 5 });
    const rows = await JsailsConfigEntry.all().getMany();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.updatedAt.getTime(), 2000);
    await assert.rejects(
      store.update('new', () => {
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.equal(await store.read('new'), undefined, 'a failed first update leaves no row');
    assert.equal((await store.read('site'))?.['perPage'], 5);
  });

  it('keeps every one of several concurrent first updates', async () => {
    const store = createDatabaseConfigStore({ dataSource });
    const keys = Array.from({ length: 8 }, (_, index) => `key${index}`);
    await Promise.all(
      keys.map((key) => store.update('site', (stored) => ({ ...stored, [key]: 1 }))),
    );
    const values = await store.read('site');
    assert.deepEqual(Object.keys(values ?? {}).sort(), keys);
  });

  it('joins the ambient transaction', async () => {
    const store = createDatabaseConfigStore({ dataSource });
    await assert.rejects(
      transaction(dataSource, async () => {
        await store.write([{ name: 'site', values: { title: 'inside' } }]);
        assert.deepEqual(await store.read('site'), { title: 'inside' });
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.equal(await store.read('site'), undefined);
  });

  it('resolves its data source with its first call, and not before', async () => {
    let resolved = 0;
    const store = createDatabaseConfigStore({
      dataSource: async () => {
        resolved += 1;
        return dataSource;
      },
    });
    assert.equal(resolved, 0);
    assert.equal(await store.read('site'), undefined);
    assert.equal(resolved, 1);
  });

  it('refuses malformed options and a data source without its model', async () => {
    for (const options of [null, {}, { dataSource, now: 'later' }]) {
      assert.throws(
        () => createDatabaseConfigStore(options as never),
        (error: unknown) => error instanceof ConfigError && error.code === 'invalid_options',
      );
    }
    const bare = await createTestDataSource([], { database: 'memory' });
    try {
      await assert.rejects(createDatabaseConfigStore({ dataSource: bare }).read('x'), {
        code: 'data_source.not_bound',
      });
    } finally {
      await bare.close();
    }
  });
});
