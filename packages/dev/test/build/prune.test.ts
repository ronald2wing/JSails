/** Tests for `pruneOutput`: what an earlier build left goes, and nothing else. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { tempDir } from 'jsails/testing';

import { pruneOutput } from '../../src/build/prune.js';

import { write } from './project-fixture.js';

describe('pruneOutput', () => {
  it('removes what is not about to be written, and the directories that empties', (t) => {
    const dir = tempDir(t);
    write(dir, {
      'manifest.js': '',
      'pages/a.js': '',
      'pages/a.js.map': '',
      'pages/old/b.js': '',
      'gone/deep/c.js': '',
      'client.json': '',
      'assets/manifest.json': '',
      'plugins/x/index.js': '',
    });
    pruneOutput(dir, ['manifest.js', 'pages/a.js', 'pages/a.js.map']);
    assert.deepEqual(readdirSync(dir).sort(), [
      'assets',
      'client.json',
      'manifest.js',
      'pages',
      'plugins',
    ]);
    assert.deepEqual(readdirSync(join(dir, 'pages')).sort(), ['a.js', 'a.js.map']);
  });

  it('keeps only the directories of other steps at the top level', (t) => {
    const dir = tempDir(t);
    write(dir, { 'pages/assets/a.js': '', 'pages/client.json': '' });
    pruneOutput(dir, []);
    assert.deepEqual(readdirSync(dir), []);
  });

  it('removes a link without following it', (t) => {
    const dir = tempDir(t);
    const outside = join(tempDir(t), 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'kept.txt'), '');
    symlinkSync(outside, join(dir, 'link'), 'junction');
    pruneOutput(dir, []);
    assert.equal(existsSync(join(dir, 'link')), false);
    assert.ok(existsSync(join(outside, 'kept.txt')));
  });

  it('accepts an output directory that does not exist yet', (t) => {
    assert.doesNotThrow(() => pruneOutput(join(tempDir(t), 'dist'), []));
  });
});
