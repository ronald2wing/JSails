/**
 * Tests for the `sfc-lint` gate's logic (`scripts/sfc-lint.mjs`): it finds
 * every `.jsails` file outside generated and installed trees and names one no
 * listed project holds, and it reports a planted floating promise in
 * `<script setup>` and a typed `no-unnecessary-condition` in a template
 * expression at their `.jsails` positions, and a component that does not
 * type-check as not linted. The lint reads `@jsails/dev`'s build.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { ESLint } from 'eslint';

import { jsailsFiles, lintSfcProject, unlistedFiles } from '../sfc-lint.mjs';
import { repoPath, repoRoot } from '../workspaces.mjs';

const LINT_MODULE = join(repoRoot, 'packages', 'dev', 'dist', 'src', 'commands', 'lint.js');

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const write = (path, text) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};

describe('the .jsails files of the tree', () => {
  it('skips generated and installed trees, and names the files no project holds', () => {
    const root = mkdtempSync(join(tmpdir(), 'sfc-lint-test-'));
    roots.push(root);
    for (const file of [
      'site/pages/index.jsails',
      'site/ui/card/card.jsails',
      'other/pages/x.jsails',
      'site/node_modules/pkg/y.jsails',
      'site/.jsails/sfc/pages/index.jsails',
      'site/dist/z.jsails',
      'test-results/copy/w.jsails',
      'site/pages/notes.jsails.md',
    ]) {
      write(join(root, file), '<template><p>x</p></template>\n');
    }
    const files = jsailsFiles(root);
    assert.deepEqual(files, [
      'other/pages/x.jsails',
      'site/pages/index.jsails',
      'site/ui/card/card.jsails',
    ]);
    assert.deepEqual(unlistedFiles(files, [{ name: 'site', dir: 'site' }]), [
      'other/pages/x.jsails',
    ]);
    assert.deepEqual(unlistedFiles(files, [{ name: 'si', dir: 'si' }]), files);
  });

  it('finds every .jsails file of the checkout in a listed project', () => {
    assert.deepEqual(unlistedFiles(jsailsFiles()), []);
  });
});

describe('linting a project', () => {
  let lintProject;
  before(async () => {
    if (!existsSync(LINT_MODULE)) {
      throw new Error('sfc-lint reads packages/dev/dist: run npm run build first');
    }
    ({ lintProject } = await import(pathToFileURL(LINT_MODULE).href));
  });

  it('reports typed rules at the .jsails position and an untyped component as not linted', async () => {
    const parent = join(repoRoot, 'test-results');
    mkdirSync(parent, { recursive: true });
    const source = mkdtempSync(join(parent, 'sfc-lint-test-'));
    roots.push(source);
    write(
      join(source, 'pages', 'index.jsails'),
      [
        '<script setup lang="ts">',
        'async function ping(): Promise<void> {}',
        'ping();',
        "const title = 'Home';",
        '</script>',
        '',
        '<template>',
        "  <h1>{{ title ?? 'none' }}</h1>",
        '</template>',
        '',
      ].join('\n'),
    );
    write(
      join(source, 'pages', 'broken.jsails'),
      [
        '<script setup lang="ts">',
        "const n: number = 'x';",
        '</script>',
        '',
        '<template>',
        '  <p>{{ n }}</p>',
        '</template>',
        '',
      ].join('\n'),
    );
    const dir = repoPath(source);
    const failures = await lintSfcProject({ name: 'planted', dir }, { lintProject, ESLint });
    assert.deepEqual(
      failures.map((failure) => failure.split(': ').slice(0, 2).join(': ')),
      [
        `${dir}/pages/index.jsails:3:1: error @typescript-eslint/no-floating-promises`,
        `${dir}/pages/index.jsails:8:10: error @typescript-eslint/no-unnecessary-condition`,
        `${dir}: not linted (pages/broken.jsails):\npages/broken.jsails`,
      ],
    );
    assert.match(failures.at(-1) ?? '', /broken\.jsails: not linted, it does not type-check/);
  });
});
