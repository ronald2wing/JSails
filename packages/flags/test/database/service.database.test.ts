/**
 * The flag service over the database store and its read cache, inside
 * transactions, on the run's driver: a transaction's checks see its own
 * writes, other readers see a write with the commit and at once, a rollback
 * (of the transaction, a savepoint or a test transaction) leaves nothing
 * behind.
 */

import assert from 'node:assert/strict';
import { after, before, beforeEach, it } from 'node:test';

import { cachePlugin } from '@jsails/cache';
import { detached, query, transaction, withTestTransaction } from '@jsails/database';
import {
  countStatements,
  createTestDataSource,
  forEachDriver,
  matrixTestDatabase,
  type TestDataSource,
} from '@jsails/database/testing';
import { defineCache, type CacheServices } from 'jsails/cache';
import { runExtensions } from 'jsails/extensions';

import { createFeatureFlags, FLAGS_CACHE } from '../../src/flags.js';
import type { FeatureFlags } from '../../src/index.js';
import {
  createDatabaseFlagStore,
  flagsModels,
  JsailsFeatureFlag,
} from '../../src/database/index.js';

void forEachDriver('the flag service in a transaction', () => {
  let dataSource: TestDataSource;
  let flags: FeatureFlags;
  const runtimes: { close(): Promise<void> }[] = [];
  before(async () => {
    dataSource = await createTestDataSource(flagsModels, { database: matrixTestDatabase() });
  });
  beforeEach(async () => {
    await query(JsailsFeatureFlag).deleteAll();
    flags = createFeatureFlags(
      createDatabaseFlagStore({ dataSource: () => dataSource }),
      defineCache(await cacheServices(), FLAGS_CACHE),
    );
  });
  after(async () => {
    await dataSource.close();
    await Promise.all(runtimes.map((runtime) => runtime.close()));
  });

  async function cacheServices(): Promise<CacheServices> {
    const runtime = await runExtensions([cachePlugin({ store: 'memory' })], {
      rootDir: import.meta.dirname,
    });
    runtimes.push(runtime);
    return runtime.services;
  }

  /** What a request outside the transaction sees. */
  function elsewhere(key: string): Promise<boolean> {
    return detached(() => flags.isActive(key));
  }

  it('sees its own write, and everyone else sees it with the commit', async () => {
    await transaction(dataSource, async () => {
      await flags.activate('switch');
      assert.equal(await flags.isActive('switch'), true);
      assert.deepEqual(await flags.all(), { switch: true });
      assert.equal(await elsewhere('switch'), false, 'the old value, now cached');
    });
    assert.equal(await flags.isActive('switch'), true);
  });

  it('keeps nothing of a transaction that rolled back', async () => {
    await assert.rejects(
      transaction(dataSource, async () => {
        await flags.activate('switch');
        assert.equal(await flags.isActive('switch'), true);
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.equal(await flags.isActive('switch'), false);
  });

  it('follows a savepoint: rolled back inside, committed with the transaction', async () => {
    assert.equal(await flags.isActive('kept'), false);
    await transaction(dataSource, async () => {
      await transaction(dataSource, () => flags.activate('kept'));
      await assert.rejects(
        transaction(dataSource, async () => {
          await flags.activate('undone');
          throw new Error('boom');
        }),
        /boom/,
      );
      assert.deepEqual(await flags.all(), { kept: true });
      assert.deepEqual(await detached(() => flags.all()), {});
    });
    assert.deepEqual(await flags.all(), { kept: true });
  });

  it('sees a write under a test transaction, and nothing of it afterwards', async () => {
    assert.equal(await flags.isActive('switch'), false);
    await withTestTransaction(dataSource, async () => {
      await flags.activate('switch');
      assert.equal(await flags.isActive('switch'), true);
      await transaction(dataSource, () => flags.deactivate('switch'));
      assert.equal(await flags.isActive('switch'), false);
    });
    assert.deepEqual(await flags.all(), {});
  });

  it('reads the cache again in work that outlived its transaction', async () => {
    let finish = (): void => undefined;
    const ended = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const started = await transaction(dataSource, async () => {
      await flags.activate('switch');
      const leftover = ended.then(() => flags.isActive('switch'));
      return { leftover };
    });
    finish();
    assert.equal(await started.leftover, true);
    const ledger = await countStatements(dataSource, () => flags.isActive('switch'));
    assert.equal(ledger.count, 0);
  });
});
