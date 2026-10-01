/**
 * `db:push`'s data migrations: they run on the legacy data source after the
 * tables are reconciled, on every push, in declaration order, with no ledger.
 *
 * Uses a real SQLite file through a temporary config module, the same
 * `runDbPush` path a user exercises. The migrations write to a table of the
 * data layer, on the connection both sides share.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

import { runDbDiff, runDbPush, type DbPushCommandOptions } from '../../../src/cli/commands/db.js';

/** The environment the in-process commands run in. */
const COMMAND_ENV = { JSAILS_ENV: 'development', NODE_ENV: 'development' } as const;

const PUSH: DbPushCommandOptions = {
  approve: [],
  approveAll: false,
  release: false,
  strict: false,
  json: false,
  allowDestructive: false,
};

const tmpRoot = mkdtempSync(
  join(fileURLToPath(new URL('../..', import.meta.url)), 'db-push-data-'),
);

after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

/** The rows of a query, as arrays of values in column order. */
function readSqliteRow(dbPath: string, sql: string): unknown[][] {
  const db = new DatabaseSync(dbPath);
  try {
    return db
      .prepare(sql)
      .all()
      .map((row) => Object.values(row));
  } finally {
    db.close();
  }
}

/**
 * Write a config module of one `notes` table, the failed-job entity and a
 * `dataMigrations` map. `migrations` is the raw JS source for the map body.
 * Returns the config and database file paths.
 */
function writeConfig(name: string, migrations: string): { configPath: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpRoot, `${name}-`));
  const dbPath = join(dir, 'data.db');
  const content = [
    `import { appendFileSync } from 'node:fs';`,
    `import { column, defineTable } from '@jsails/database/model';`,
    `import { defineSchemaConfig } from '@jsails/database/schema';`,
    `import { defineLegacyDataMigration } from 'jsails';`,
    `import { legacyEntities, transaction } from 'jsails/database';`,
    `import { failedJobEntities } from 'jsails/jobs';`,
    `const Note = defineTable({ table: 'notes', columns: { kind: column.string(20) } });`,
    `export const dataMigrations = { ${migrations} };`,
    `export default defineSchemaConfig({ database: { file: ${JSON.stringify(dbPath)} }, models: [Note], legacyEntities: legacyEntities(failedJobEntities) });`,
    '',
  ].join('\n');
  const configPath = join(dir, 'jsails.database.js');
  writeFileSync(configPath, content, 'utf8');
  return { configPath, dbPath };
}

