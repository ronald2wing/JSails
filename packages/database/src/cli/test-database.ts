/**
 * The database work of `jsails test` for a schema config: which database the
 * environment selects, and bringing that database's schema up to date, after
 * the test-database guard.
 *
 * The guard needs a test name, as the server reports it, and the harness's
 * marker. `jsails test` writes the marker only on a database that holds no
 * table yet: one with tables and no marker was not made for tests, whatever
 * its name.
 */

import { createEngine } from '../engine/create-engine.js';
import type { DatabaseConfig } from '../engine/config.js';
import { introspect } from '../schema/introspect.js';
import { pushSchema } from '../schema/push-schema.js';
import { markTestDatabase } from '../schema/test-guard.js';
import {
  commandDatabase,
  commandSource,
  type PrepareTestOptions,
  type SchemaCommandConfig,
  type SchemaCommandIo,
  type SelectedDatabase,
} from './schema-commands.js';

/** The database the environment selects. */
export function testTarget(
  config: Pick<SchemaCommandConfig, 'database'>,
  io: SchemaCommandIo,
): Promise<SelectedDatabase> {
  const database = commandDatabase(config, io);
  return Promise.resolve({
    dialect: database.dialect,
    database: database.file ?? database.connection?.database ?? '',
  });
}

/** Mark a test database that holds no table yet. */
async function markEmptyDatabase(config: DatabaseConfig): Promise<void> {
  const engine = await createEngine(config, { purpose: 'migration' });
  try {
    const conn = await engine.lease();
    try {
      const live = await introspect(conn, engine.dialect);
      if (live.tables.length === 0) await markTestDatabase(conn);
    } finally {
      await conn.release();
    }
  } finally {
    await engine.close();
  }
}

/**
 * Push the schema, destructive changes included.
 *
 * @throws `schema.non_test_database` and `schema.unmarked_test_database`
 *   unless `allowNonTestDatabase`.
 */
export async function prepareTestDatabase(
  config: SchemaCommandConfig,
  options: PrepareTestOptions,
  io: SchemaCommandIo,
): Promise<void> {
  const source = await commandSource(config, io);
  if (!options.allowNonTestDatabase) await markEmptyDatabase(source.config);
  await pushSchema(source, {
    approve: 'all',
    environment: options.allowNonTestDatabase ? 'development' : 'test',
    owner: config.owner,
  });
}
