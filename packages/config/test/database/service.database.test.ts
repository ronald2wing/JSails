/**
 * The config service over the database store and its read cache, inside
 * transactions, on the run's driver: a transaction's reads see its own
 * writes, other readers see a write with the commit and at once, a rollback
 * leaves nothing behind, and saves of different keys of one set keep each
 * other's whichever transactions they run in.
 */

import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, beforeEach, it } from 'node:test';

import { cachePlugin } from '@jsails/cache';
import { detached, query, transaction, withTestTransaction } from '@jsails/database';
import {
  createTestDataSource,
  forEachDriver,
  matrixTestDatabase,
  type TestDataSource,
} from '@jsails/database/testing';
import { defineCache } from 'jsails/cache';
import { runExtensions } from 'jsails/extensions';

import { CONFIG_CACHE, createConfig, type Config } from '../../src/index.js';
import {
  configModels,
  createDatabaseConfigStore,
  JsailsConfigEntry,
} from '../../src/database/index.js';
import { siteConfig } from '../fixtures.js';

void forEachDriver('the config service in a transaction', () => {
  let dataSource: TestDataSource;
  let config: Config;
  const runtimes: { close(): Promise<void> }[] = [];
  before(async () => {
    dataSource = await createTestDataSource(configModels, { database: matrixTestDatabase() });
  });
  beforeEach(async () => {
    await query(JsailsConfigEntry).deleteAll();
    const runtime = await runExtensions([cachePlugin({ store: 'memory' })], {
      rootDir: import.meta.dirname,
    });
    runtimes.push(runtime);
    config = createConfig({
      store: createDatabaseConfigStore({ dataSource: () => dataSource }),
      sets: [siteConfig],
      cache: defineCache(runtime.services, CONFIG_CACHE),
    });
  });
  after(async () => {
    await dataSource.close();
    await Promise.all(runtimes.map((runtime) => runtime.close()));
  });

  async function title(): Promise<string> {
    return (await config.get(siteConfig)).title;
  }

  for (const [name, write] of [
    ['set', () => config.set(siteConfig, { title: 'Written' })],
    ['replace', () => config.replace([{ name: 'site', values: { title: 'Written' } }])],
  ] as const) {
    it(`sees its own ${name}, and everyone else sees it with the commit`, async () => {
      await transaction(dataSource, async () => {
        await write();
        assert.equal(await title(), 'Written');
        assert.equal(await detached(title), 'My site', 'the old value, now cached');
      });
      assert.equal(await title(), 'Written');
    });

    it(`keeps nothing of a ${name} that rolled back`, async () => {
      await assert.rejects(
        transaction(dataSource, async () => {
          await write();
          assert.equal(await title(), 'Written');
          throw new Error('boom');
        }),
        /boom/,
      );
      assert.equal(await title(), 'My site');
      await withTestTransaction(dataSource, async () => {
        await write();
        assert.equal(await title(), 'Written');
      });
      assert.equal(await title(), 'My site');
    });
  }

  it('keeps a save made while another transaction holds an uncommitted one', async () => {
    let other: Promise<void> | undefined;
    await transaction(dataSource, async () => {
      await config.set(siteConfig, { title: 'First' });
      other = detached(() => config.set(siteConfig, { perPage: 42 }));
      // Long enough for a save that does not wait for this transaction to read
      // the set as it was before it; one that waits is unaffected.
      await sleep(50);
      await config.set(siteConfig, { comments: false });
    });
    await other;
    const values = await config.get(siteConfig);
    assert.deepEqual([values.title, values.perPage, values.comments], ['First', 42, false]);
  });
});
