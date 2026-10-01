/**
 * `defineSchemaConfig` and the `db:push`/`db:diff` command modules it
 * carries, on a SQLite file beside the config module: the brand core
 * dispatches on, the printed plan with its approval digests (after a push,
 * every deferred digest the next push must approve), exit 0 once the
 * declared code can serve and 3 when it cannot (or, with `--strict`, when
 * anything waits), `--release` (and the rebuild it holds back), the `--json`
 * documents validated against the JSON Schemas the package publishes, the
 * environment gate on `--approve-all`, flag validation, and the refusal, by
 * owner, of a plugin whose models are not this data layer's.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import {
  DEFERRED_EXIT_CODE,
  defineSchemaConfig,
  SCHEMA_CONFIG,
  type SchemaCommandIo,
  type SchemaConfig,
} from '../../src/cli/index.js';
import { definePlugin, lazy } from 'jsails/kernel';

import { column, defineTable } from '../../src/model/index.js';
import { SchemaErrors } from '../../src/schema/index.js';
import { schemaViolations } from './json-schema-subset.js';

const SCHEMAS = new URL('../../../schemas/', import.meta.url);

function publishedSchema(name: string): unknown {
  return JSON.parse(readFileSync(new URL(name, SCHEMAS), 'utf8')) as unknown;
}

/** Parse a `--json` document and hold it to its published schema. */
function document(lines: readonly string[], schema: 'db-push' | 'db-diff'): unknown {
  const value = JSON.parse(lines.join('\n')) as unknown;
  assert.deepEqual(schemaViolations(publishedSchema(`${schema}.schema.json`), value), [], schema);
  return value;
}

const Kept = defineTable({ table: 'cli_kept', columns: { name: column.string(20) } });
const Dropped = defineTable({ table: 'cli_dropped', columns: { name: column.string(20) } });
const LoginByEmail = defineTable({
  table: 'cli_logins',
  columns: { email: column.string(40), team: column.string(20) },
  indexes: [{ columns: ['email'], unique: true, name: 'cli_logins_login' }],
});
const LoginByTeam = defineTable({
  table: 'cli_logins',
  columns: { email: column.string(40), team: column.string(20) },
  indexes: [{ columns: ['email', 'team'], unique: true, name: 'cli_logins_login' }],
});

