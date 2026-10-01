/**
 * Tests for the dev watcher's change classification and class merging.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  classifyChange,
  mergeChangeClasses,
  type ChangeClass,
} from '../../src/dev/change-classify.js';

/** Every id of `ids` is of class `expected`. */
function classified(expected: ChangeClass, ids: readonly string[]): void {
  for (const id of ids) assert.equal(classifyChange(id), expected, id);
}

describe('classifyChange', () => {
  it('builds for a source of the app, wherever it lies', () => {
    classified('rebuild', [
      'pages/index.tsx',
      'pages/about.jsails',
      'pages/out/index.tsx',
      'api/health.ts',
      'models/post.ts',
      'shared/types.mts',
      'src/app/application.ts',
      'ui/styles.css',
      'client/main.tsx',
      'server/data.json',
      'components/logo.svg',
    ]);
  });

  it('builds for a compiled JavaScript module, and for what decides a build', () => {
    classified('rebuild', [
      'pages/legacy.js',
      'client/main.js',
      'vite.config.ts',
      'vite.config.js',
      'tsconfig.json',
      'tsconfig.client.json',
    ]);
  });

  it('restarts for a module Node loads as it is, and for the manifest', () => {
    classified('restart', ['jsails.app.js', 'config/database.mjs', 'legacy.cjs', 'package.json']);
  });

  it('ignores what a build writes, or it would never end', () => {
    classified('ignore', [
      'dist/manifest.js',
      'dist/pages/index.js',
      'dist/client.json',
      'public/assets/app-1a2b3c4d.js',
      'public/assets/style-1a2b3c4d.css',
      'out/assets/app.js',
      '.jsails/index.json',
      '.jsails/register.d.ts',
      '.content-cache/posts.json',
    ]);
  });

  it('ignores dependencies, data, tests, and the config of other tools', () => {
    classified('ignore', [
      'node_modules/jsails/dist/index.js',
      'app/node_modules/x/index.js',
      '.git/index',
      'public/favicon.ico',
      'storage/uploads/a.json',
      'test/app.test.ts',
      'test-results/timings.json',
      'playwright.config.ts',
      'package-lock.json',
      'models/post.d.ts',
      'content/posts/a.md',
      'README',
      '.env',
    ]);
  });

  it('ignores paths outside the project root', () => {
    classified('ignore', ['', '/etc/passwd', '../evil.js']);
  });

  it('reads only / as a separator; the watcher converts platform paths first', () => {
    classified('ignore', ['public\\assets\\app.css']);
    classified('restart', ['node_modules\\x/index.js']);
  });
});

describe('mergeChangeClasses', () => {
  it('lets a restart subsume a build, and a build subsume nothing', () => {
    assert.equal(mergeChangeClasses(['rebuild', 'restart']), 'restart');
    assert.equal(mergeChangeClasses(['restart', 'rebuild']), 'restart');
    assert.equal(mergeChangeClasses(['ignore', 'rebuild']), 'rebuild');
    assert.equal(mergeChangeClasses(['ignore', 'ignore']), 'ignore');
    assert.equal(mergeChangeClasses([]), 'ignore');
  });
});
