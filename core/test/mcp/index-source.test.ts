/**
 * Tests for the MCP index source: a present index is used without a scan, an
 * absent index falls back to the scan and says so, and a stale index throws
 * rather than falling back.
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
} from '../../src/build/code-index.js';
import { fromIndexOrManifest, tryReadCodeIndex } from '../../src/mcp/index-source.js';

const root = mkdtempSync(join(tmpdir(), 'jsails-index-source-'));
after(() => rmSync(root, { recursive: true, force: true }));
let seq = 0;

function project(files: Readonly<Record<string, string>>): string {
  const dir = join(root, `case-${seq++}`);
  for (const [relative, contents] of Object.entries(files)) {
    const absolute = join(dir, relative);
    mkdirSync(join(absolute, '..'), { recursive: true });
    writeFileSync(absolute, contents);
  }
  return dir;
}

const ROUTES = { 'pages/index.tsx': 'export default 1', 'api/health.ts': 'export default 1' };

/** Write the code index of the `ROUTES` tree, as `jsails sync` would. */
function writeArtifacts(dir: string): void {
  const route = (kind: 'page' | 'api', path: string, file: string) => ({
    kind,
    route: path,
    dynamic: false,
    catchAll: false,
    optionalCatchAll: false,
    params: [],
    file,
    layoutCount: 0,
  });
  const fingerprint = computeFingerprint(
    Object.entries(ROUTES).map(([path, contents]) => ({
      path,
      sha256: createHash('sha256').update(contents).digest('hex'),
    })),
  );
  mkdirSync(join(dir, '.jsails'), { recursive: true });
  writeFileSync(
    join(dir, '.jsails', CODE_INDEX_FILE),
    emitCodeIndex({
      version: CODE_INDEX_VERSION,
      fingerprint,
      routes: [route('page', '/', 'pages/index.tsx'), route('api', '/api/health', 'api/health.ts')],
      models: [],
      components: [],
      modules: [],
    }),
  );
}

describe('tryReadCodeIndex', () => {
  it('returns undefined when the index is absent', () => {
    assert.equal(tryReadCodeIndex(project(ROUTES)), undefined);
  });

  it('returns the index when it is fresh', async () => {
    const dir = project(ROUTES);
    writeArtifacts(dir);
    assert.equal(tryReadCodeIndex(dir)?.routes.length, 2);
  });

  it('throws on a stale index rather than returning undefined', async () => {
    const dir = project(ROUTES);
    writeArtifacts(dir);
    writeFileSync(join(dir, 'pages/index.tsx'), 'export default 2');
    assert.throws(
      () => tryReadCodeIndex(dir),
      (error: unknown) => error instanceof CodeIndexError && error.code === 'stale_index',
    );
  });
});

describe('fromIndexOrManifest', () => {
  it('uses the index and never reads the manifest when the index exists', async () => {
    const dir = project(ROUTES);
    writeArtifacts(dir);
    let read = false;
    const result = await fromIndexOrManifest(
      dir,
      (index) => index.routes.map((route) => route.route),
      () => {
        read = true;
        return [];
      },
    );
    assert.equal(result.source, 'index');
    assert.deepEqual(result.data, ['/', '/api/health']);
    assert.equal(read, false);
  });

  it('falls back to the manifest and reports source manifest when the index is absent', async () => {
    const dir = project(ROUTES);
    const result = await fromIndexOrManifest(
      dir,
      () => ['from index'],
      () => ['from manifest'],
    );
    assert.deepEqual(result, { source: 'manifest', data: ['from manifest'] });
  });

  it('propagates a stale index instead of falling back', async () => {
    const dir = project(ROUTES);
    writeArtifacts(dir);
    writeFileSync(join(dir, 'pages/index.tsx'), 'export default 2');
    await assert.rejects(
      () =>
        fromIndexOrManifest(
          dir,
          () => [],
          () => [],
        ),
      (error: unknown) => error instanceof CodeIndexError && error.code === 'stale_index',
    );
  });
});
