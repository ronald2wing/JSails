/**
 * Data migrations in a push, on the run's driver:
 *
 * - a fresh database records every declared migration as applied without
 *   running it (baseline), and the diff says so beforehand;
 * - a fresh owner is baselined even while other work of the push waits, and
 *   its history never runs on the tables that push created;
 * - an owner whose tables exist unowned is not fresh: the push adopts them and
 *   runs its migrations on their rows;
 * - a migration added later runs once, and never again;
 * - a recorded migration whose definition was deleted does not fail a push;
 * - a backfill runs after the expand phase added its column and before the
 *   contract phase makes it NOT NULL, all in one push;
 * - while expand or online work waits, no migration runs and the push
 *   reports them pending and the schema not serving;
 * - a failing migration fails the push and stays unrecorded, so the fixed
 *   definition runs on the next push;
 * - `ctx.batches` walks a table in key order, a batch at a time.
 */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createEngine, type DatabaseConfig, type Engine } from '../../../src/engine/index.js';
import { column, defineTable, type ModelTarget } from '../../../src/model/index.js';
import {
  appliedDataMigrations,
  defineDataMigration,
  diffSchema,
  pushSchema,
  SchemaErrors,
  type DataMigration,
  type PushReport,
} from '../../../src/schema/index.js';
import { forEachDriver, lastInFirstOut } from '../../../src/testing/index.js';
import { exec, matrixEngineConfig } from '../engine/fixtures/matrix-engine.js';

const PostsV1 = defineTable({ table: 'dm_posts', columns: { title: column.string(80) } });
const PostsV2 = defineTable({
  table: 'dm_posts',
  columns: { title: column.string(80), slug: column.string(80) },
});
const PostsUnique = defineTable({
  table: 'dm_posts',
  columns: { title: column.string(80) },
  indexes: [{ columns: ['title'], unique: true, name: 'dm_posts_title' }],
});

const PluginItems = defineTable({ table: 'dm_items', columns: { name: column.string(80) } });

type Lifecycle = Parameters<typeof matrixEngineConfig>[0];

interface Fresh {
  readonly config: DatabaseConfig;
  readonly engine: Engine;
}

async function freshDatabase(t: Lifecycle): Promise<Fresh> {
  const ordered = lastInFirstOut(t);
  const config = await matrixEngineConfig(ordered);
  const engine = await createEngine(config);
  ordered.after(() => engine.close());
  return { config, engine };
}

function push(
  config: DatabaseConfig,
  models: readonly ModelTarget[],
  dataMigrations: readonly DataMigration[],
  approve: readonly string[] | 'all' = [],
): Promise<PushReport> {
  return pushSchema({ config, models, dataMigrations }, { approve, environment: 'development' });
}

/** A migration that counts its runs in `runs`. */
function counting(name: string, runs: Map<string, number>): DataMigration {
  return defineDataMigration({
    name,
    up() {
      runs.set(name, (runs.get(name) ?? 0) + 1);
    },
  });
}

async function recorded(engine: Engine): Promise<[string, string, boolean][]> {
  const conn = await engine.lease();
  try {
    return (await appliedDataMigrations(conn, engine.dialect))
      .map((row): [string, string, boolean] => [row.owner, row.name, row.baseline])
      .sort((a, b) => (a[1] < b[1] ? -1 : 1));
  } finally {
    await conn.release();
  }
}

async function rows(engine: Engine, sql: string): Promise<unknown[][]> {
  const conn = await engine.lease();
  try {
    return (await conn.query(sql)).rows.map((row) => Object.values(row));
  } finally {
    await conn.release();
  }
}

