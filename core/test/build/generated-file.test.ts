/**
 * Tests for `writeGeneratedFile`: a generated file is replaced whole, only
 * when its text changed, and still written where a rename is refused. And for
 * the directory it writes, `.jsails/`: only the modules listed here name it,
 * and none of them is reached by the serving runtime, so a running app never
 * reads what the build or `jsails sync` wrote there.
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { writeGeneratedFile } from '../../src/build/generated-file.js';
import { toPosixId } from '../../src/support/project-paths.server.js';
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

/** Core's TypeScript sources and their compiled output, from this compiled test. */
const SOURCE_ROOT = fileURLToPath(new URL('../../../src/', import.meta.url));
const OUTPUT_ROOT = fileURLToPath(new URL('../../src/', import.meta.url));

/**
 * A code line that names the directory: a literal under `.jsails/`, a
 * `join(..., '.jsails', ...)`, or one of the constants that hold it. A
 * `.jsails` file extension is not the directory.
 */
const NAMES_DIRECTORY =
  /['"`]\.jsails\/[^'"`\n]*['"`]|join\([^)\n]*['"]\.jsails['"]|\bMETA_DIR\b|\bSIDECAR_DIRECTORY\b/;

/** Every module that names `.jsails/`, with why it may. */
const NAMERS: Readonly<Record<string, string>> = {
  'build/generated-file.ts': 'defines the directory the build and `jsails sync` write',
  'build/toolkit.ts': 'hands that name to `@jsails/dev`',
  'build/code-index.ts': 'reads `.jsails/index.json` for the introspection tools',
  'app/dockerfile.ts': 'keeps the directory out of an image (`.dockerignore`)',
  'app/starter/guides.ts': 'guide text only',
};

/** Modules that name the directory in prose and read nothing. */
const TEXT_ONLY = new Set(['app/starter/guides.ts']);

/** The serving runtime's entries: the package barrels an app imports, and `jsails serve`. */
const RUNTIME_ENTRIES = [
  'index.js',
  'kernel/index.js',
  'http/index.js',
  'app/index.js',
  'pages/index.js',
  'cli/commands/app.js',
  'cli/dispatch.js',
];

/** A static relative import or re-export of a compiled module. */
const STATIC_IMPORT =
  /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|(?:^|\n)\s*import\s*['"](\.{1,2}\/[^'"]+)['"]/g;

function sourceModules(): readonly string[] {
  return readdirSync(SOURCE_ROOT, { recursive: true, encoding: 'utf8' })
    .filter((path) => /\.tsx?$/.test(path) && !path.endsWith('.d.ts'))
    .map((path) => toPosixId(path))
    .sort();
}

function staticClosure(entries: readonly string[]): ReadonlySet<string> {
  const seen = new Set<string>();
  const pending = [...entries];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of readFileSync(file, 'utf8').matchAll(STATIC_IMPORT)) {
      const specifier = match[1] ?? match[2];
      if (specifier !== undefined) pending.push(resolve(dirname(file), specifier));
    }
  }
  return seen;
}

describe('the .jsails/ directory', () => {
  it('is named only by the listed modules', () => {
    const namers = sourceModules().filter((path) =>
      readFileSync(join(SOURCE_ROOT, path), 'utf8')
        .split('\n')
        .some((line) => !/^\s*(?:\*|\/\/|\/\*)/.test(line) && NAMES_DIRECTORY.test(line)),
    );
    assert.deepEqual(namers, Object.keys(NAMERS).sort());
  });

  it('is read by no module the serving runtime loads', () => {
    const runtime = staticClosure(RUNTIME_ENTRIES.map((entry) => join(OUTPUT_ROOT, entry)));
    assert.ok(runtime.size > RUNTIME_ENTRIES.length, 'the closure follows imports');
    const reached = Object.keys(NAMERS).filter(
      (path) =>
        !TEXT_ONLY.has(path) && runtime.has(join(OUTPUT_ROOT, path.replace(/\.tsx?$/, '.js'))),
    );
    assert.deepEqual(reached, []);
  });
});
