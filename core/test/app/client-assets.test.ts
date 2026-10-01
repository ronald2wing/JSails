/**
 * Tests for the client bundle as the runtime sees it (`app/client-assets.ts`):
 * the manifest the build writes, read once, answered per entry, re-read in
 * development only, and refused when it is not one this version reads.
 */

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import {
  ClientAssetErrors,
  openClientAssets,
  readClientManifest,
} from '../../src/app/client-assets.js';
import { tempDir } from '../../src/testing/index.js';

const MAIN = {
  scripts: ['/assets/app-A1.js'],
  styles: ['/assets/style-B2.css'],
  preloads: ['/assets/chunk-C3.js'],
};

const ADMIN = { scripts: ['/assets/admin-D4.js'], styles: [], preloads: [] };

function manifest(entries: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    default: 'client/main.tsx',
    entries,
    fingerprinted: ['/assets/app-A1.js', '/assets/style-B2.css'],
    ...extra,
  });
}

function app(t: TestContext, text?: string): string {
  const root = tempDir(t);
  if (text !== undefined) write(root, text);
  return root;
}

function write(root: string, text: string): void {
  mkdirSync(join(root, 'dist'), { recursive: true });
  writeFileSync(join(root, 'dist', 'client.json'), text);
}

describe('readClientManifest', () => {
  it('reads the entries, the default entry and the fingerprinted paths', (t) => {
    const read = readClientManifest(app(t, manifest({ 'client/main.tsx': MAIN })));
    assert.equal(read.defaultEntry, 'client/main.tsx');
    assert.deepEqual(read.entries.get('client/main.tsx'), MAIN);
    assert.deepEqual(read.fingerprinted, ['/assets/app-A1.js', '/assets/style-B2.css']);
  });

  it('is empty for an app that was never built', (t) => {
    const read = readClientManifest(app(t));
    assert.equal(read.entries.size, 0);
    assert.deepEqual(read.fingerprinted, []);
  });

  it('refuses a document this version does not read, value-free', (t) => {
    for (const text of [
      '{ not json',
      JSON.stringify({ version: 2, entries: {}, fingerprinted: [] }),
      manifest({ 'client/main.tsx': { scripts: [1], styles: [], preloads: [] } }),
      manifest({}, { default: 7 }),
      manifest({}, { fingerprinted: 'sk_live_secret' }),
    ]) {
      assert.throws(
        () => readClientManifest(app(t, text)),
        (error: unknown) => {
          assert.ok(ClientAssetErrors.is(error, 'invalid_manifest'), text);
          assert.doesNotMatch((error as Error).message, /sk_live_secret/);
          return true;
        },
      );
    }
  });
});

describe('openClientAssets', () => {
  it('answers the default entry, and another one by its source path', (t) => {
    const assets = openClientAssets(
      app(t, manifest({ 'client/main.tsx': MAIN, 'client/admin.ts': ADMIN })),
      'production',
    );
    assert.deepEqual(assets(), MAIN);
    assert.deepEqual(assets('client/admin.ts'), ADMIN);
  });

  it('throws unknown_entry for an entry the bundle does not have', (t) => {
    const assets = openClientAssets(app(t, manifest({ 'client/main.tsx': MAIN })), 'production');
    assert.throws(
      () => assets('client/missing.ts'),
      (error: unknown) => ClientAssetErrors.is(error, 'unknown_entry'),
    );
  });

  it('answers empty lists for every entry of an app without a client bundle', (t) => {
    const assets = openClientAssets(app(t), 'production');
    assert.deepEqual(assets(), { scripts: [], styles: [], preloads: [] });
    assert.deepEqual(assets('client/admin.ts'), { scripts: [], styles: [], preloads: [] });
  });

  it('reads the manifest once in production', (t) => {
    const root = app(t, manifest({ 'client/main.tsx': MAIN }));
    const assets = openClientAssets(root, 'production');
    write(root, manifest({ 'client/main.tsx': ADMIN }, { fingerprinted: [] }));
    assert.deepEqual(assets(), MAIN);
  });

  it('follows a rebuild in development', (t) => {
    const root = app(t, manifest({ 'client/main.tsx': MAIN }));
    const assets = openClientAssets(root, 'development');
    assert.deepEqual(assets(), MAIN);
    write(root, manifest({ 'client/main.tsx': ADMIN }, { fingerprinted: [] }));
    assert.deepEqual(assets(), ADMIN);
  });
});
