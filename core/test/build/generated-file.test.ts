/**
 * Tests for `writeGeneratedFile`: a generated file is replaced whole, only
 * when its text changed, and still written where a rename is refused.
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { writeGeneratedFile } from '../../src/build/generated-file.js';
import { tempDir } from '../../src/testing/index.js';

/** A rename that fails as the platform reports `code`. */
function refusing(code: string): () => never {
  return () => {
    throw Object.assign(new Error('refused'), { code });
  };
}

describe('writeGeneratedFile', () => {
  it('replaces the file by renaming a complete sibling over it', (t) => {
    const path = join(tempDir(t), 'autoload.json');
    writeFileSync(path, 'old');
    let staged = '';
    writeGeneratedFile(path, 'new', (from, to) => {
      staged = readFileSync(from, 'utf8');
      assert.equal(readFileSync(to, 'utf8'), 'old', 'the target is whole until the rename');
      renameSync(from, to);
    });
    assert.equal(staged, 'new');
    assert.equal(readFileSync(path, 'utf8'), 'new');
    assert.deepEqual(readdirSync(join(path, '..')), ['autoload.json']);
  });

  it('leaves a file that holds the text already', (t) => {
    const path = join(tempDir(t), 'manifest.ts');
    writeGeneratedFile(path, 'same');
    writeGeneratedFile(path, 'same', refusing('EIO'));
    assert.equal(readFileSync(path, 'utf8'), 'same');
  });

  it('writes in place when a reader holds the target open, and leaves no sibling', (t) => {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      const path = join(tempDir(t), 'manifest.ts');
      writeFileSync(path, 'old');
      writeGeneratedFile(path, 'new', refusing(code));
      assert.equal(readFileSync(path, 'utf8'), 'new', code);
      assert.deepEqual(readdirSync(join(path, '..')), ['manifest.ts'], code);
    }
  });

  it('reports any other failure, leaving the file and no sibling', (t) => {
    const path = join(tempDir(t), 'manifest.ts');
    writeFileSync(path, 'old');
    assert.throws(() => writeGeneratedFile(path, 'new', refusing('EIO')), { code: 'EIO' });
    assert.equal(readFileSync(path, 'utf8'), 'old');
    assert.deepEqual(readdirSync(join(path, '..')), ['manifest.ts']);
  });
});
