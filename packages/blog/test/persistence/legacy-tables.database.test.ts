/**
 * The blog's TypeORM entities on every driver, through the legacy entity
 * bridge as an app attaches them: every table is created, JSON columns
 * round-trip, and a repository transaction rolls back.
 */

import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';

import { database } from '@jsails/database';
import {
  createMatrixDatabase,
  forEachDriver,
  lastInFirstOut,
  matrixDriver,
  matrixServer,
  matrixServerUrl,
} from '@jsails/database/testing';
import { executeSchemaPlan, reconcileDataSource } from 'jsails';
import { legacyEntities } from 'jsails/database';
import { testPlugin } from 'jsails/testing';

import { blogEntities, createDatabaseBlogRepository } from '../../src/persistence/index.js';

/** The blog's tables in a database of the test's own. */
async function openBlogTables(t: TestContext) {
  const lifecycle = lastInFirstOut(t);
  const server = matrixDriver() !== 'sqlite';
  const env = server
    ? { DATABASE_URL: matrixServerUrl(matrixServer(), await createMatrixDatabase(lifecycle)) }
    : undefined;
  const legacy = legacyEntities(blogEntities);
  const run = await testPlugin(
    database({ ...(server ? {} : { file: ':memory:' }), legacyEntities: legacy }),
    env === undefined ? {} : { env },
  );
  lifecycle.after(() => run.close());
  const dataSource = legacy.getDataSource();
  const tables = blogEntities.map((entity) => dataSource.getMetadata(entity).tableName);
  const liveSchema = () => dataSource.getLiveSchema({ onlyTables: tables });
  const plan = await reconcileDataSource({
    getModelSchema: () => dataSource.getModelSchema(),
    getLiveSchema: liveSchema,
  });
  await executeSchemaPlan(dataSource, plan.operations);
  return { legacy, tables, liveSchema };
}

void forEachDriver('the blog tables on the legacy bridge', () => {
  it('creates the table of every entity', async (t) => {
    const { tables, liveSchema } = await openBlogTables(t);
    const live = new Set((await liveSchema()).tables.map((table) => table.name));
    assert.deepEqual(
      tables.filter((table) => !live.has(table)),
      [],
    );
  });

  it('round-trips JSON columns and rolls a repository transaction back', async (t) => {
    const { legacy } = await openBlogTables(t);
    const repository = createDatabaseBlogRepository({ getDataSource: legacy.getDataSource });
    const created = await repository.createCategory({ name: 'News', slug: 'news' });
    assert.equal((await repository.getCategoryBySlug('news'))?.id, created.id);
    const value = { nested: ['a', 1, null, { deep: true }], text: 'ünïcode "quoted"' };
    await repository.setSetting('site', value);
    assert.deepEqual((await repository.getSetting('site'))?.value, value);
    const menu = await repository.createMenu({ name: 'Main', location: 'header', items: [] });
    assert.deepEqual((await repository.getMenu(menu.id))?.items, []);
    const failure = new Error('roll back');
    await assert.rejects(
      repository.transaction(async (inside) => {
        await inside.setSetting('site', 'changed');
        assert.equal((await inside.getSetting('site'))?.value, 'changed');
        throw failure;
      }),
      failure,
    );
    assert.deepEqual((await repository.getSetting('site'))?.value, value);
  });
});
