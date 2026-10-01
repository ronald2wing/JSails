/**
 * Tests for `scripts/check-src-structure.mjs`: every rule on a planted tree,
 * with the same verdict, message paths and exception keys whichever platform
 * runs it (the tree is also read as a Windows machine sees it).
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';

import { structureViolations, treeRoots } from '../check-src-structure.mjs';
import { repoRoot } from '../workspaces.mjs';
import { windowsView } from './fixtures/windows-view.mjs';

/** The violations of the trees under `root`, read as Windows would. */
function violationsOnWindows(root, trees, options = {}) {
  const view = windowsView(root);
  return structureViolations({
    root: view.root,
    trees: trees.map(view.toWindows),
    pathApi: view.path,
    fs: view.fs,
    ...options,
  });
}

describe('the repository trees', () => {
  it('hold every rule, read on Windows too', () => {
    const trees = treeRoots();
    assert.ok(trees.length > 0);
    assert.deepEqual(violationsOnWindows(repoRoot, trees), structureViolations());
    assert.deepEqual(structureViolations(), []);
  });
});

describe('a planted tree', () => {
  const root = mkdtempSync(join(tmpdir(), 'jsails-structure-'));
  after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of [
    'core/src/clean.ts',
    'core/src/area/disk.ts',
    'core/src/area/disk/key.ts',
    'core/src/area/internal/key.ts',
    'core/src/area/asset-helpers.ts',
    'core/test/area/disk.test.ts',
    'core/test/area/disk/key.test.ts',
    'core/test/render-helpers.test.ts',
    'core/test/notes/utils.md',
    // Not collisions: the names differ in case, or by a trailing dot.
    'core/src/form.ts',
    'core/src/Form/field.ts',
    'core/src/list..ts',
    'core/src/list/item.ts',
  ]) {
    const file = join(root, ...path.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
  }
  const trees = [join(root, 'core', 'src'), join(root, 'core', 'test')];
  const collisions = [
    'core/src/area/disk.ts: file and directory share basename "disk/"',
    'core/test/area/disk.test.ts: file and directory share basename "disk/"',
  ];
  const names = [
    'core/src/area/asset-helpers.ts: name ends in role suffix "-helpers" — name the concept instead',
    'core/src/area/internal/: banned generic name "internal"',
    'core/test/render-helpers.test.ts: name ends in role suffix "-helpers" — name the concept instead',
  ];

  for (const [platform, violations] of [
    ['this platform', (options) => structureViolations({ root, trees, ...options })],
    ['Windows', (options) => violationsOnWindows(root, trees, options)],
  ]) {
    it(`reports each violation by its / path on ${platform}`, () => {
      assert.deepEqual(violations().sort(), [...collisions, ...names].sort());
    });

    it(`matches an exception below the tree root on ${platform}`, () => {
      assert.deepEqual(
        violations({ exceptions: new Map([['area/disk', 'a reason']]) }).sort(),
        names,
      );
    });
  }
});
