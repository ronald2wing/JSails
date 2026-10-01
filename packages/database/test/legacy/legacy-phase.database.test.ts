/**
 * `jsails db:push`, `db:diff` and the test preparation over a schema config
 * with legacy entities, end to end through the command line on every driver:
 * the data layer's phase runs first, the legacy phase reconciles the entities'
 * own tables and nothing else, a second push changes nothing, a destructive
 * legacy change waits for `--allow-destructive` (exit 3), and `--json` keeps
 * stdout to the data layer's report.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { it, type TestContext } from 'node:test';

import { resolveDatabaseConfig, createEngine } from '../../src/engine/index.js';
import {
  createMatrixDatabase,
  forEachDriver,
  lastInFirstOut,
  matrixDriver,
  matrixServer,
  matrixServerUrl,
} from '../../src/testing/index.js';

const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
const bin = join(repoRoot, 'core', 'dist', 'src', 'cli', 'bin.cjs');

const ENTITIES = `import { activeStorageEntities, legacyEntities } from 'jsails/database';
import { failedJobEntities } from 'jsails/jobs';
import { mediaEntities } from '@jsails/media';
import { notificationEntities } from '@jsails/notifications/database';
import { LegacyFlag, legacyFlagEntities } from '${new URL('./legacy-flag.js', import.meta.url).href}';
`;

const ALL = `legacyEntities([
  ...activeStorageEntities, ...failedJobEntities, ...mediaEntities, ...notificationEntities,
])`;

function configModule(legacy: string, pool = ''): string {
  return `${ENTITIES}import { defineSchemaConfig } from '@jsails/database/schema';
import { column, defineTable } from '@jsails/database/model';

const Kept = defineTable({ table: 'phase_kept', columns: { name: column.string(20) } });

export const legacy = ${legacy};
export default defineSchemaConfig({
  database: { file: 'app_test.sqlite'${pool} },
  models: [Kept],
  legacyEntities: legacy,
});
`;
}

interface App {
  readonly directory: string;
  readonly env: Record<string, string>;
  run(...args: string[]): { status: number | null; stdout: string; stderr: string };
  query(sql: string): Promise<readonly Readonly<Record<string, unknown>>[]>;
}

async function app(t: TestContext, legacy = ALL): Promise<App> {
  const lifecycle = lastInFirstOut(t);
  const directory = mkdtempSync(join(tmpdir(), 'jsails-legacy-phase-'));
  lifecycle.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 10 }));
  symlinkSync(join(repoRoot, 'node_modules'), join(directory, 'node_modules'), 'junction');
  writeFileSync(join(directory, 'package.json'), '{"type":"module","private":true}');
  writeFileSync(join(directory, 'jsails.database.js'), configModule(legacy));
  const env: Record<string, string> = {};
  if (matrixDriver() !== 'sqlite') {
    env.DATABASE_URL = matrixServerUrl(matrixServer(), await createMatrixDatabase(lifecycle));
  }
  return {
    directory,
    env,
    run(...args) {
      const result = spawnSync(process.execPath, [bin, ...args], {
        cwd: directory,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '',
          JSAILS_ENV: args[0] === 'test' ? 'test' : 'development',
          ...env,
        },
      });
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    },
    async query(sql) {
      const engine = await createEngine(
        resolveDatabaseConfig({ file: 'app_test.sqlite' }, { env, root: directory }),
      );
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
    },
  };
}

void forEachDriver('the legacy phase of the schema commands', () => {
  it('creates the tables of every legacy entity, and a second push changes nothing', async (t) => {
    const { run, query } = await app(t);
    const first = run('db:push');
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /create table phase_kept/);
    assert.match(first.stdout, /Applied create_table jsails_media_asset/);
    assert.match(first.stdout, /Applied create_table jsails_failed_job/);

    const second = run('db:push');
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.match(second.stdout, /The tables of package entities are up to date\./);
    assert.doesNotMatch(second.stdout, /Applied/);
    assert.deepEqual(await query('SELECT name FROM phase_kept'), []);
  });

  it('runs with an application pool of one connection', async (t) => {
    const { run, query, directory } = await app(t);
    const legacy = 'legacyEntities([...legacyFlagEntities])';
    // SQLite takes no pool size: its one writer is all there is.
    const pool = matrixDriver() === 'sqlite' ? '' : ', pool: { max: 1 }';
    writeFileSync(join(directory, 'jsails.database.js'), configModule(legacy, pool));
    const pushed = run('db:push');
    assert.equal(pushed.status, 0, pushed.stderr);
    assert.deepEqual(await query('SELECT id FROM jsails_notifications'), []);
    const diff = run('db:diff');
    assert.equal(diff.status, 0, diff.stderr);
    writeFileSync(
      join(directory, 'jsails.database.js'),
      `${configModule(legacy, pool)}
import { defineLegacyDataMigration } from 'jsails';
export const dataMigrations = {
  seedFlag: defineLegacyDataMigration({
    name: 'seedFlag',
    async up({ queryRunner }) {
      await queryRunner.manager.save(LegacyFlag, {
        id: 1, key: 'seeded', scope: '', value: true, updatedAt: new Date(0),
      });
    },
    down: () => Promise.resolve(),
  }),
};
`,
    );
    const seeded = run('db:push');
    assert.equal(seeded.status, 0, seeded.stderr);
    assert.equal((await query('SELECT id FROM jsails_notifications')).length, 1);
  });

  it('leaves every other table alone and holds a destructive change until it is allowed', async (t) => {
    const { run, query, directory } = await app(t, 'legacyEntities([...legacyFlagEntities])');
    assert.equal(run('db:push').status, 0);
    await query('CREATE TABLE someone_elses (id INTEGER NOT NULL)');
    await query('ALTER TABLE jsails_notifications ADD COLUMN extra INTEGER NULL');

    const held = run('db:push');
    assert.equal(held.status, 3, held.stderr);
    assert.match(held.stdout, /drop_column jsails_notifications\.extra/);
    assert.doesNotMatch(held.stdout, /drop_table/);
    assert.deepEqual(await query('SELECT extra FROM jsails_notifications'), []);

    const diff = run('db:diff', '--sql');
    assert.equal(diff.status, 0, diff.stderr);
    assert.match(diff.stdout, /-- drop_column jsails_notifications\.extra/);

    const json = run('db:diff', '--json');
    assert.ok(Array.isArray((JSON.parse(json.stdout) as { operations: unknown }).operations));
    assert.match(json.stderr, /drop_column jsails_notifications\.extra/);

    const allowed = run('db:push', '--allow-destructive');
    assert.equal(allowed.status, 0, allowed.stderr);
    await assert.rejects(query('SELECT extra FROM jsails_notifications'));
    assert.deepEqual(await query('SELECT id FROM someone_elses'), []);

    writeFileSync(join(directory, 'jsails.database.js'), configModule('undefined'));
    const refused = run('db:push', '--allow-destructive');
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /--allow-destructive needs legacy entities/);
    assert.equal(run('db:push').status, 0);
    assert.deepEqual(await query('SELECT id FROM jsails_notifications'), []);
  });

  it('applies only what the previous release survives under --release', async (t) => {
    const { run, query, directory } = await app(t, 'legacyEntities([...legacyFlagEntities])');
    const created = run('db:push', '--release');
    assert.equal(created.status, 0, created.stdout + created.stderr);
    assert.match(created.stdout, /Applied create_table jsails_notifications/);
    const onTable = matrixDriver() === 'mariadb' ? ' ON jsails_notifications' : '';
    await query(`DROP INDEX legacy_flag_scope_key${onTable}`);

    const held = run('db:push', '--release');
    assert.equal(held.status, 3, held.stdout + held.stderr);
    assert.match(held.stdout, /push without --release:\n {2}add_index jsails_notifications/);
    assert.doesNotMatch(held.stdout, /Applied/);

    const refused = run('db:push', '--release', '--allow-destructive');
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /cannot go with --release/);

    const pushed = run('db:push');
    assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr);
    assert.match(pushed.stdout, /Applied add_index jsails_notifications/);

    writeFileSync(
      join(directory, 'jsails.database.js'),
      configModule('legacyEntities([...mediaEntities, ...legacyFlagEntities])'),
    );
    const added = run('db:push', '--release');
    assert.equal(added.status, 0, added.stdout + added.stderr);
    assert.deepEqual(await query('SELECT id FROM jsails_media_asset'), []);
  });

  it('reports what a plan that failed left applied', async (t) => {
    const { run, query, directory } = await app(t, 'legacyEntities([...legacyFlagEntities])');
    assert.equal(run('db:push').status, 0);
    const onTable = matrixDriver() === 'mariadb' ? ' ON jsails_notifications' : '';
    await query(`DROP INDEX legacy_flag_scope_key${onTable}`);
    const value = matrixDriver() === 'postgres' ? 'true' : '1';
    const column =
      matrixDriver() === 'mariadb' ? ['`key`', '`updatedAt`'] : ['"key"', '"updatedAt"'];
    for (const id of [1, 2]) {
      await query(
        `INSERT INTO jsails_notifications (id, ${column[0]}, scope, value, ${column[1]})
         VALUES (${id}, 'twice', '', ${value}, '2026-03-04 05:06:07')`,
      );
    }
    writeFileSync(
      join(directory, 'jsails.database.js'),
      configModule('legacyEntities([...mediaEntities, ...legacyFlagEntities])'),
    );

    const failed = run('db:push');
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    if (matrixDriver() === 'mariadb') {
      // MariaDB commits each DDL statement, so the operator is told which ran.
      assert.match(failed.stderr, /Schema plan stopped at add_index jsails_notifications/);
      assert.match(failed.stderr, /1 operation\(s\) were applied before the failure/);
      assert.deepEqual(await query('SELECT id FROM jsails_media_asset'), []);
    } else {
      assert.doesNotMatch(failed.stderr, /were applied/);
      await assert.rejects(query('SELECT id FROM jsails_media_asset'));
    }
  });

  it('runs the data migrations of the config on the legacy data source', async (t) => {
    const { run, query, directory } = await app(t, 'legacyEntities([...legacyFlagEntities])');
    writeFileSync(
      join(directory, 'jsails.database.js'),
      `${configModule('legacyEntities([...legacyFlagEntities])')}
import { defineLegacyDataMigration } from 'jsails';
export const dataMigrations = {
  seedFlag: defineLegacyDataMigration({
    name: 'seedFlag',
    async up({ queryRunner }) {
      await queryRunner.manager.save(LegacyFlag, {
        id: 1, key: 'seeded', scope: '', value: true, updatedAt: new Date(0),
      });
    },
    down: () => Promise.resolve(),
  }),
};
`,
    );
    const pushed = run('db:push');
    assert.equal(pushed.status, 0, pushed.stderr);
    assert.match(pushed.stdout, /Ran data migration seedFlag/);
    assert.equal(run('db:push').status, 0);
    const rows = await query('SELECT id FROM jsails_notifications');
    assert.equal(rows.length, 1);
  });

  it('jsails test prepares a marked test database, legacy tables included', async (t) => {
    const { run, query, directory } = await app(t, 'legacyEntities([...legacyFlagEntities])');
    writeFileSync(
      join(directory, 'ok.test.js'),
      "import { test } from 'node:test';\ntest('ok', () => {});\n",
    );
    for (let pass = 0; pass < 2; pass += 1) {
      const result = run('test', '--no-services', '--test-file', 'ok.test.js');
      assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    }
    assert.deepEqual(await query('SELECT id FROM jsails_notifications'), []);
  });

  it('jsails test refuses a test-named database it did not create empty', async (t) => {
    const { run, query } = await app(t, 'legacyEntities([...legacyFlagEntities])');
    await query('CREATE TABLE someone_elses (id INTEGER NOT NULL)');
    const result = run('test', '--no-services');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /schema\.unmarked_test_database|no test marker/);
  });
});