describe('db:push phase 2 — data migrations', () => {
  it('applies the schema, then runs data migrations in declaration order', async () => {
    // Two migrations insert into the declared `notes` table in order. The first
    // inserts rowid 1, the second rowid 2, so declaration order is observable.
    const insert = (kind: string): string =>
      `await ctx.queryRunner.query("INSERT INTO notes (kind) VALUES ('${kind}')");`;

    const { configPath, dbPath } = writeConfig(
      'order',
      [
        `first: defineLegacyDataMigration({ name: 'first', up: async (ctx) => { ${insert('a')} }, down: async () => {} }),`,
        `second: defineLegacyDataMigration({ name: 'second', up: async (ctx) => { ${insert('b')} }, down: async () => {} }),`,
      ].join('\n'),
    );

    const code = await runDbPush(configPath, PUSH, COMMAND_ENV);
    assert.equal(code, 0, 'push succeeds');

    const rows = readSqliteRow(dbPath, 'SELECT kind FROM notes ORDER BY id');
    assert.deepEqual(
      rows.map((row) => row[0]),
      ['a', 'b'],
      'migrations ran in declaration order after schema creation',
    );
  });

  it('runs data migrations on every push (no ledger, idempotent by contract)', async () => {
    // A guarded backfill: inserts a row only when none of that kind exists, so a
    // second push is a no-op even though `up` runs again.
    const { configPath, dbPath } = writeConfig(
      'idempotent',
      `seed: defineLegacyDataMigration({ name: 'seed', up: async (ctx) => {
        await ctx.queryRunner.query("INSERT INTO notes (kind) SELECT 'seed' WHERE NOT EXISTS (SELECT 1 FROM notes WHERE kind = 'seed')");
      }, down: async () => {} }),`,
    );

    const first = await runDbPush(configPath, PUSH, COMMAND_ENV);
    assert.equal(first, 0, 'first push succeeds');
    const second = await runDbPush(configPath, PUSH, COMMAND_ENV);
    assert.equal(second, 0, 'second push succeeds');

    const rows = readSqliteRow(dbPath, "SELECT COUNT(*) FROM notes WHERE kind = 'seed'");
    assert.equal(rows[0]?.[0], 1, 'idempotent guard keeps a single row across two pushes');
  });

  it('runs data migrations even when the schema is already up to date', async () => {
    // The migration is deliberately non-idempotent so the row count proves it ran
    // on both pushes, including the second where the schema needs no change.
    const { configPath, dbPath } = writeConfig(
      'uptodate',
      `bump: defineLegacyDataMigration({ name: 'bump', up: async (ctx) => {
        await ctx.queryRunner.query("INSERT INTO notes (kind) VALUES ('tick')");
      }, down: async () => {} }),`,
    );

    assert.equal(await runDbPush(configPath, PUSH, COMMAND_ENV), 0);
    assert.equal(await runDbPush(configPath, PUSH, COMMAND_ENV), 0);

    const rows = readSqliteRow(dbPath, "SELECT COUNT(*) FROM notes WHERE kind = 'tick'");
    assert.equal(rows[0]?.[0], 2, 'phase 2 runs regardless of up-to-date schema (no ledger)');
  });

  it('rolls back a failing transactional migration, keeping earlier commits', async () => {
    const insert = (kind: string): string =>
      `await ctx.queryRunner.query("INSERT INTO notes (kind) VALUES ('${kind}')");`;

    const { configPath, dbPath } = writeConfig(
      'txrollback',
      [
        `first: defineLegacyDataMigration({ name: 'first', up: async (ctx) => { ${insert('kept')} }, down: async () => {} }),`,
        `second: defineLegacyDataMigration({ name: 'second', up: async (ctx) => { ${insert('rolled')}; throw new Error('boom'); }, down: async () => {} }),`,
      ].join('\n'),
    );

    await assert.rejects(runDbPush(configPath, PUSH, COMMAND_ENV), /boom/);

    const kept = readSqliteRow(dbPath, "SELECT COUNT(*) FROM notes WHERE kind = 'kept'");
    assert.equal(kept[0]?.[0], 1, 'the earlier migration stays committed');
    const rolled = readSqliteRow(dbPath, "SELECT COUNT(*) FROM notes WHERE kind = 'rolled'");
    assert.equal(rolled[0]?.[0], 0, 'the failing migration is rolled back');
  });

  it('leaves a non-transactional migration partially applied on failure', async () => {
    const { configPath, dbPath } = writeConfig(
      'txoptout',
      `boom: defineLegacyDataMigration({ name: 'boom', transactional: false, up: async (ctx) => {
        await ctx.queryRunner.query("INSERT INTO notes (kind) VALUES ('partial')");
        throw new Error('boom');
      }, down: async () => {} }),`,
    );

    await assert.rejects(runDbPush(configPath, PUSH, COMMAND_ENV), /boom/);

    const rows = readSqliteRow(dbPath, "SELECT COUNT(*) FROM notes WHERE kind = 'partial'");
    assert.equal(rows[0]?.[0], 1, 'transactional: false makes no atomicity promise');
  });

  it('orders by dependencies before declaration order', async () => {
    const insert = (kind: string): string =>
      `await ctx.queryRunner.query("INSERT INTO notes (kind) VALUES ('${kind}')");`;

    const { configPath, dbPath } = writeConfig(
      'deps',
      [
        `child: defineLegacyDataMigration({ name: 'child', dependencies: ['parent'], up: async (ctx) => { ${insert('child')} }, down: async () => {} }),`,
        `parent: defineLegacyDataMigration({ name: 'parent', up: async (ctx) => { ${insert('parent')} }, down: async () => {} }),`,
      ].join('\n'),
    );

    assert.equal(await runDbPush(configPath, PUSH, COMMAND_ENV), 0);
    const rows = readSqliteRow(dbPath, 'SELECT kind FROM notes ORDER BY id');
    assert.deepEqual(
      rows.map((row) => row[0]),
      ['parent', 'child'],
      'dependency order wins over declaration order',
    );
  });

  it(
    'lets a transactional migration write through the data source and nested transactions',
    {
      timeout: 20_000,
    },
    async () => {
      // On SQLite the migration holds the one write connection from its BEGIN;
      // a write through the data source's manager, DataSource.query, or a
      // nested transaction() must join it rather than wait for its commit.
      const marker = join(tmpRoot, `scope-commit-${Date.now()}.txt`);
      const { configPath, dbPath } = writeConfig(
        'scope',
        `joined: defineLegacyDataMigration({ name: 'joined', up: async (ctx) => {
        const ds = ctx.queryRunner.connection;
        await ds.manager.query("INSERT INTO notes (kind) VALUES ('manager')");
        await ds.query("INSERT INTO notes (kind) VALUES ('query')");
        await transaction(ds, async (tx) => {
          await tx.manager.query("INSERT INTO notes (kind) VALUES ('nested')");
          tx.afterCommit(() => appendFileSync(${JSON.stringify(marker)}, 'commit\\n'));
          tx.afterRollback(() => appendFileSync(${JSON.stringify(marker)}, 'rollback\\n'));
        });
      }, down: async () => {} }),`,
      );

      assert.equal(await runDbPush(configPath, PUSH, COMMAND_ENV), 0);
      const rows = readSqliteRow(dbPath, 'SELECT kind FROM notes ORDER BY id');
      assert.deepEqual(
        rows.map((row) => row[0]),
        ['manager', 'query', 'nested'],
      );
      assert.equal(readFileSync(marker, 'utf8'), 'commit\n', 'afterCommit runs once, after commit');
    },
  );

  it(
    'rolls back data-source writes with the migration and runs afterRollback',
    {
      timeout: 20_000,
    },
    async () => {
      const marker = join(tmpRoot, `scope-rollback-${Date.now()}.txt`);
      const { configPath, dbPath } = writeConfig(
        'scoperollback',
        `doomed: defineLegacyDataMigration({ name: 'doomed', up: async (ctx) => {
        const ds = ctx.queryRunner.connection;
        await ds.query("INSERT INTO notes (kind) VALUES ('doomed')");
        await transaction(ds, async (tx) => {
          tx.afterCommit(() => appendFileSync(${JSON.stringify(marker)}, 'commit\\n'));
          tx.afterRollback(() => appendFileSync(${JSON.stringify(marker)}, 'rollback\\n'));
        });
        throw new Error('boom');
      }, down: async () => {} }),`,
      );

      await assert.rejects(runDbPush(configPath, PUSH, COMMAND_ENV), /boom/);
      const rows = readSqliteRow(dbPath, "SELECT COUNT(*) FROM notes WHERE kind = 'doomed'");
      assert.equal(rows[0]?.[0], 0, 'the write through the data source rolled back');
      assert.equal(readFileSync(marker, 'utf8'), 'rollback\n');
    },
  );

  it('db:diff --sql prints driver SQL without applying the plan', async () => {
    const { configPath, dbPath } = writeConfig('sqlpreview', '');
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    try {
      const code = await runDbDiff(configPath, { json: false, sql: true }, COMMAND_ENV);
      assert.equal(code, 0);
    } finally {
      console.log = original;
    }

    const output = lines.join('\n');
    assert.match(output, /-- create_table jsails_failed_job/);
    assert.match(output, /CREATE TABLE "jsails_failed_job"/);
    const tables = existsSync(dbPath)
      ? readSqliteRow(dbPath, "SELECT name FROM sqlite_master WHERE type = 'table'")
      : [];
    assert.deepEqual(tables, [], 'preview created nothing');
  });

  it('db:diff runs no data migration', async () => {
    const { configPath, dbPath } = writeConfig(
      'diff',
      `nope: defineLegacyDataMigration({ name: 'nope', up: async () => { appendFileSync(${JSON.stringify(
        join(tmpRoot, 'diff-marker.txt'),
      )}, 'ran'); }, down: async () => {} }),`,
    );
    assert.equal(await runDbPush(configPath, PUSH, COMMAND_ENV), 0);
    rmSync(join(tmpRoot, 'diff-marker.txt'));
    assert.equal(await runDbDiff(configPath, { json: false, sql: false }, COMMAND_ENV), 0);
    assert.equal(existsSync(join(tmpRoot, 'diff-marker.txt')), false);
    assert.deepEqual(readSqliteRow(dbPath, 'SELECT * FROM notes'), []);
  });
});