forEachDriver('data migrations', () => {
  it('baselines a fresh database, then runs a later migration once', async (t) => {
    const { config, engine } = await freshDatabase(t);
    const runs = new Map<string, number>();
    const history = counting('2026_01_history', runs);

    const diff = await diffSchema({ config, models: [PostsV1], dataMigrations: [history] });
    assert.deepEqual(diff.dataMigrations, [
      { owner: 'app', name: '2026_01_history', baseline: true },
    ]);
    const first = await push(config, [PostsV1], [history]);
    assert.deepEqual(first.dataMigrations, {
      ran: [],
      baselined: [{ owner: 'app', name: '2026_01_history' }],
      pending: [],
    });
    assert.equal(runs.size, 0, 'a fresh schema has no old data to migrate');

    const later = counting('2026_02_later', runs);
    const second = await push(config, [PostsV1], [history, later]);
    assert.deepEqual(
      second.dataMigrations.ran.map((entry) => [entry.owner, entry.name]),
      [['app', '2026_02_later']],
    );
    const third = await push(config, [PostsV1], [history, later]);
    assert.deepEqual(third.dataMigrations.ran, []);
    assert.deepEqual([...runs], [['2026_02_later', 1]]);
    assert.deepEqual(await recorded(engine), [
      ['app', '2026_01_history', true],
      ['app', '2026_02_later', false],
    ]);

    const deleted = await push(config, [PostsV1], [later]);
    assert.equal(deleted.complete, true, 'a deleted definition does not fail the push');
    assert.deepEqual(deleted.dataMigrations, { ran: [], baselined: [], pending: [] });
  });

  it('baselines a fresh owner while other work of the push waits', async (t) => {
    const { config, engine } = await freshDatabase(t);
    await push(config, [PostsV1], []);
    const runs = new Map<string, number>();
    const plugin = {
      owner: 'plugin:items',
      models: [PluginItems],
      dataMigrations: [
        defineDataMigration({
          name: 'copy_old_items',
          async up(ctx) {
            runs.set('copy_old_items', 1);
            await ctx.sql`INSERT INTO dm_items (name) SELECT name FROM dm_items_before`;
          },
        }),
      ],
    };
    const later = counting('app_later', runs);
    const source = {
      config,
      models: [PostsUnique],
      dataMigrations: [later],
      plugins: [plugin],
    };
    const first = await pushSchema(source, { environment: 'development' });
    assert.ok(
      first.applied.some((op) => op.owner === 'plugin:items'),
      'the plugin has its tables',
    );
    assert.equal(first.deferred.length, 1, "the app's unique index waits");
    assert.deepEqual(first.dataMigrations, {
      ran: [],
      baselined: [{ owner: 'plugin:items', name: 'copy_old_items' }],
      pending: [{ owner: 'app', name: 'app_later' }],
    });
    assert.deepEqual(
      first.owners.map((state) => [state.owner, state.complete]),
      [
        ['app', false],
        ['plugin:items', true],
      ],
    );

    const second = await pushSchema(source, {
      environment: 'production',
      approve: first.deferred.map((op) => op.digest),
    });
    assert.equal(second.complete, true);
    assert.deepEqual([...runs], [['app_later', 1]], "the plugin's history never ran");
    assert.deepEqual(await recorded(engine), [
      ['app', 'app_later', false],
      ['plugin:items', 'copy_old_items', true],
    ]);
  });

  it('runs the migrations of an owner whose tables the push adopts', async (t) => {
    const { config, engine } = await freshDatabase(t);
    await push(config, [PostsV1], []);
    await exec(
      engine,
      "INSERT INTO dm_posts (title) VALUES ('Alpha')",
      // A database restored without the ledger, or one another tool created.
      'DROP TABLE jsails_schema_objects',
      'DROP TABLE jsails_schema_meta',
      'DROP TABLE jsails_data_migrations',
    );
    const rename = defineDataMigration({
      name: 'rename_titles',
      async up(ctx) {
        await ctx.sql`UPDATE dm_posts SET title = ${'Renamed'}`;
      },
    });
    const diff = await diffSchema({ config, models: [PostsV1], dataMigrations: [rename] });
    assert.deepEqual(diff.dataMigrations, [
      { owner: 'app', name: 'rename_titles', baseline: false },
    ]);
    const report = await push(config, [PostsV1], [rename]);
    assert.deepEqual(
      report.applied.map((op) => op.operation.kind),
      ['adopt_table'],
    );
    assert.deepEqual(report.dataMigrations.baselined, []);
    assert.deepEqual(
      report.dataMigrations.ran.map((entry) => entry.name),
      ['rename_titles'],
    );
    assert.deepEqual(await rows(engine, 'SELECT title FROM dm_posts'), [['Renamed']]);
    assert.deepEqual(await recorded(engine), [['app', 'rename_titles', false]]);
  });

  it('backfills a required column between expand and contract', async (t) => {
    const { config, engine } = await freshDatabase(t);
    await push(config, [PostsV1], []);
    await exec(
      engine,
      "INSERT INTO dm_posts (title) VALUES ('Alpha')",
      "INSERT INTO dm_posts (title) VALUES ('Beta')",
    );

    const seen: unknown[] = [];
    const backfill = defineDataMigration({
      name: 'backfill_slugs',
      async up(ctx) {
        const before = await ctx.sql`SELECT COUNT(*) AS missing FROM dm_posts WHERE slug IS NULL`;
        seen.push(Number(before.rows[0]?.missing));
        await ctx.sql`UPDATE dm_posts SET slug = title WHERE slug IS NULL`;
      },
    });
    const report = await push(config, [PostsV2], [backfill], 'all');
    assert.equal(report.complete, true);
    assert.deepEqual(seen, [2], 'the column exists, still nullable, when the backfill runs');
    assert.deepEqual(
      report.applied.map((op) => op.phase),
      [...report.applied.map((op) => op.phase)].sort(
        (a, b) =>
          ['expand', 'online', 'contract'].indexOf(a) - ['expand', 'online', 'contract'].indexOf(b),
      ),
    );
    assert.ok(
      report.applied.some((op) => op.phase === 'contract'),
      'the NOT NULL lands in contract',
    );
    assert.deepEqual(await rows(engine, 'SELECT title, slug FROM dm_posts ORDER BY title'), [
      ['Alpha', 'Alpha'],
      ['Beta', 'Beta'],
    ]);
    assert.deepEqual((await diffSchema({ config, models: [PostsV2] })).operations, []);
  });

  it('runs no migration while expand or online work waits', async (t) => {
    const { config } = await freshDatabase(t);
    await push(config, [PostsV1], []);
    const runs = new Map<string, number>();
    const waiting = counting('after_unique', runs);

    const report = await push(config, [PostsUnique], [waiting]);
    assert.equal(report.serving, false);
    assert.deepEqual(report.dataMigrations.pending, [{ owner: 'app', name: 'after_unique' }]);
    assert.equal(runs.size, 0);

    const approved = await push(config, [PostsUnique], [waiting], 'all');
    assert.deepEqual(
      approved.dataMigrations.ran.map((entry) => entry.name),
      ['after_unique'],
    );
  });

  it('leaves a failed migration unrecorded, so the fixed one runs next', async (t) => {
    const { config, engine } = await freshDatabase(t);
    await push(config, [PostsV1], []);
    await exec(engine, "INSERT INTO dm_posts (title) VALUES ('Alpha')");
    const broken = defineDataMigration({
      name: 'rename_titles',
      async up(ctx) {
        await ctx.sql`UPDATE dm_posts SET title = ${'Renamed'}`;
        throw new Error('the migration failed part way');
      },
    });
    await assert.rejects(push(config, [PostsV1], [broken]), (error: unknown) =>
      SchemaErrors.is(error, 'data_migration_failed'),
    );
    assert.deepEqual(await recorded(engine), []);
    assert.deepEqual(
      await rows(engine, 'SELECT title FROM dm_posts'),
      [['Alpha']],
      'a transactional migration rolls back with its failure',
    );

    const fixed = defineDataMigration({
      name: 'rename_titles',
      async up(ctx) {
        await ctx.sql`UPDATE dm_posts SET title = ${'Renamed'}`;
      },
    });
    const report = await push(config, [PostsV1], [fixed]);
    assert.deepEqual(
      report.dataMigrations.ran.map((entry) => entry.name),
      ['rename_titles'],
    );
    assert.deepEqual(await rows(engine, 'SELECT title FROM dm_posts'), [['Renamed']]);
  });

  it('walks a table in key order, a batch at a time', async (t) => {
    const { config, engine } = await freshDatabase(t);
    await push(config, [PostsV1], []);
    for (const title of ['e', 'd', 'c', 'b', 'a']) {
      await exec(engine, `INSERT INTO dm_posts (title) VALUES ('${title}')`);
    }
    const batches: unknown[][] = [];
    const walk = defineDataMigration({
      name: 'walk_posts',
      async up(ctx) {
        for await (const batch of ctx.batches({ table: 'dm_posts', key: 'title', size: 2 })) {
          batches.push(batch.map((row) => row.title));
        }
      },
    });
    await push(config, [PostsV1], [walk]);
    assert.deepEqual(batches, [['a', 'b'], ['c', 'd'], ['e']]);
  });
});
