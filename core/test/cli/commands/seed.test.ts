/**
 * Tests for `validateSeedConfig` and `runSeedCommand` (`jsails seed`), plus the
 * subprocess path against a fixture project.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

import type { SchemaCommandIo } from '../../../src/cli/config-loader.js';
import {
  runSeedCommand,
  validateSeedConfig,
  type SeedCommandDeps,
} from '../../../src/cli/commands/seed.js';
import { commandTable } from './schema-command-table.js';

/**
 * The `seed` command is exercised through its dependency seam, with the data
 * layer's `seed` command faked: opening the database and running the seeders
 * is tested where it lives (`packages/database/test/cli`). A few subprocess
 * cases cover the CLI wiring: help surface, the default config path, and
 * cross-command flag gating.
 */

const tmpRoot = mkdtempSync(
  join(fileURLToPath(new URL('../..', import.meta.url)), 'seed-fixture-'),
);

after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

const SEEDERS = [{ name: 'first' }, { name: 'second' }];

interface Harness {
  readonly calls: { seeders: readonly unknown[]; options: object; io: SchemaCommandIo }[];
  readonly lines: string[];
  readonly deps: SeedCommandDeps;
}

/** A config of {@link SEEDERS} whose data layer reports `ran`. */
function makeHarness(ran: readonly string[]): Harness {
  const calls: Harness['calls'] = [];
  const lines: string[] = [];
  const commands = commandTable({
    seed(seeders, options, io) {
      calls.push({ seeders, options, io });
      return Promise.resolve(ran);
    },
  });
  const deps: SeedCommandDeps = {
    loadConfig: () => Promise.resolve({ commands, seeders: SEEDERS }),
    env: { DATABASE_NAME: 'app' },
    stdout: (text) => lines.push(text),
  };
  return { calls, lines, deps };
}

describe('validateSeedConfig', () => {
  const database = { [Symbol.for('jsails.database.schema-config')]: commandTable() };

  it('rejects a non-object default export', () => {
    assert.throws(() => validateSeedConfig(null, 'jsails.seed.js'), /is invalid: not_an_object/);
    assert.throws(() => validateSeedConfig('nope', 'jsails.seed.js'), /is invalid: not_an_object/);
  });

  it('rejects a missing or invalid seeder list', () => {
    for (const seeders of [undefined, {}, 'first']) {
      assert.throws(
        () => validateSeedConfig({ database, seeders }, 'jsails.seed.js'),
        /is invalid: invalid_seeders/,
      );
    }
  });

  it('rejects a database that is not a schema config', () => {
    for (const other of [undefined, {}, { [Symbol.for('jsails.database.schema-config')]: {} }]) {
      assert.throws(
        () => validateSeedConfig({ database: other, seeders: [] }, 'jsails.seed.js'),
        /is invalid: missing_database/,
      );
    }
  });

  it('accepts a schema config and its seeders', () => {
    const config = validateSeedConfig({ database, seeders: SEEDERS }, 'jsails.seed.js');
    assert.equal(config.seeders, SEEDERS);
    assert.equal(typeof config.commands.seed, 'function');
  });
});

describe('runSeedCommand', () => {
  it('hands the data layer every seeder and prints the ones it ran', async () => {
    const { calls, lines, deps } = makeHarness(['first', 'second']);

    assert.equal(await runSeedCommand('jsails.seed.js', {}, deps), 0);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.seeders, SEEDERS);
    assert.deepEqual(calls[0]?.options, {});
    assert.equal(calls[0]?.io.configPath, 'jsails.seed.js');
    assert.equal(calls[0]?.io.env, deps.env);
    assert.deepEqual(lines, ['Seeded first', 'Seeded second']);
  });

  it('asks for the named seeders only', async () => {
    const { calls, lines, deps } = makeHarness(['second']);

    assert.equal(await runSeedCommand('jsails.seed.js', { names: ['second'] }, deps), 0);

    assert.deepEqual(calls[0]?.options, { names: ['second'] });
    assert.deepEqual(lines, ['Seeded second']);
  });

  it('prints a no-op message when nothing runs', async () => {
    const { lines, deps } = makeHarness([]);
    assert.equal(await runSeedCommand('jsails.seed.js', {}, deps), 0);
    assert.deepEqual(lines, ['No seeders to run.']);
  });

  it('fails with the failure of the data layer', async () => {
    const { deps } = makeHarness([]);
    const failing: SeedCommandDeps = {
      ...deps,
      loadConfig: () => Promise.resolve({ commands: commandTable(), seeders: SEEDERS }),
    };
    await assert.rejects(runSeedCommand('jsails.seed.js', {}, failing), /unexpected seed/);
  });
});

// ---------------------------------------------------------------------------
// subprocess: CLI wiring
// ---------------------------------------------------------------------------

const cliPath = fileURLToPath(new URL('../../../src/cli/bin.cjs', import.meta.url));

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], cwd: string): CliResult {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('cli: seed subprocess', () => {
  it('surfaces seed, queue, and make in help', () => {
    const result = runCli(['--help'], tmpRoot);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /seed/);
    assert.match(result.stdout, /queue/);
    for (const type of [
      'page',
      'api',
      'job',
      'model',
      'command',
      'server-component',
      'serializer',
      'middleware',
      'content',
    ]) {
      assert.match(result.stdout, new RegExp(`^ {2}make:${type}\\s`, 'm'), type);
    }
  });

  it('fails to load the default jsails.seed.js when absent', () => {
    const dir = join(tmpRoot, 'seed-missing-config');
    mkdirSync(dir, { recursive: true });
    const result = runCli(['seed'], dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /config jsails\.seed\.js was not found/);
  });

  it('refuses --json, which seed does not declare', () => {
    const result = runCli(['seed', '--json'], tmpRoot);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /^jsails: unknown option --json$/m);
  });
});
