/**
 * The driver matrix against the run's real server: on each CI leg a created
 * database exists there, takes connections, is apart from another, and is
 * gone after the lifecycle. The default suite, on SQLite, only checks the
 * driver it targets.
 */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createEngine, resolveDatabaseConfig } from '../../src/engine/index.js';
import {
  createMatrixDatabase,
  forEachDriver,
  matrixServer,
  matrixServerUrl,
  type MatrixLifecycle,
} from '../../src/testing/index.js';

/** A lifecycle the test runs by hand, to observe what cleanup did. */
function manualLifecycle(): MatrixLifecycle & { run(): Promise<void> } {
  const callbacks: (() => unknown)[] = [];
  return {
    after: (callback) => {
      callbacks.push(callback);
    },
    run: async () => {
      for (const callback of callbacks) await callback();
    },
  };
}

/** The rows of one statement in `database` on the run's server. */
async function query(database: string, sql: string): Promise<readonly object[]> {
  const env = { DATABASE_URL: matrixServerUrl(matrixServer(), database) };
  const engine = await createEngine(resolveDatabaseConfig({}, { env }));
  try {
    const conn = await engine.lease();
    try {
      return (await conn.query(sql, [], { origin: 'test' })).rows;
    } finally {
      await conn.release();
    }
  } finally {
    await engine.close();
  }
}

async function exists(database: string): Promise<boolean> {
  const { type, database: administrative } = matrixServer();
  const sql =
    type === 'postgres'
      ? `SELECT 1 AS found FROM pg_database WHERE datname = '${database}'`
      : `SELECT 1 AS found FROM information_schema.schemata WHERE schema_name = '${database}'`;
  return (await query(administrative, sql)).length === 1;
}

void forEachDriver('driver matrix', ({ driver }) => {
  it('targets the driver this run names', () => {
    const expected =
      process.env.JSAILS_TEST_SUITE === 'database' ? process.env.DATABASE_TYPE : 'sqlite';
    assert.equal(driver, expected);
  });
});

void forEachDriver(
  'a matrix database',
  () => {
    it('is created for the caller and removed afterwards', async () => {
      const lifecycle = manualLifecycle();
      const database = await createMatrixDatabase(lifecycle);
      assert.match(database, /^jsails_m_[0-9a-f]{12}_test$/);
      assert.equal(await exists(database), true);
      await query(database, 'CREATE TABLE matrix_items (id INTEGER NOT NULL)');

      await lifecycle.run();
      assert.equal(await exists(database), false);
    });

    it('is apart from every other', async (t) => {
      const first = await createMatrixDatabase(t);
      const second = await createMatrixDatabase(t, 'other');
      assert.match(second, /_other$/);
      await query(first, 'CREATE TABLE matrix_items (id INTEGER NOT NULL)');
      await assert.rejects(query(second, 'SELECT id FROM matrix_items'));
    });
  },
  { drivers: ['mariadb', 'postgres'] },
);
