/**
 * Tests for the `.jsails/index.json` code index as core reads it: it is
 * fingerprinted by the content of the tree it describes, and a stale or
 * corrupt index is a hard error rather than a wrong answer. Building the
 * index from a scan is the project index's (`@jsails/dev`), tested there.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  CODE_INDEX_FILE,
  CODE_INDEX_VERSION,
  CodeIndexError,
  computeFingerprint,
  emitCodeIndex,
  hasCodeIndex,
  isFingerprintInput,
  parseCodeIndex,
  readCodeIndex,
  type CodeIndex,
} from '../../src/build/code-index.js';

const root = mkdtempSync(join(tmpdir(), 'jsails-code-index-'));
after(() => rmSync(root, { recursive: true, force: true }));
let seq = 0;

/** A project tree with the given files, keyed by project-relative path. */
function project(files: Readonly<Record<string, string>>): string {
  const dir = join(root, `case-${seq++}`);
  for (const [relative, contents] of Object.entries(files)) {
    const absolute = join(dir, relative);
    mkdirSync(join(absolute, '..'), { recursive: true });
    writeFileSync(absolute, contents);
  }
  return dir;
}

/** The fingerprint of `files`, as the build computes it over the same tree. */
function fingerprintOf(files: Readonly<Record<string, string>>): string {
  return computeFingerprint(
    Object.entries(files)
      .filter(([path]) => isFingerprintInput(path))
      .map(([path, contents]) => ({
        path,
        sha256: createHash('sha256').update(contents).digest('hex'),
      })),
  );
}

/** An index of `files` with two routes, as `build:meta` would write it. */
function indexOf(files: Readonly<Record<string, string>>): CodeIndex {
  return {
    version: CODE_INDEX_VERSION,
    fingerprint: fingerprintOf(files),
    routes: [
      {
        kind: 'page',
        route: '/',
        dynamic: false,
        catchAll: false,
        optionalCatchAll: false,
        params: [],
        file: 'pages/index.tsx',
        layoutCount: 0,
      },
      {
        kind: 'api',
        route: '/api/health',
        dynamic: false,
        catchAll: false,
        optionalCatchAll: false,
        params: [],
        file: 'api/health.ts',
        layoutCount: 0,
      },
    ],
    models: [],
    components: [],
    modules: [],
  };
}

/** Write the index artifact for the tree `files` under `dir`. */
function writeArtifacts(dir: string, files: Readonly<Record<string, string>> = ROUTES): void {
  mkdirSync(join(dir, '.jsails'), { recursive: true });
  writeFileSync(join(dir, '.jsails', CODE_INDEX_FILE), emitCodeIndex(indexOf(files)));
}

const ROUTES = {
  'pages/index.tsx': 'export default 1',
  'pages/blog/[slug].tsx': 'export default 1',
  'pages/docs/[...path].tsx': 'export default 1',
  'api/health.ts': 'export default 1',
};

describe('computeFingerprint', () => {
  it('covers source modules under convention and autoload directories only', () => {
    assert.equal(isFingerprintInput('pages/index.tsx'), true);
    assert.equal(isFingerprintInput('components/task-list.tsx'), true);
    assert.equal(isFingerprintInput('ui/button.tsx'), true);
    assert.equal(isFingerprintInput('pages/types.d.ts'), false);
    assert.equal(isFingerprintInput('pages/about.jsails'), true);
    assert.equal(isFingerprintInput('ui/card/card.jsails'), true);
    assert.equal(isFingerprintInput('scripts/card.jsails'), false);
    assert.equal(isFingerprintInput('README.md'), false);
    assert.equal(isFingerprintInput('scripts/run.ts'), false);
  });

  it('does not depend on input order', () => {
    const a = { path: 'pages/a.tsx', sha256: '1' };
    const b = { path: 'pages/b.tsx', sha256: '2' };
    assert.equal(computeFingerprint([a, b]), computeFingerprint([b, a]));
    assert.notEqual(computeFingerprint([a]), computeFingerprint([a, b]));
  });
});

describe('readCodeIndex', () => {
  it('reads a fresh index', () => {
    const dir = project(ROUTES);
    writeArtifacts(dir);
    assert.equal(readCodeIndex(dir).routes.length, 2);
    assert.equal(hasCodeIndex(dir), true);
  });

  it('reports missing_index when the artifact is absent', () => {
    const dir = project(ROUTES);
    assert.throws(
      () => readCodeIndex(dir),
      (error: unknown) => error instanceof CodeIndexError && error.code === 'missing_index',
    );
    assert.equal(hasCodeIndex(dir), false);
  });

  it('reports stale_index when a source file changed after the build', () => {
    const dir = project(ROUTES);
    writeArtifacts(dir);
    writeFileSync(join(dir, 'pages/index.tsx'), 'export default 2');
    assert.throws(
      () => readCodeIndex(dir),
      (error: unknown) =>
        error instanceof CodeIndexError &&
        error.code === 'stale_index' &&
        error.suggestion === 'run "jsails build:meta" to regenerate it',
    );
  });

  it('reports stale_index when a source file was added after the build', () => {
    const dir = project(ROUTES);
    writeArtifacts(dir);
    writeFileSync(join(dir, 'pages/about.tsx'), 'export default 3');
    assert.throws(
      () => readCodeIndex(dir),
      (error: unknown) => error instanceof CodeIndexError && error.code === 'stale_index',
    );
  });

  it('reports stale_index when a .jsails file was added, changed or removed', () => {
    const stale = (error: unknown): boolean =>
      error instanceof CodeIndexError && error.code === 'stale_index';
    const files = { ...ROUTES, 'pages/about.jsails': '<template><p>about</p></template>\n' };

    const added = project(files);
    writeArtifacts(added);
    assert.throws(() => readCodeIndex(added), stale);

    const dir = project(files);
    writeArtifacts(dir, files);
    assert.equal(readCodeIndex(dir).routes.length, 2);
    writeFileSync(join(dir, 'pages/about.jsails'), '<template><p>edited</p></template>\n');
    assert.throws(() => readCodeIndex(dir), stale);

    const removed = project(files);
    writeArtifacts(removed, files);
    rmSync(join(removed, 'pages/about.jsails'));
    assert.throws(() => readCodeIndex(removed), stale);
  });

  it('reports invalid_index for malformed JSON or a wrong version', () => {
    const dir = project(ROUTES);
    writeArtifacts(dir);
    const path = join(dir, '.jsails', CODE_INDEX_FILE);

    writeFileSync(path, 'not json');
    assert.throws(
      () => readCodeIndex(dir),
      (error: unknown) => error instanceof CodeIndexError && error.code === 'invalid_index',
    );

    writeFileSync(path, JSON.stringify({ version: 99 }));
    assert.throws(
      () => readCodeIndex(dir),
      (error: unknown) => error instanceof CodeIndexError && error.code === 'invalid_index',
    );
  });

  it('ignores files outside the fingerprint inputs', () => {
    const dir = project({ ...ROUTES, 'README.md': 'one' });
    writeArtifacts(dir);
    writeFileSync(join(dir, 'README.md'), 'two');
    assert.equal(readCodeIndex(dir).routes.length, 2);
  });

  it('round-trips through emit and parse', () => {
    const index = indexOf(ROUTES);
    assert.deepEqual(parseCodeIndex(emitCodeIndex(index)), index);
  });
});
