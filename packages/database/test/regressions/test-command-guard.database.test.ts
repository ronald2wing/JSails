/**
 * Audit finding "`jsails test` non-test-database guard checks the configured
 * database, but a `url` overrides it at connect time": options naming a
 * `*_test` database with a `DATABASE_URL` that selects another database must
 * not reach the destructive reconcile. The guard asks the server which
 * database it is connected to. SQLite has no url; its file check is tested
 * beside the commands.
 */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { defineSchemaConfig, SCHEMA_CONFIG } from '../../src/cli/index.js';
import { createEngine, resolveDatabaseConfig } from '../../src/engine/index.js';
import { column, defineTable } from '../../src/model/index.js';
import { introspect } from '../../src/schema/introspect.js';
import {
  createMatrixDatabase,
  forEachDriver,
  matrixServer,
  matrixServerUrl,
} from '../../src/testing/index.js';

const Guarded = defineTable({ table: 'regression_guarded', columns: { name: column.string(20) } });

void forEachDriver(
  'jsails test database guard',
  () => {
    it('refuses a url that selects a non-test database behind a *_test database name', async (t) => {
      const server = matrixServer();
      const production = await createMatrixDatabase(t, 'prod');
      const env = { DATABASE_URL: matrixServerUrl(server, production) };
      const commands = defineSchemaConfig({
        database: {
          dialect: server.type,
          host: server.host,
          port: server.port,
          user: server.username,
          database: 'shop_test',
        },
        models: [Guarded],
      })[SCHEMA_CONFIG];
      const io = { configPath: 'jsails.database.js', env, stdout: () => undefined };

      await assert.rejects(commands.prepareTest({ allowNonTestDatabase: false }, io), {
        code: 'schema.non_test_database',
      });
      const engine = await createEngine(resolveDatabaseConfig({}, { env }));
      try {
        const conn = await engine.lease();
        try {
          assert.deepEqual((await introspect(conn, engine.dialect)).tables, []);
        } finally {
          await conn.release();
        }
      } finally {
        await engine.close();
      }
    });
  },
  { drivers: ['mariadb', 'postgres'] },
);
