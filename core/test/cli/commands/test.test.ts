/**
 * Tests for the `jsails test` command seam — proves the boot → `*_test` derive →
 * migrate → `node --test` ordering without Docker or a live database.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { runCli } from '../spawn-cli.js';
import {
  ConfigModuleErrors,
  loadDatabaseConfig,
  type DatabaseConfigModule,
} from '../../../src/cli/config-loader.js';
import { JamalForwardErrors, runJamal } from '../../../src/cli/jamal-forward.js';
import {
  childExitCode,
  deriveTestDatabaseName,
  looksLikeTestDatabase,
  reconcileTestDatabase,
  runChildProcess,
  runTestCommand,
  type TestCommandDeps,
  type TestReconcileOptions,
} from '../../../src/cli/commands/test.js';
import { databaseConfig } from './schema-command-table.js';

interface Sink {
  out: string[];
  err: string[];
  state: {
    services: number;
    loads: { path: string; fresh: boolean }[];
    reconciles: {
      db: string;
      appConfigPath?: string;
      allowNonTestDatabase?: boolean;
    }[];
    ran: { args: readonly string[]; env: Readonly<Record<string, string>> } | undefined;
  };
}

/**
 * `resolveName` models the config module: it receives the environment at load
 * time and returns the database name the config would select.
 */
function makeDeps(
  resolveName: (env: Record<string, string | undefined>, fresh: boolean) => string,
  dialect: 'mariadb' | 'sqlite' = 'mariadb',
): { deps: TestCommandDeps; sink: Sink } {
  const sink: Sink = {
    out: [],
    err: [],
    state: { services: 0, loads: [], reconciles: [], ran: undefined },
  };
  const env: Record<string, string | undefined> = {};
  const selected = new Map<DatabaseConfigModule, string>();
  const deps: TestCommandDeps = {
    cwd: '/srv/app',
    stdout: (l) => sink.out.push(l),
    stderr: (l) => sink.err.push(l),
    env,
    runServices: async () => {
      sink.state.services += 1;
      return { kind: 'exited', code: 0 };
    },
    loadConfig: (path, options) => {
      sink.state.loads.push({ path, fresh: options.fresh });
      const database = resolveName(env, options.fresh);
      const config = databaseConfig({ testTarget: () => Promise.resolve({ dialect, database }) });
      selected.set(config, database);
      return Promise.resolve(config);
    },
    reconcile: (config, options) => {
      sink.state.reconciles.push({
        db: selected.get(config) ?? '',
        ...(options.appConfigPath !== undefined ? { appConfigPath: options.appConfigPath } : {}),
        ...(options.allowNonTestDatabase ? { allowNonTestDatabase: true } : {}),
      });
      return Promise.resolve();
    },
    runTests: async (args, childEnv) => {
      sink.state.ran = { args, env: childEnv };
      return 0;
    },
  };
  return { deps, sink };
}

/** Inside the build, so a fixture's packages resolve. */
const FIXTURES = fileURLToPath(new URL('../..', import.meta.url));

/** A config that reads DATABASE_NAME only when freshly evaluated (ESM cache). */
const envReadingConfig =
  (dev: string) =>
  (env: Record<string, string | undefined>, fresh: boolean): string =>
    fresh ? (env.DATABASE_NAME ?? dev) : dev;

describe('deriveTestDatabaseName', () => {
  it('suffixes a database name with _test', () => {
    assert.equal(deriveTestDatabaseName('myapp'), 'myapp_test');
  });
  it('names an empty database "test"', () => {
    assert.equal(deriveTestDatabaseName(''), 'test');
  });
});

describe('looksLikeTestDatabase', () => {
  it('accepts test-shaped names and SQLite paths', () => {
    for (const name of [
      'app_test',
      'test',
      'testing',
      'app-testing',
      'shop.tests',
      '/srv/storage/app_test.sqlite',
      'storage/test.db',
    ]) {
      assert.equal(looksLikeTestDatabase(name), true, name);
    }
  });
  it('rejects development-shaped names', () => {
    for (const name of [
      'app',
      'contest',
      'app_dev',
      'attestation',
      '/srv/test/app.sqlite',
      // A leading test segment is free text, not a test database.
      'test_app',
      'test_shop',
      'testing-shop',
      'testing-crm',
      'tests.app',
    ]) {
      assert.equal(looksLikeTestDatabase(name), false, name);
    }
  });
});

