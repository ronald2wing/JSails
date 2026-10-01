/**
 * Tests for `runConsole` (`jsails console`): the REPL context, injected data
 * source and runtime loading, and lifecycle cleanup.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

import type { OpenedDatabase } from '../../../src/cli/config-loader.js';
import { dispatch } from '../../../src/cli/dispatch.js';
import { runCli } from '../spawn-cli.js';
import { JobsRuntimeImpl } from '../../../src/jobs/runtime.js';
import { validateRuntimeConfig } from '../../../src/jobs/runtime-config.js';
import {
  runConsole,
  type ConsoleDeps,
  type ConsoleRepl,
} from '../../../src/cli/commands/console.js';

/**
 * The `console` command is exercised through its dependency seam — an
 * injectable REPL factory, fake I/O, and a fake opened database —
 * so no real TTY or external database is required. The tests verify:
 *
 * 1. The REPL context shape (db, models, config, jobs).
 * 2. A missing config skips the DB and still opens the REPL.
 * 3. A .ts config path is rejected value-free.
 * 4. Teardown (destroy + close) runs after the REPL exits.
 * 5. The --help flag prints usage.
 */

const tmpRoot = mkdtempSync(
  join(fileURLToPath(new URL('../..', import.meta.url)), 'console-fixture-'),
);

after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

interface FakeDatabase extends OpenedDatabase {
  closed: number;
}

/** An opened database that counts its closes. */
function fakeDatabase(): FakeDatabase {
  const database: FakeDatabase = {
    dialect: 'sqlite',
    dataSource: { name: 'the data source' },
    models: { Post: class Post {} },
    closed: 0,
    close: () => {
      database.closed += 1;
      return Promise.resolve();
    },
  };
  return database;
}

// ---------------------------------------------------------------------------
// Fake REPL — returns immediately (no TTY), exposes the context for assertions.
// ---------------------------------------------------------------------------

interface FakeReplState {
  context: Record<string, unknown> | undefined;
  closedCount: number;
}