function project(t: { after(callback: () => unknown): void }): string {
  const directory = mkdtempSync(join(tmpdir(), 'jsails-schema-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** The build of an application whose one model is `globalThis[Symbol.for('schema-commands.test')]`. */
function writeBuiltModels(directory: string): void {
  const output = join(directory, 'dist', '.jsails');
  mkdirSync(output, { recursive: true });
  writeFileSync(
    join(output, 'manifest.js'),
    'export default { version: 1, modules: {}, pages: [], api: [], jobs: [], commands: [], ' +
      "components: [], models: () => import('./models.registry.js'), hooks: {} };\n",
  );
  writeFileSync(
    join(output, 'models.registry.js'),
    `export const models = [globalThis[Symbol.for('schema-commands.test')]];\n`,
  );
}

function terminal(
  directory: string,
  env: Record<string, string> = {},
): SchemaCommandIo & { readonly lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    configPath: join(directory, 'jsails.database.js'),
    env,
    stdout: (line) => lines.push(line),
  };
}

function config(models: SchemaConfig['models']): SchemaConfig {
  // Relative to the config module's directory.
  return defineSchemaConfig({ database: { file: 'app.sqlite' }, models });
}

describe('defineSchemaConfig', () => {
  it('brands the config with its command table under the global symbol', () => {
    const schema = config([Kept]);
    assert.equal(SCHEMA_CONFIG, Symbol.for('jsails.database.schema-config'));
    assert.equal(typeof schema[SCHEMA_CONFIG]['db:push'], 'function');
    assert.equal(typeof schema[SCHEMA_CONFIG]['db:diff'], 'function');
    assert.equal(typeof schema[SCHEMA_CONFIG]['db:encrypt'], 'function');
    assert.deepEqual(Object.keys(schema), [
      'database',
      'models',
      'legacyEntities',
      'owner',
      'dataMigrations',
      'plugins',
    ]);
    assert.ok(Object.isFrozen(schema));
  });

  for (const options of [undefined, { models: {} }, { legacyEntities: [] }, { database: 1 }]) {
    it(`refuses ${JSON.stringify(options)}`, () => {
      assert.throws(
        () => defineSchemaConfig(options as never),
        (error: unknown) => SchemaErrors.is(error, 'invalid_config_module'),
      );
    });
  }

  it("reconciles the models of the application's registry beside its own", async (t) => {
    const directory = project(t);
    writeBuiltModels(directory);
    (globalThis as Record<symbol, unknown>)[Symbol.for('schema-commands.test')] = Kept;
    const io = terminal(directory);
    await defineSchemaConfig({ database: { file: 'app.sqlite' }, models: [Dropped] })[
      SCHEMA_CONFIG
    ]['db:diff']({ json: false }, io);
    assert.match(io.lines.join('\n'), /create table cli_kept/);
    assert.match(io.lines.join('\n'), /create table cli_dropped/);
  });

  it("finds the application's registry from a config module in a subdirectory", async (t) => {
    const directory = project(t);
    writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
    writeBuiltModels(directory);
    (globalThis as Record<symbol, unknown>)[Symbol.for('schema-commands.test')] = Kept;
    mkdirSync(join(directory, 'config'));
    const io = terminal(join(directory, 'config'));
    await defineSchemaConfig({ database: { file: 'app.sqlite' } })[SCHEMA_CONFIG]['db:diff'](
      { json: false },
      io,
    );
    assert.match(io.lines.join('\n'), /create table cli_kept/);
  });

  it('plans nothing for an application whose models are not built', async (t) => {
    const directory = project(t);
    mkdirSync(join(directory, 'models'));
    writeFileSync(
      join(directory, 'models', 'post.ts'),
      'export class Post extends ApplicationRecord { declare title: string; }\n',
    );
    const io = terminal(directory);
    const commands = defineSchemaConfig({ database: { file: 'app.sqlite' } })[SCHEMA_CONFIG];
    const unbuilt = { code: 'app_models.not_built' };
    await assert.rejects(commands['db:diff']({ json: false }, io), unbuilt);
    await assert.rejects(
      commands['db:push']({ approve: [], approveAll: true, json: false }, io),
      unbuilt,
    );
    assert.deepEqual(io.lines, []);
    assert.equal(existsSync(join(directory, 'app.sqlite')), false);
  });
});

describe('what other commands need of a schema config', () => {
  it('opens the data source with its models by name, and closes it', async (t) => {
    const directory = project(t);
    const opened = await config([Kept])[SCHEMA_CONFIG].open(terminal(directory));
    assert.equal(opened.dialect, 'sqlite');
    assert.deepEqual(opened.models, { cli_kept: Kept });
    await opened.close();
    assert.equal((opened.dataSource as { closed: boolean }).closed, true);
  });

  it('seeds, all of the seeders or the named ones', async (t) => {
    const directory = project(t);
    const table = config([Kept])[SCHEMA_CONFIG];
    await table['db:push']({ approve: [], approveAll: false, json: false }, terminal(directory));
    const ran: string[] = [];
    const seeders = ['first', 'second'].map((name) => ({ name, run: () => ran.push(name) }));
    assert.deepEqual(await table.seed(seeders, { names: ['second'] }, terminal(directory)), [
      'second',
    ]);
    assert.deepEqual(await table.seed(seeders, {}, terminal(directory)), ['first', 'second']);
    assert.deepEqual(ran, ['second', 'first', 'second']);
    await assert.rejects(table.seed(seeders, { names: ['nope'] }, terminal(directory)), {
      code: 'testing.unknown_seeder',
    });
  });

  it('describes the declared tables without opening a connection', async (t) => {
    const directory = project(t);
    const described = await config([Kept])[SCHEMA_CONFIG].describe(terminal(directory));
    assert.deepEqual(
      described.tables[0]?.columns.map((column) => column.name),
      ['id', 'name'],
    );
    assert.equal(described.tables[0]?.columns[0]?.primaryKey, true);
    assert.equal(existsSync(join(directory, 'app.sqlite')), false);
    const unconfigured = defineSchemaConfig({ models: [Kept] })[SCHEMA_CONFIG];
    assert.equal((await unconfigured.describe(terminal(directory))).dialect, 'sqlite');
  });

  it('names the database the environment selects', async (t) => {
    const directory = project(t);
    const table = defineSchemaConfig({ models: [Kept] })[SCHEMA_CONFIG];
    assert.deepEqual(
      await table.testTarget(terminal(directory, { DATABASE_URL: 'postgres://u@h.invalid/shop' })),
      { dialect: 'postgres', database: 'shop' },
    );
  });

  it('prepares an empty test database, and refuses one that is not a test database', async (t) => {
    const directory = project(t);
    const named = (file: string) =>
      defineSchemaConfig({ database: { file }, models: [Kept] })[SCHEMA_CONFIG];
    const guarded = { allowNonTestDatabase: false };
    await named('app_test.sqlite').prepareTest(guarded, terminal(directory));
    await named('app_test.sqlite').prepareTest(guarded, terminal(directory));
    await assert.rejects(named('app.sqlite').prepareTest(guarded, terminal(directory)), {
      code: 'schema.non_test_database',
    });
    await named('app.sqlite').prepareTest({ allowNonTestDatabase: true }, terminal(directory));
    await named('other_test.sqlite').prepareTest(
      { allowNonTestDatabase: true },
      terminal(directory),
    );
    await assert.rejects(named('other_test.sqlite').prepareTest(guarded, terminal(directory)), {
      code: 'schema.unmarked_test_database',
    });
  });
});

describe('db:push and db:diff', () => {
  it('names the plugin whose models no defineModel or defineTable call made', async (t) => {
    // What the TypeORM path takes in the same slot: a decorated entity class.
    class LegacyEntity {}
    const legacy = definePlugin({
      name: 'legacy-store',
      schema: lazy(() => Promise.resolve({ default: { models: [LegacyEntity] } })),
      setup() {},
    });
    const directory = project(t);
    const declared = defineSchemaConfig({
      database: { file: 'app.sqlite' },
      models: [Kept],
      plugins: [legacy()],
    });
    const named = (error: unknown): boolean =>
      SchemaErrors.is(error, 'not_a_model') && error.context.owner === 'plugin:legacy-store';
    await assert.rejects(
      declared[SCHEMA_CONFIG]['db:push'](
        { approve: [], approveAll: false, json: false },
        terminal(directory),
      ),
      named,
    );
    await assert.rejects(
      declared[SCHEMA_CONFIG]['db:diff']({ json: false }, terminal(directory)),
      named,
    );

    const owned = definePlugin({
      name: 'owned-store',
      schema: lazy(() => Promise.resolve({ default: { tables: [Dropped] } })),
      setup() {},
    });
    assert.equal(
      await defineSchemaConfig({
        database: { file: 'app.sqlite' },
        models: [Kept],
        plugins: [owned()],
      })[SCHEMA_CONFIG]['db:push'](
        { approve: [], approveAll: false, json: false },
        terminal(directory),
      ),
      0,
      "a plugin whose tables are this data layer's is pushed",
    );
  });

  it('prints the plan, pushes it, and defers a drop until it is approved', async (t) => {
    const directory = project(t);
    const first = terminal(directory);
    assert.equal(
      await config([Kept, Dropped])[SCHEMA_CONFIG]['db:diff']({ json: false }, first),
      0,
    );
    assert.match(first.lines.join('\n'), /create table cli_dropped/);

    const push = terminal(directory);
    assert.equal(
      await config([Kept, Dropped])[SCHEMA_CONFIG]['db:push'](
        { approve: [], approveAll: false, json: false },
        push,
      ),
      0,
    );
    assert.match(push.lines.join('\n'), /is up to date/);

    const diff = terminal(directory);
    await config([Kept])[SCHEMA_CONFIG]['db:diff']({ json: true }, diff);
    const plan = document(diff.lines, 'db-diff') as {
      operations: { digest: string; classification: string; phase: string; summary: string }[];
    };
    assert.deepEqual(
      plan.operations.map((op) => [op.phase, op.classification, op.summary]),
      [['contract', 'destructive', 'drop table cli_dropped']],
    );
    const digest = plan.operations[0]?.digest ?? '';

    const deferred = terminal(directory);
    assert.equal(
      await config([Kept])[SCHEMA_CONFIG]['db:push'](
        { approve: [], approveAll: false, json: false },
        deferred,
      ),
      0,
      'only contract work waits: the declared code serves',
    );
    assert.match(deferred.lines.join('\n'), new RegExp(`--approve ${digest}`));
    assert.equal(
      await config([Kept])[SCHEMA_CONFIG]['db:push'](
        { approve: [], approveAll: false, json: false, strict: true },
        terminal(directory),
      ),
      DEFERRED_EXIT_CODE,
      '--strict fails a push that left anything waiting',
    );

    const release = terminal(directory);
    assert.equal(
      await config([Kept])[SCHEMA_CONFIG]['db:push'](
        { approve: [digest], approveAll: false, json: true, release: true },
        release,
      ),
      0,
    );
    const held = document(release.lines, 'db-push') as {
      phases: string;
      complete: boolean;
      serving: boolean;
      deferred: { digest: string; reason: string }[];
    };
    assert.deepEqual(
      [held.phases, held.complete, held.serving, held.deferred.map((op) => [op.digest, op.reason])],
      ['release', false, true, [[digest, 'phase']]],
      '--release holds the approved drop back',
    );

    const approved = terminal(directory);
    assert.equal(
      await config([Kept])[SCHEMA_CONFIG]['db:push'](
        { approve: [digest], approveAll: false, json: true, strict: true },
        approved,
      ),
      0,
    );
    const report = document(approved.lines, 'db-push') as { complete: boolean };
    assert.equal(report.complete, true);
  });

  it('keeps a replaced unique index until its replacement is approved', async (t) => {
    const directory = project(t);
    await config([LoginByEmail])[SCHEMA_CONFIG]['db:push'](
      { approve: [], approveAll: true, json: false },
      terminal(directory),
    );
    const diff = terminal(directory);
    await config([LoginByTeam])[SCHEMA_CONFIG]['db:diff']({ json: true }, diff);
    const plan = document(diff.lines, 'db-diff') as {
      operations: { digest: string; kind: string; classification: string }[];
    };
    assert.deepEqual(
      plan.operations.map((op) => [op.kind, op.classification]),
      [['create_index', 'blocking']],
      'the index is replaced under its name in one operation',
    );
    const creation = plan.operations[0]?.digest ?? '';

    const unapproved = terminal(directory);
    assert.equal(
      await config([LoginByTeam])[SCHEMA_CONFIG]['db:push'](
        { approve: [], approveAll: false, json: false },
        unapproved,
      ),
      DEFERRED_EXIT_CODE,
      'expand work waits: the declared code cannot serve',
    );
    assert.ok(
      unapproved.lines.includes(`Approve with: jsails db:push --approve ${creation}`),
      unapproved.lines.join('\n'),
    );

    assert.equal(
      await config([LoginByTeam])[SCHEMA_CONFIG]['db:push'](
        { approve: [creation], approveAll: false, json: false },
        terminal(directory),
      ),
      0,
      'the printed approval completes the push',
    );
  });

  it('holds back under --release a SQLite rebuild it cannot split, however approved', async (t) => {
    const directory = project(t);
    const before = defineTable({
      table: 'cli_whole',
      columns: { name: column.string(20), legacy: column.string(20) },
    });
    const after = defineTable({
      table: 'cli_whole',
      columns: { name: column.string(20, { nullable: true }) },
    });
    const run = (
      models: SchemaConfig['models'],
      options: { approve?: string[]; release?: boolean },
    ): { exit: Promise<number>; lines: string[] } => {
      const io = terminal(directory);
      const exit = config(models)[SCHEMA_CONFIG]['db:push'](
        { approve: [], approveAll: false, json: false, ...options },
        io,
      );
      return { exit: Promise.resolve(exit), lines: io.lines };
    };
    assert.equal(await run([before], {}).exit, 0);
    const database = new DatabaseSync(join(directory, 'app.sqlite'));
    try {
      // A default the planner cannot write again, so nothing lies between the two tables.
      const { sql } = database
        .prepare("SELECT sql FROM sqlite_master WHERE name = 'cli_whole'")
        .get() as { sql: string };
      database.exec('DROP TABLE cli_whole');
      database.exec(
        sql.replace(/("legacy" [^,)]*(?:\([^)]*\))?[^,)]*)/, "$1 DEFAULT (lower('X'))"),
      );
    } finally {
      database.close();
    }
    const diff = terminal(directory);
    await config([after])[SCHEMA_CONFIG]['db:diff']({ json: true }, diff);
    const { operations } = document(diff.lines, 'db-diff') as {
      operations: { digest: string; phase: string; kind: string; classification: string }[];
    };
    assert.deepEqual(
      operations.map((op) => [op.phase, op.kind, op.classification]),
      [['expand', 'rebuild_table', 'destructive']],
    );
    const approve = operations.map((op) => op.digest);

    const release = run([after], { approve, release: true });
    assert.equal(await release.exit, DEFERRED_EXIT_CODE);
    assert.match(release.lines.join('\n'), /push without --release/);
    assert.equal(await run([after], { approve }).exit, 0, 'nothing was dropped meanwhile');
  });

  it('accepts --approve-all only in development and test', async (t) => {
    const directory = project(t);
    await assert.rejects(
      config([Kept])[SCHEMA_CONFIG]['db:push'](
        { approve: [], approveAll: true, json: false },
        terminal(directory, { JSAILS_ENV: 'production' }),
      ),
      (error: unknown) => SchemaErrors.is(error, 'approve_all_refused'),
    );
    assert.equal(
      await config([Kept])[SCHEMA_CONFIG]['db:push'](
        { approve: [], approveAll: true, json: false },
        terminal(directory),
      ),
      0,
      'an unset JSAILS_ENV is development',
    );
  });

  it('refuses a malformed --wait-lock', async (t) => {
    const directory = project(t);
    for (const waitLock of ['', 'soon', '-1', '1e3']) {
      await assert.rejects(
        config([Kept])[SCHEMA_CONFIG]['db:push'](
          { approve: [], approveAll: false, json: false, waitLock },
          terminal(directory),
        ),
        (error: unknown) => SchemaErrors.is(error, 'invalid_options'),
      );
    }
  });
});