describe('childExitCode', () => {
  it('passes a numeric exit code through', () => {
    assert.equal(childExitCode(0, null), 0);
    assert.equal(childExitCode(3, null), 3);
  });
  it('never reports a signal death as success', () => {
    assert.equal(childExitCode(null, 'SIGKILL'), 137);
    assert.equal(childExitCode(null, 'SIGTERM'), 143);
    assert.equal(childExitCode(null, null), 1);
  });
});

describe('runChildProcess', () => {
  // Windows ends a process that kills itself with exit code 1 and reports no
  // signal, so the 128 + signal convention cannot be observed there.
  it(
    'reports a child killed by a signal as a failure',
    { skip: process.platform === 'win32' && 'signal deaths are POSIX-only' },
    async () => {
      const code = await runChildProcess(
        process.execPath,
        ['-e', 'process.kill(process.pid, "SIGKILL")'],
        {},
      );
      assert.equal(code, 137);
    },
  );
  it('resolves 1 when the command cannot be spawned', async () => {
    const code = await runChildProcess(join(tmpdir(), 'jsails-missing-binary-xyz'), [], {});
    assert.equal(code, 1);
  });
  it('passes the exit status and environment through', async () => {
    const code = await runChildProcess(
      process.execPath,
      ['-e', 'process.exit(process.env.JSAILS_PROBE === "x" ? 4 : 9)'],
      { JSAILS_PROBE: 'x' },
    );
    assert.equal(code, 4);
  });
});

describe('runTestCommand', () => {
  it('boots services, re-evaluates the config for *_test, migrates, and runs tests', async () => {
    const { deps, sink } = makeDeps(envReadingConfig('shop'));
    const code = await runTestCommand(
      { noServices: false, watch: false, appConfig: 'custom.app.js' },
      deps,
    );

    assert.equal(code, 0);
    assert.equal(sink.state.services, 1);
    assert.deepEqual(
      sink.state.loads.map((load) => load.fresh),
      [false, true],
      'the second load must bypass the ESM cache',
    );
    assert.deepEqual(sink.state.reconciles, [{ db: 'shop_test', appConfigPath: 'custom.app.js' }]);
    assert.equal(sink.state.ran?.env.DATABASE_NAME, 'shop_test');
    assert.equal(sink.state.ran?.env.NODE_ENV, 'test');
  });

  it('uses a configured database that is already a test database as is', async () => {
    const { deps, sink } = makeDeps(() => 'shop_test');
    const code = await runTestCommand({ noServices: true, watch: false }, deps);
    assert.equal(code, 0);
    assert.equal(sink.state.loads.length, 1);
    assert.deepEqual(sink.state.reconciles, [{ db: 'shop_test' }]);
    assert.equal(sink.state.ran?.env.DATABASE_NAME, 'shop_test');
  });

  it('refuses to reconcile when the config ignores DATABASE_NAME', async () => {
    const { deps, sink } = makeDeps(() => 'shop');
    const code = await runTestCommand({ noServices: true, watch: false }, deps);
    assert.equal(code, 1);
    assert.equal(sink.state.reconciles.length, 0, 'the development database is never reconciled');
    assert.equal(sink.state.ran, undefined);
    assert.match(sink.err.join('\n'), /refusing to reconcile a non-test database/);
  });

  it('reconciles a non-test database only with --allow-non-test-database', async () => {
    const { deps, sink } = makeDeps(() => 'shop');
    const code = await runTestCommand(
      { noServices: true, watch: false, allowNonTestDatabase: true },
      deps,
    );
    assert.equal(code, 0);
    assert.deepEqual(sink.state.reconciles, [{ db: 'shop', allowNonTestDatabase: true }]);
    assert.match(sink.err.join('\n'), /warning/);
  });

  it('refuses a SQLite location that is not a test database', async () => {
    const { deps, sink } = makeDeps(() => '/srv/app/storage/app.sqlite', 'sqlite');
    const code = await runTestCommand({ noServices: true, watch: false }, deps);
    assert.equal(code, 1);
    assert.equal(sink.state.reconciles.length, 0);
  });

  it('fails with the failure of the run', async () => {
    const { deps } = makeDeps(() => 'shop_test');
    const failing: TestCommandDeps = {
      ...deps,
      runTests: async () => {
        throw new Error('spawn exploded');
      },
    };
    await assert.rejects(runTestCommand({ noServices: true, watch: false }, failing), /exploded/);
  });

  it('runs no test when the database cannot be prepared', async () => {
    const { deps, sink } = makeDeps(() => 'shop_test');
    const failing: TestCommandDeps = {
      ...deps,
      reconcile: () =>
        Promise.reject(
          new ConfigModuleErrors.Error('invalid_database_config', { path: 'jsails.database.js' }),
        ),
    };
    assert.equal(await runTestCommand({ noServices: true, watch: false }, failing), 1);
    assert.equal(sink.state.ran, undefined);
    assert.match(sink.err.join('\n'), /defineSchemaConfig/);
  });

  it('skips service boot with --no-services', async () => {
    const { deps, sink } = makeDeps(envReadingConfig('shop'));
    await runTestCommand({ noServices: true, watch: false }, deps);
    assert.equal(sink.state.services, 0);
  });

  it('forwards --watch and --test-file to the child', async () => {
    const { deps, sink } = makeDeps(envReadingConfig('shop'));
    await runTestCommand(
      { noServices: true, watch: true, testFile: 'dist/test/foo.test.js' },
      deps,
    );
    assert.ok(sink.state.ran?.args.includes('--watch'));
    assert.ok(sink.state.ran?.args.includes('dist/test/foo.test.js'));
  });
});