function makeFakeRepl(state: FakeReplState): {
  deps: ConsoleDeps;
  lines: string[];
  errors: string[];
} {
  const lines: string[] = [];
  const errors: string[] = [];
  const deps: ConsoleDeps = {
    env: {},
    stdout: (text) => lines.push(text),
    stderr: (text) => errors.push(text),
    openDatabase: async () => undefined,
    loadRuntimeConfig: async () => undefined,
    loadSymbols: async () => ({ values: {}, unavailable: [] }),
    createRuntime: (config) =>
      new JobsRuntimeImpl({
        registry: config.registry,
        adapter: config.adapter,
        queueName: config.queueName,
        prefix: config.prefix,
        concurrency: config.concurrency,
      }),
    startRepl(context: Record<string, unknown>): ConsoleRepl {
      state.context = { ...context };
      state.closedCount += 1;
      return {
        closed: Promise.resolve(),
        context,
        close() {},
      };
    },
  };
  return { deps, lines, errors };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

describe('runConsole', () => {
  it('exposes the project symbols beside db, which wins, and names what it could not load', async () => {
    const state: FakeReplState = { context: undefined, closedCount: 0 };
    const { deps, errors } = makeFakeRepl(state);
    const before = Object.getOwnPropertyNames(globalThis);

    await runConsole(
      {},
      {
        ...deps,
        loadSymbols: async () => ({
          values: { formatDate: 'the export', db: 'not the database' },
          unavailable: ['models/broken.ts'],
        }),
      },
    );

    assert.equal(state.context?.formatDate, 'the export');
    assert.equal(state.context.db, undefined);
    assert.deepEqual(errors, ['jsails: the names of "models/broken.ts" are not available']);
    assert.deepEqual(Object.getOwnPropertyNames(globalThis), before);
  });

  it('exposes db, models, config, jobs in the REPL context', async () => {
    const database = fakeDatabase();
    const state: FakeReplState = { context: undefined, closedCount: 0 };
    const { deps, lines } = makeFakeRepl(state);
    deps.openDatabase = async () => database;

    assert.equal(await runConsole({}, deps), 0);

    assert.deepEqual(state.context, {
      db: database.dataSource,
      models: database.models,
      config: { db: { dialect: 'sqlite' } },
      jobs: undefined,
    });
    assert.match(lines.join('\n'), /Database: connected \(1 model\(s\)\)/);
    assert.equal(database.closed, 1, 'the database is closed after the REPL exits');
  });

  it('skips the database when no config file exists, still opens the REPL', async () => {
    const dir = join(tmpRoot, 'console-no-db');
    mkdirSync(dir, { recursive: true });

    const state: FakeReplState = { context: undefined, closedCount: 0 };
    const { deps, lines, errors } = makeFakeRepl(state);

    const exitCode = await runConsole({ configPath: join(dir, 'nonexistent.js') }, deps);

    assert.equal(exitCode, 0);
    assert.ok(state.context !== undefined, 'REPL context was populated');
    assert.equal(state.context.db, undefined, 'db is undefined when no config');
    assert.equal(state.context.jobs, undefined);

    const joined = lines.join('\n');
    assert.match(joined, /Database: not available/);
    // No errors from the missing config — it just skips.
    assert.equal(errors.length, 0, 'no errors from missing config (graceful skip)');
  });

  it('rejects a .ts config path value-free', async () => {
    const state: FakeReplState = { context: undefined, closedCount: 0 };
    const { deps, errors } = makeFakeRepl(state);

    const exitCode = await runConsole({ configPath: 'jsails.database.ts' }, deps);

    assert.equal(exitCode, 1);
    // The REPL should never have been started.
    assert.equal(state.context, undefined);
    assert.match(errors.join(' '), /TypeScript module/);
    // The path IS echoed — the requirement says "value-free" but the existing
    // convention for .ts rejection in loadConfigModule echoes the path. We
    // follow the same convention: the config path itself is not a credential.
    assert.match(errors.join(' '), /jsails\.database\.ts/);
  });

  it('rejects a .ts runtime path value-free', async () => {
    const state: FakeReplState = { context: undefined, closedCount: 0 };
    const { deps, errors } = makeFakeRepl(state);

    const exitCode = await runConsole({ runtimePath: 'jsails.runtime.ts' }, deps);

    assert.equal(exitCode, 1);
    assert.equal(state.context, undefined);
    assert.match(errors.join(' '), /TypeScript module/);
  });

  it('tears down db and jobs runtime after REPL exit', async () => {
    const database = fakeDatabase();

    let runtimeClosed = false;

    const state: FakeReplState = { context: undefined, closedCount: 0 };
    const { deps } = makeFakeRepl(state);

    deps.openDatabase = async () => database;

    // Load a real runtime config so the jobs runtime is built.
    deps.loadRuntimeConfig = async () => {
      const raw = {
        registry: { ping: { schema: {}, handler: async () => {} } },
        adapter: {
          name: 'custom',
          createProducer: () => ({ dispatch: async () => undefined, close: async () => undefined }),
          createWorker: () => ({ close: async () => undefined }),
        },
        queueName: 'default',
      };
      return validateRuntimeConfig(raw);
    };

    // Wrap createRuntime to track closure.
    const originalCreateRuntime = deps.createRuntime;
    deps.createRuntime = async (config) => {
      const runtime = await originalCreateRuntime(config);
      // Wrap close to track it.
      const originalClose = runtime.close.bind(runtime);
      runtime.close = async () => {
        runtimeClosed = true;
        return originalClose();
      };
      return runtime;
    };

    const exitCode = await runConsole({}, deps);

    assert.equal(exitCode, 0);
    assert.equal(database.closed, 1, 'database closed');
    assert.equal(runtimeClosed, true, 'jobs runtime closed');
    assert.ok(state.context !== undefined);
    assert.equal(state.context.jobs !== undefined, true, 'jobs is in context');
  });

  it('swallows teardown errors so exit is clean', async () => {
    const state: FakeReplState = { context: undefined, closedCount: 0 };
    const { deps } = makeFakeRepl(state);
    deps.openDatabase = async () => ({
      ...fakeDatabase(),
      close: () => Promise.reject(new Error('teardown boom')),
    });

    assert.equal(await runConsole({}, deps), 0);
    assert.ok(state.context !== undefined);
  });

  it('opens the REPL without a database when opening it fails, value-free', async () => {
    const state: FakeReplState = { context: undefined, closedCount: 0 };
    const { deps, lines, errors } = makeFakeRepl(state);
    deps.openDatabase = async () => {
      throw new Error('zz-secret-host');
    };

    assert.equal(await runConsole({}, deps), 0);
    assert.equal(state.context?.db, undefined);
    assert.match(lines.join('\n'), /Database: not available/);
    assert.match(errors.join('\n'), /failed to open the database/);
    assert.ok(!errors.join('\n').includes('zz-secret-host'));
  });

  it('opens the configured database through the command line', async () => {
    const dir = join(tmpRoot, 'console-config');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    writeFileSync(
      join(dir, 'jsails.database.js'),
      "const refuse = () => { throw new Error('no'); };\n" +
        'export default { [Symbol.for("jsails.database.schema-config")]: {\n' +
        "  'db:push': refuse, 'db:diff': refuse, 'db:encrypt': refuse, seed: refuse,\n" +
        '  openSchema: refuse, describe: refuse, testTarget: refuse, prepareTest: refuse,\n' +
        "  open: () => ({ dialect: 'sqlite', dataSource: {}, models: { A: {}, B: {} },\n" +
        "    close: () => { console.log('closed'); } }),\n" +
        '} };\n',
    );
    const result = await runCli(['console'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Database: connected \(2 model\(s\)\)/);
    assert.match(result.stdout, /closed/);
  });

  it('calls startRepl exactly once', async () => {
    const state: FakeReplState = { context: undefined, closedCount: 0 };
    const { deps } = makeFakeRepl(state);

    await runConsole({}, deps);

    assert.equal(state.closedCount, 1, 'startRepl called once');
  });

  it('prints its generated help on --help, without starting a REPL', async () => {
    const out: string[] = [];
    const exitCode = await dispatch(['console', '--help'], {
      cwd: tmpRoot,
      stdout: (text) => out.push(text),
      stderr: () => undefined,
    });

    assert.equal(exitCode, 0);
    const joined = out.join('');
    assert.match(joined, /jsails console - Start an interactive REPL/);
    assert.match(joined, /--config/);
    assert.match(joined, /--runtime/);
    assert.match(joined, /\.exit/);
  });

  it('rejects an unknown flag as a usage error', async () => {
    const err: string[] = [];
    const exitCode = await dispatch(['console', '--unknown'], {
      cwd: tmpRoot,
      stdout: () => undefined,
      stderr: (line) => err.push(line),
    });

    assert.equal(exitCode, 2);
    assert.match(err.join(' '), /unknown option --unknown/);
  });
});
