/**
 * Tests for the console's bare names: every server-side provider is imported
 * once, each name bound to the export it is, one that cannot load or lacks
 * the export is named, and nothing reaches `globalThis`.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';

import { loadConsoleSymbols } from '../../src/cli/console-symbols.js';

const root = mkdtempSync(join(tmpdir(), 'jsails-console-symbols-'));
after(() => {
  rmSync(root, { recursive: true, force: true });
});

function project(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(root, 'app-'));
  for (const [path, text] of Object.entries({ 'package.json': '{"type":"module"}', ...files })) {
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** The list a build writes: each name with a thunk of its provider. */
const symbols = `const values = () => import('./shared/values.js');
export default {
  version: 2,
  symbols: [
    { name: 'one', export: 'one', sides: 'both', from: 'shared/values.ts', load: values },
    { name: 'two', export: 'two', sides: 'server', from: 'shared/values.ts', load: values },
    {
      name: 'Card',
      export: 'default',
      sides: 'both',
      from: 'ui/card.jsails',
      load: () => import('./ui/card.js'),
    },
    {
      name: 'Gone',
      export: 'default',
      sides: 'both',
      from: 'ui/gone.jsails',
      load: () => import('./ui/gone.js'),
    },
    {
      name: 'broken',
      export: 'broken',
      sides: 'server',
      from: 'models/broken.ts',
      load: () => import('./models/broken.js'),
    },
    {
      name: 'absent',
      export: 'absent',
      sides: 'both',
      from: '@acme/not-installed',
      load: () => import('@acme/not-installed'),
    },
  ],
};
`;

describe('loadConsoleSymbols', () => {
  it('imports each provider once and names the ones that do not load', async () => {
    const dir = project({
      'dist/symbols.js': symbols,
      'dist/shared/values.js': 'export const one = 1; export const two = { one };',
      'dist/models/broken.js': "throw new Error('at load');",
      // A component's module exports it as its default only.
      'dist/ui/card.js': 'export default function Card() { return null; }',
      'dist/ui/gone.js': 'export const Gone = 1;',
    });
    const before = Object.getOwnPropertyNames(globalThis);
    const { values, unavailable } = await loadConsoleSymbols(dir);
    assert.deepEqual(Object.keys(values).sort(), ['Card', 'one', 'two']);
    assert.equal(values['one'], 1);
    assert.deepEqual(values['two'], { one: 1 });
    assert.equal(typeof values['Card'], 'function');
    assert.equal((values['Card'] as { name: string }).name, 'Card');
    assert.deepEqual([...unavailable].sort(), [
      '@acme/not-installed',
      'models/broken.ts',
      'ui/gone.jsails',
    ]);
    assert.deepEqual(Object.getOwnPropertyNames(globalThis), before);
  });

  it('offers nothing in a project that was never built', async () => {
    assert.deepEqual(await loadConsoleSymbols(project({})), { values: {}, unavailable: [] });
  });

  it('offers nothing of a list of another version', async () => {
    for (const list of [
      'export default { version: 2, symbols: 1 };',
      // Before each name carried its export: rebuilt, it binds them right.
      "export default { version: 1, symbols: [{ name: 'one', sides: 'both', from: 'shared/values.ts', load: () => import('./shared/values.js') }] };",
    ]) {
      const dir = project({
        'dist/symbols.js': list,
        'dist/shared/values.js': 'export const one = 1;',
      });
      assert.deepEqual(await loadConsoleSymbols(dir), { values: {}, unavailable: [] });
    }
  });
});
