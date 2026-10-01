/**
 * Tests for `scripts/build-codemap.mjs`: the map is the same whichever
 * platform builds it (the checkout is also read as a Windows machine sees it),
 * and every key and message is a repo-relative `/` path.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';

import { buildCodemap } from '../build-codemap.mjs';
import { repoRoot, workspaceDirs } from '../workspaces.mjs';
import { windowsView } from './fixtures/windows-view.mjs';

/** The map of the checkout at `root`, built as Windows would. */
function buildOnWindows(root, options = {}) {
  const view = windowsView(root);
  return buildCodemap({
    root: view.root,
    workspaces: workspaceDirs(root).map(view.toWindows),
    pathApi: view.path,
    fs: view.fs,
    ...options,
  });
}

describe('the repository map', () => {
  it('is the same built on Windows', () => {
    const here = buildCodemap();
    const windows = buildOnWindows(repoRoot);
    assert.deepEqual(windows.problems, here.problems);
    // Not assert.equal: its message would print the whole map twice.
    assert.ok(windows.output === here.output, 'the Windows map differs');
    assert.match(windows.output, /^packages\/admin\/src\/$/m);
  });
});

describe('a planted repository', () => {
  const root = mkdtempSync(join(tmpdir(), 'jsails-codemap-'));
  after(() => rmSync(root, { recursive: true, force: true }));
  const plant = (path, text) => {
    const file = join(root, ...path.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const json = (value) => `${JSON.stringify(value)}\n`;
  plant('package.json', json({ private: true, workspaces: ['core', 'packages/*'] }));
  plant(
    'core/package.json',
    json({
      name: 'jsails',
      exports: { '.': './dist/src/index.js', './deep': './dist/src/area/deep/plain.js' },
    }),
  );
  plant('core/src/index.ts', '/** The root barrel. */\n');
  plant('core/src/area/known/one.ts', '/** One thing. */\n');
  plant('core/src/area/deep/plain.ts', 'export {};\n');
  for (const preset of ['starter', 'starter-cli', 'starter-web']) {
    plant(`core/templates/${preset}/app.ts.template`, '');
  }
  plant(
    'packages/live/package.json',
    json({ name: '@jsails/live', description: 'live pages', jsails: {} }),
  );
  plant('packages/live/src/nested/bare.ts', 'export {};\n');

  const summaries = {
    'core/src/area': 'an area',
    'core/src/area/known': 'the known directory',
    'core/src/gone/away': 'a removed directory',
    'core/templates': 'presets',
    'core/templates/starter': 'static',
    'core/templates/starter-cli': 'cli',
    'core/templates/starter-web': 'web',
  };
  const problems = [
    'core/src/area/deep/: no index.ts header and no entry in DIRECTORY_SUMMARIES',
    'core/src/area/deep/plain.ts: no module header',
    'packages/live/src/nested/: no index.ts header and no entry in DIRECTORY_SUMMARIES',
    'packages/live/src/nested/bare.ts: no module header',
    'core/src/area/deep/plain.ts: no module header (subpath ./deep)',
    'core/src/gone/away/: listed in DIRECTORY_SUMMARIES but missing',
  ];

  for (const [platform, build] of [
    ['this platform', () => buildCodemap({ root, summaries })],
    ['Windows', () => buildOnWindows(root, { summaries })],
  ]) {
    it(`finds nested summaries and names problems with / on ${platform}`, () => {
      const map = build();
      assert.deepEqual(map.problems, problems);
      assert.match(map.output, /known\/ +# the known directory$/m);
      assert.match(map.output, /^packages\/live\/src\/$/m);
    });
  }

  it('is the same built on Windows', () => {
    assert.equal(
      buildOnWindows(root, { summaries }).output,
      buildCodemap({ root, summaries }).output,
    );
  });
});