describe('runTestCommand service boot failures', () => {
  /** Run the command with `runServices` replaced; the sink records what happened after it. */
  async function bootWith(runServices: TestCommandDeps['runServices']) {
    const { deps, sink } = makeDeps(envReadingConfig('shop'));
    const code = await runTestCommand(
      { noServices: false, watch: false },
      { ...deps, runServices },
    );
    return { code, sink };
  }

  it('reports a missing @jsails/jamal once, with both ways forward, and exits 1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jsails-test-no-jamal-'));
    try {
      writeFileSync(join(dir, 'package.json'), '{"name":"app","type":"module"}\n');
      // The default seam's resolution, against a project that lacks the package.
      const { code, sink } = await bootWith(() =>
        runJamal(['up', '--detach'], {
          cwd: dir,
          run: () => Promise.reject(new Error('must not run')),
        }),
      );
      assert.equal(code, 1);
      assert.deepEqual(sink.err, [
        'jsails: @jsails/jamal is not installed in this project\n' +
          '  hint: Install it: npm install @jsails/jamal, or pass --no-services when the ' +
          'services are already running',
      ]);
      assert.equal(sink.state.loads.length, 0, 'nothing is loaded after a failed boot');
      assert.equal(sink.state.ran, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prints exactly one failure from the real CLI when @jsails/jamal is missing', async () => {
    // Through the compiled CLI and the default service seam, so the wiring
    // that once printed the install line and then a Docker guess is covered.
    // The temporary directory lies outside the monorepo, whose node_modules
    // links @jsails/jamal.
    const dir = mkdtempSync(join(tmpdir(), 'jsails-test-cli-no-jamal-'));
    try {
      writeFileSync(join(dir, 'package.json'), '{"name":"app","type":"module"}\n');
      const result = await runCli(['test'], {
        cwd: dir,
        env: { ...process.env, NODE_ENV: 'test' },
      });
      assert.equal(result.status, 1);
      assert.equal(
        result.stderr,
        'jsails: @jsails/jamal is not installed in this project\n' +
          '  hint: Install it: npm install @jsails/jamal, or pass --no-services when the ' +
          'services are already running\n',
      );
      assert.equal(result.stdout, 'Starting services (jamal up)…\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names jamal up exit code once and exits with it, leaving the reason to jamal', async () => {
    for (const exit of [1, 3, 130]) {
      const { code, sink } = await bootWith(async () => ({ kind: 'exited', code: exit }));
      assert.equal(code, exit);
      assert.deepEqual(sink.err, [
        `jsails: jamal up exited with code ${exit}\n` +
          '  hint: pass --no-services when the services are already running',
      ]);
      assert.equal(sink.state.loads.length, 0);
    }
  });

  it('reports a jamal bin that could not start once, and exits 1', async () => {
    const { code, sink } = await bootWith(async () => ({
      kind: 'not_run',
      error: new JamalForwardErrors.Error('jamal_start_failed'),
    }));
    assert.equal(code, 1);
    assert.deepEqual(sink.err, [
      'jsails: could not start jamal\n' +
        '  hint: pass --no-services when the services are already running',
    ]);
    assert.equal(sink.state.loads.length, 0);
  });
});

describe('loadDatabaseConfig fresh evaluation', () => {
  it('re-evaluates a config that reads DATABASE_NAME at module top level', async () => {
    const dir = mkdtempSync(join(FIXTURES, 'test-config-'));
    const previous = process.env.JSAILS_TEST_CONFIG_DB;
    try {
      // The starter's config shape: the database name is read once, at import.
      const config = join(dir, 'jsails.database.js');
      writeFileSync(
        config,
        `import { defineSchemaConfig } from '@jsails/database/schema';
export default defineSchemaConfig({
  database: {
    dialect: 'mariadb', host: '127.0.0.1', user: 'u', database: process.env.JSAILS_TEST_CONFIG_DB,
  },
});
`,
      );
      const name = async (options?: { fresh: boolean }): Promise<string> => {
        const { commands } = await loadDatabaseConfig(config, options);
        const io = { configPath: config, env: {}, stdout: () => undefined };
        return (await commands.testTarget(io)).database;
      };
      process.env.JSAILS_TEST_CONFIG_DB = 'app';
      assert.equal(await name(), 'app');
      process.env.JSAILS_TEST_CONFIG_DB = 'app_test';
      assert.equal(await name(), 'app', 'a plain import is the cached instance');
      assert.equal(await name({ fresh: true }), 'app_test');
    } finally {
      if (previous === undefined) delete process.env.JSAILS_TEST_CONFIG_DB;
      else process.env.JSAILS_TEST_CONFIG_DB = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('reconcileTestDatabase', () => {
  /** A project in `directory` whose config, for `file`, holds one model and a plugin with an entity. */
  async function project(
    directory: string,
    file: string,
  ): Promise<{ config: DatabaseConfigModule; options: TestReconcileOptions }> {
    const configPath = join(directory, `${file}.database.mjs`);
    writeFileSync(
      configPath,
      `import { column, defineTable } from '@jsails/database/model';
import { defineSchemaConfig } from '@jsails/database/schema';
export default defineSchemaConfig({
  database: { file: ${JSON.stringify(join(directory, file))} },
  models: [defineTable({ table: 'widgets', columns: { label: column.string(20) } })],
});
`,
    );
    const appConfigPath = join(directory, 'app.mjs');
    writeFileSync(
      appConfigPath,
      `import { notificationEntities } from '@jsails/notifications/database';
const plugin = { name: 'owner', schema: { entities: notificationEntities }, setup() {} };
export default { extensions: [plugin] };
`,
    );
    return {
      config: await loadDatabaseConfig(configPath),
      options: {
        appConfigPath,
        configPath,
        allowNonTestDatabase: false,
        env: {},
        stdout: () => undefined,
        stderr: () => undefined,
      },
    };
  }

  it('creates the models and the plugin tables once, and leaves an up-to-date database alone', async () => {
    const dir = mkdtempSync(join(FIXTURES, 'test-reconcile-'));
    try {
      const { config, options } = await project(dir, 'app_test.sqlite');
      await reconcileTestDatabase(config, options);
      const write = new DatabaseSync(join(dir, 'app_test.sqlite'));
      write.exec("INSERT INTO widgets (label) VALUES ('kept')");
      write.close();

      await reconcileTestDatabase(config, options);
      const read = new DatabaseSync(join(dir, 'app_test.sqlite'));
      try {
        assert.deepEqual(
          read
            .prepare('SELECT label FROM widgets')
            .all()
            .map((row) => row['label']),
          ['kept'],
        );
        assert.deepEqual(read.prepare('SELECT * FROM jsails_notifications').all(), []);
      } finally {
        read.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a database that is not a test database, before writing', async () => {
    const dir = mkdtempSync(join(FIXTURES, 'test-guard-'));
    try {
      const { config, options } = await project(dir, 'production.sqlite');
      await assert.rejects(reconcileTestDatabase(config, options), {
        code: 'schema.non_test_database',
      });
      const read = new DatabaseSync(join(dir, 'production.sqlite'));
      try {
        assert.deepEqual(read.prepare('SELECT name FROM sqlite_master').all(), []);
      } finally {
        read.close();
      }
      await reconcileTestDatabase(config, { ...options, allowNonTestDatabase: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('runTestCommand NODE_ENV guard', () => {
  it('refuses before loading anything when NODE_ENV names another environment', async () => {
    const { deps, sink } = makeDeps(() => 'shop_test');
    const code = await runTestCommand(
      { noServices: false, watch: false },
      { ...deps, env: { NODE_ENV: 'development' } },
    );
    assert.equal(code, 1);
    assert.deepEqual(sink.state, { services: 0, loads: [], reconciles: [], ran: undefined });
    assert.match(sink.err.join('\n'), /NODE_ENV=test/);
    assert.ok(!sink.err.join('\n').includes('development'));
  });
});
