/**
 * `openLegacyEntities`: the failed-job history of a process without a
 * `database()` plugin, on every driver. A record the application's bridge
 * wrote reads back the same through it, its instant included, and the other
 * way round; opening connects to nothing, and a set the application attached
 * is refused.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';

import { executeSchemaPlan, reconcileDataSource } from 'jsails';
import { legacyEntities } from 'jsails/database';
import { createDatabaseFailedJobHistory, failedJobEntities } from 'jsails/jobs';

import { openLegacyEntities } from '../../src/cli/index.js';
import { dataSourceHost } from '../../src/legacy/data-source-host.js';
import { resolveDatabaseConfig, type DatabaseOptions } from '../../src/engine/index.js';
import { JsailsDataSource } from '../../src/index.js';
import {
  createMatrixDatabase,
  forEachDriver,
  lastInFirstOut,
  matrixDriver,
  matrixServer,
  matrixServerUrl,
} from '../../src/testing/index.js';

interface Place {
  readonly database: DatabaseOptions;
  readonly root: string;
  readonly env: Readonly<Record<string, string>>;
}

/** A database that a second connection can reach. */
async function place(lifecycle: ReturnType<typeof lastInFirstOut>): Promise<Place> {
  const root = mkdtempSync(join(tmpdir(), 'jsails-opened-legacy-'));
  lifecycle.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
  const env: Record<string, string> = {};
  if (matrixDriver() !== 'sqlite') {
    env.DATABASE_URL = matrixServerUrl(matrixServer(), await createMatrixDatabase(lifecycle));
  }
  return { database: { file: 'app.sqlite' }, root, env };
}

/** The application: a data source with the failed-job table, through its own set. */
async function application(t: TestContext) {
  const lifecycle = lastInFirstOut(t);
  const at = await place(lifecycle);
  const dataSource = new JsailsDataSource({
    config: resolveDatabaseConfig(at.database, at),
    models: [],
  });
  lifecycle.after(() => dataSource.close());
  const legacy = legacyEntities(failedJobEntities);
  const detach = await legacy.attach(dataSourceHost(dataSource));
  lifecycle.after(detach);
  const typeorm = legacy.getDataSource();
  const plan = await reconcileDataSource({
    getModelSchema: () => typeorm.getModelSchema(),
    getLiveSchema: () => typeorm.getLiveSchema({ onlyTables: ['jsails_failed_job'] }),
  });
  await executeSchemaPlan(typeorm, plan.operations);
  return { ...at, legacy, typeorm };
}

const FAILED = Object.freeze({
  queue: 'default',
  name: 'sendEmail',
  data: { to: 'reader', nested: [1, null, true] },
  attempts: 3,
  failedAt: new Date('2026-03-04T05:06:07.000Z'),
  error: { name: 'Error', message: 'refused' },
});

void forEachDriver('openLegacyEntities', () => {
  it('a failed-job history reads what the application wrote, and the reverse', async (t) => {
    const { database, root, env, typeorm } = await application(t);
    const inApp = createDatabaseFailedJobHistory({ dataSource: typeorm });
    await inApp.record(FAILED);

    const history = createDatabaseFailedJobHistory({
      open: () => openLegacyEntities(legacyEntities(failedJobEntities), { database, root, env }),
    });
    const [read] = await history.list();
    assert.equal(read?.failedAt.toISOString(), FAILED.failedAt.toISOString());
    assert.deepEqual(read.data, FAILED.data);
    assert.deepEqual(await inApp.list(), [read]);
    await history.record({ ...FAILED, name: 'second' });
    await history.close?.();
    assert.deepEqual((await inApp.list()).map(({ name }) => name).sort(), ['second', 'sendEmail']);
  });

  it('opens nothing before the first statement, and closes with none', async () => {
    const opened = await openLegacyEntities(legacyEntities(failedJobEntities), {
      database: {
        dialect: matrixDriver() === 'sqlite' ? 'mariadb' : matrixDriver(),
        host: '127.0.0.1',
        port: 9,
        user: 'app',
        database: 'app',
      },
      root: tmpdir(),
      env: {},
    });
    assert.equal(opened.dataSource.isInitialized, true);
    await opened.close();
    assert.equal(opened.dataSource.isInitialized, false);
  });

  it('refuses a set that is attached', async (t) => {
    const { database, root, env, legacy } = await application(t);
    await assert.rejects(openLegacyEntities(legacy, { database, root, env }), {
      code: 'legacy_entities.already_attached',
    });
  });
});
