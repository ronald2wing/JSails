/**
 * Tests for `readAppCompiler`: what a `tsconfig.json` says `tsc` compiles,
 * through comments, `extends` and the pattern forms `tsc` accepts.
 */

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import { loadBuildToolkit } from 'jsails/build';
import { tempDir } from 'jsails/testing';

import { readAppCompiler, type AppCompiler } from '../../src/project-index/app-compiler.js';

/** The compiler of a project holding `files`. */
async function compilerOf(
  t: TestContext,
  files: Readonly<Record<string, string>>,
): Promise<AppCompiler> {
  const root = tempDir(t);
  for (const [path, contents] of Object.entries(files)) {
    const absolute = join(root, ...path.split('/'));
    mkdirSync(join(absolute, '..'), { recursive: true });
    writeFileSync(absolute, contents);
  }
  return readAppCompiler(await loadBuildToolkit(), root);
}

async function compilesJavaScript(
  t: TestContext,
  files: Readonly<Record<string, string>>,
): Promise<boolean> {
  return (await compilerOf(t, files)).javascript;
}

describe('the JavaScript sources of an app', () => {
  it('are compiled under allowJs, or under checkJs unless allowJs refuses them', async (t) => {
    const options = (value: object): Record<string, string> => ({
      'tsconfig.json': JSON.stringify({ compilerOptions: value }),
    });
    assert.equal(await compilesJavaScript(t, options({})), false);
    assert.equal(await compilesJavaScript(t, options({ allowJs: true })), true);
    assert.equal(await compilesJavaScript(t, options({ checkJs: true })), true);
    assert.equal(await compilesJavaScript(t, options({ allowJs: false, checkJs: true })), false);
    assert.equal(await compilesJavaScript(t, { 'tsconfig.json': '{}' }), false);
  });

  it('are compiled when no tsconfig.json says what compiles the app', async (t) => {
    assert.equal(await compilesJavaScript(t, {}), true);
  });

  it('are read from a config with comments, trailing commas and a byte order mark', async (t) => {
    const config = [
      '\uFEFF{',
      '  // "compilerOptions": { "allowJs": false },',
      '  "compilerOptions": {',
      '    /* a "quoted" , } comment */',
      '    "outDir": "dist//not-a-comment/*",',
      '    "allowJs": true,',
      '  },',
      '}',
    ].join('\r\n');
    assert.equal(await compilesJavaScript(t, { 'tsconfig.json': config }), true);
  });

  it('are read through extends: a file, a list of which the last wins, a package', async (t) => {
    const allow = '{ "compilerOptions": { "allowJs": true } }';
    const refuse = '{ "compilerOptions": { "allowJs": false } }';
    assert.equal(
      await compilesJavaScript(t, {
        'tsconfig.json': '{ "extends": "./config/base" }',
        'config/base.json': '{ "extends": "../root.json" }',
        'root.json': allow,
      }),
      true,
    );
    const files = { 'a.json': allow, 'b.json': refuse };
    assert.equal(
      await compilesJavaScript(t, {
        ...files,
        'tsconfig.json': '{ "extends": ["./b.json", "./a.json"] }',
      }),
      true,
    );
    assert.equal(
      await compilesJavaScript(t, {
        ...files,
        'tsconfig.json': '{ "extends": ["./a.json", "./b.json"] }',
      }),
      false,
    );
    assert.equal(
      await compilesJavaScript(t, {
        'tsconfig.json': '{ "extends": "@acme/tsconfig" }',
        'node_modules/@acme/tsconfig/package.json': '{ "name": "@acme/tsconfig" }',
        'node_modules/@acme/tsconfig/tsconfig.json': allow,
      }),
      true,
    );
    // Its own setting wins over what it extends; a cycle ends.
    assert.equal(
      await compilesJavaScript(t, {
        'tsconfig.json': '{ "extends": "./base.json", "compilerOptions": { "allowJs": false } }',
        'base.json': '{ "extends": "./tsconfig.json", "compilerOptions": { "allowJs": true } }',
      }),
      false,
    );
  });

  it('do not depend on a config tsc itself refuses', async (t) => {
    const compiler = await compilerOf(t, { 'tsconfig.json': '{ "extends": "./missing.json" }' });
    assert.equal(compiler.javascript, false);
    assert.equal(compiler.includes('app/a.ts'), true);
  });
});

describe('the file set of an app', () => {
  it('is everything without files or include, node_modules excepted', async (t) => {
    const { includes } = await compilerOf(t, { 'tsconfig.json': '{}' });
    assert.equal(includes('app/deep/a.ts'), true);
    assert.equal(includes('app/node_modules/x/a.ts'), false);
  });

  it('follows include patterns, directories and exclude', async (t) => {
    const { includes } = await compilerOf(t, {
      'tsconfig.json': JSON.stringify({
        include: ['app/**/*.ts', './lib', 'server/*/a?.ts', 'one(1).ts'],
        exclude: ['app/generated', 'app/**/*.gen.ts'],
      }),
    });
    for (const [path, included] of Object.entries({
      'app/a.ts': true,
      'app/x/y/a.ts': true,
      'app/a.tsx': false,
      'app/generated/a.ts': false,
      'app/x/a.gen.ts': false,
      'lib/x/a.tsx': true,
      'library/a.ts': false,
      'server/x/ab.ts': true,
      'server/x/abc.ts': false,
      'server/x/y/ab.ts': false,
      'one(1).ts': true,
      'xapp/a.ts': false,
    })) {
      assert.equal(includes(path), included, path);
    }
  });

  it('is exactly `files` when only they are listed, and is never excluded from them', async (t) => {
    const { includes } = await compilerOf(t, {
      'tsconfig.json': '{ "files": ["./app/a.ts"], "exclude": ["app"] }',
    });
    assert.equal(includes('app/a.ts'), true);
    assert.equal(includes('app/b.ts'), false);
  });

  it('reads inherited patterns from where they are written, or from ${configDir}', async (t) => {
    const base = await compilerOf(t, {
      'tsconfig.json': '{ "extends": "./config/base.json" }',
      'config/base.json': '{ "include": ["../app/**/*.ts", "${configDir}/lib/**/*.ts"] }',
    });
    assert.equal(base.includes('app/a.ts'), true);
    assert.equal(base.includes('lib/a.ts'), true);
    assert.equal(base.includes('config/a.ts'), false);

    const own = await compilerOf(t, {
      'tsconfig.json': '{ "extends": "./config/base.json", "include": ["app"] }',
      'config/base.json': '{ "include": ["../lib"] }',
    });
    assert.equal(own.includes('app/a.ts'), true);
    assert.equal(own.includes('lib/a.ts'), false);
  });
});
