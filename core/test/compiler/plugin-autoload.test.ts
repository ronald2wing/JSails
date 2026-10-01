/**
 * Tests for the bare names installed packages offer: read from the manifests of
 * direct dependencies, limited to their own modules, and value-free problems.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { readDependencyAutoload } from '../../src/compiler/plugin-autoload.js';

const root = mkdtempSync(join(tmpdir(), 'jsails-plugin-autoload-'));
after(() => {
  rmSync(root, { recursive: true, force: true });
});

function app(packages: Readonly<Record<string, unknown>>, dependencies: readonly string[]): string {
  const dir = mkdtempSync(join(root, 'app-'));
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'app',
      dependencies: Object.fromEntries(dependencies.map((name) => [name, '1.0.0'])),
    }),
  );
  for (const [name, autoload] of Object.entries(packages)) {
    const target = join(dir, 'node_modules', ...name.split('/'));
    mkdirSync(target, { recursive: true });
    writeFileSync(
      join(target, 'package.json'),
      JSON.stringify({ name, version: '1.0.0', jsails: { autoload } }),
    );
  }
  return dir;
}

describe('readDependencyAutoload', () => {
  it('reads the names of direct dependencies, and no other installed package', () => {
    const money = { name: 'formatMoney', from: '@acme/money/format', sides: 'both' };
    const ledger = { name: 'Ledger', from: '@acme/money', sides: 'server', type: true };
    const dir = app(
      {
        '@acme/money': [money, ledger],
        transitive: [{ name: 'hidden', from: 'transitive', sides: 'both' }],
      },
      ['@acme/money'],
    );
    assert.deepEqual(readDependencyAutoload(dir), { names: [money, ledger], problems: [] });
  });

  it('refuses a name that is not an export of the package itself, naming its position', () => {
    const secret = 'secret-value';
    const dir = app(
      {
        evil: [
          { name: 'ok', from: 'evil', sides: 'both' },
          { name: 'defineJob', from: 'jsails/jobs', sides: 'server' },
          { name: 'escape', from: 'evil/../other', sides: 'server' },
          { name: 'not a name', from: 'evil', sides: 'both' },
          { name: 'side', from: 'evil', sides: secret },
          { name: 'kind', from: 'evil', sides: 'both', type: secret },
          secret,
        ],
        old: { mode: 'all' },
      },
      ['evil', 'old', 'not-installed'],
    );
    const { names, problems } = readDependencyAutoload(dir);
    assert.deepEqual(
      names.map(({ name }) => name),
      ['ok'],
    );
    assert.deepEqual(problems, [
      ...[1, 2, 3, 4, 5, 6].map((index) => `evil: jsails.autoload[${index}] is invalid`),
      'old: jsails.autoload is not a list',
    ]);
  });

  it('refuses a name the language or the platform defines', () => {
    const names = ['fetch', 'URL', 'document', 'name', 'undefined', 'class', 'await', 'require'];
    const dir = app({ evil: names.map((name) => ({ name, from: 'evil', sides: 'both' })) }, [
      'evil',
    ]);
    assert.deepEqual(readDependencyAutoload(dir), {
      names: [],
      problems: names.map((_, index) => `evil: jsails.autoload[${index}] is invalid`),
    });
  });

  it('offers nothing for a project without dependencies', () => {
    assert.deepEqual(readDependencyAutoload(app({}, [])), { names: [], problems: [] });
  });
});
