/** Tests for the digests the dev loop compares two builds by. */

import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { readBuildOutput } from '../../src/dev/build-output.js';
import { tempDir } from '../../src/testing/index.js';

function write(root: string, path: string, text: string): void {
  const file = join(root, 'dist', ...path.split('/'));
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
}

describe('readBuildOutput', () => {
  it('moves the server digest for a module and the client digest for the bundle', (t) => {
    const root = tempDir(t);
    const none = readBuildOutput(root);
    assert.deepEqual(readBuildOutput(root), none, 'a project without a build has one');

    write(root, 'pages/a.js', 'one');
    const first = readBuildOutput(root);
    assert.notEqual(first.server, none.server);
    assert.equal(first.client, none.client);

    write(root, 'client.json', '{"version":1}');
    const bundled = readBuildOutput(root);
    assert.equal(bundled.server, first.server);
    assert.notEqual(bundled.client, first.client);

    write(root, 'pages/b.js', 'one');
    rmSync(join(root, 'dist', 'pages', 'a.js'));
    assert.notEqual(readBuildOutput(root).server, first.server, 'a name counts, not only a text');
  });

  it('is unmoved by source maps, the asset pass and installed bundles', (t) => {
    const root = tempDir(t);
    write(root, 'pages/a.js', 'one');
    const before = readBuildOutput(root);
    write(root, 'pages/a.js.map', '{}');
    write(root, 'assets/manifest.json', '{}');
    write(root, 'plugins/acme/index.js', 'x');
    assert.deepEqual(readBuildOutput(root), before);
  });
});
