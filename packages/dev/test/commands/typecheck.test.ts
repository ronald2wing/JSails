/**
 * Tests for `runTypecheck`: the programs it checks, what it needs to, and a
 * `.jsails` template's error reported at its own line and column.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, type TestContext } from 'node:test';

import { isRegistryError } from 'jsails/errors';
import { tempDir } from 'jsails/testing';

import { runTypecheck } from '../../src/index.js';

import { project, write, type Files } from '../build/project-fixture.js';
import { ISLAND_APP } from '../sfc/island-corpus.js';

/** A compiler that records the program it is given and refuses the client's. */
const COMPILER: Files = {
  'node_modules/typescript/package.json': JSON.stringify({
    name: 'typescript',
    version: '7.0.2',
    bin: { tsc: './bin/tsc.js' },
  }),
  'node_modules/typescript/bin/tsc.js': [
    "const { appendFileSync, existsSync } = require('node:fs');",
    "appendFileSync('calls.txt', `${process.argv.slice(2).join(' ')} ${existsSync('.jsails/register.d.ts')}\\n`);",
    "process.exit(process.argv.includes('tsconfig.client.json') ? 2 : 0);",
    '',
  ].join('\n'),
};

async function run(rootDir: string) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runTypecheck({
    rootDir,
    env: process.env,
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { code, stdout, stderr };
}

/** A program of the web starter. */
const starterProgram = (name: string): string =>
  readFileSync(
    fileURLToPath(
      new URL(`../../../../../core/templates/starter-web/${name}.template`, import.meta.url),
    ),
    'utf8',
  );

/** The server program of the starters, which checks the `.jsails` sidecars. */
const STARTER_TSCONFIG = starterProgram('tsconfig.json');

const calls = (root: string): readonly string[] =>
  readFileSync(join(root, 'calls.txt'), 'utf8').trim().split('\n');

const refused = (code: string) => (error: unknown) =>
  isRegistryError(error) && (error as unknown as { code: string }).code === code;

function bare(t: TestContext, files: Files): string {
  const root = tempDir(t);
  write(root, files);
  return root;
}

describe('runTypecheck', () => {
  it('syncs, then checks every program the project has, whichever of them fails', async (t) => {
    const root = project(t, {
      ...COMPILER,
      'tsconfig.json': '{}',
      'tsconfig.client.json': '{}',
      'tsconfig.config.json': '{}',
    });
    assert.equal((await run(root)).code, 1);
    assert.deepEqual(calls(root), [
      '--noEmit --pretty false -p tsconfig.json true',
      '--noEmit --pretty false -p tsconfig.client.json true',
      '--noEmit --pretty false -p tsconfig.config.json true',
    ]);
  });

  it('checks the one program of a project without a browser side', async (t) => {
    const root = project(t, { ...COMPILER, 'tsconfig.json': '{}' });
    assert.equal((await run(root)).code, 0);
    assert.deepEqual(calls(root), ['--noEmit --pretty false -p tsconfig.json true']);
  });

  it('checks nothing of a tree that contradicts itself', async (t) => {
    const root = project(t, {
      ...COMPILER,
      'tsconfig.json': '{}',
      'pages/about.tsx': 'export default () => null;\n',
      'pages/about/index.tsx': 'export default () => null;\n',
    });
    const { code, stderr } = await run(root);
    assert.equal(code, 1);
    assert.match(stderr.join('\n'), /duplicate_route/);
    assert.equal(existsSync(join(root, 'calls.txt')), false);
  });

  it('fails on a component that does not lower, saying where and why, and checks the rest', async (t) => {
    const root = project(t, {
      ...COMPILER,
      'tsconfig.json': '{}',
      'pages/index.jsails': '<template>\n  <p js-for="x">x</p>\n</template>\n',
    });
    const { code, stderr } = await run(root);
    assert.equal(code, 1);
    assert.match(stderr.join('\n'), /^pages\/index\.jsails:2:\d+: error sfc\.[\w.]+: /m);
    assert.deepEqual(calls(root), ['--noEmit --pretty false -p tsconfig.json true']);
  });

  it('says what is missing: a tsconfig, or TypeScript', async (t) => {
    await assert.rejects(run(bare(t, {})), refused('dev.no_program'));
    await assert.rejects(
      run(bare(t, { 'tsconfig.json': '{}' })),
      refused('dev.typescript_not_installed'),
    );
  });
});

describe('runTypecheck of a .jsails component', () => {
  it('reports a template typo at its .jsails line and column', async (t) => {
    const root = project(t, {
      'tsconfig.json': STARTER_TSCONFIG,
      'pages/index.jsails': [
        '<script lang="ts">',
        'export async function load() {',
        "  return { title: 'Home' };",
        '}',
        '</script>',
        '',
        '<template>',
        '  <h1>{{ titel }}</h1>',
        '</template>',
        '',
      ].join('\n'),
    });
    const { code, stdout } = await run(root);
    assert.equal(code, 1, stdout.join('\n'));
    const typo = stdout.filter((line) => line.includes('titel'));
    assert.equal(typo.length, 1, stdout.join('\n'));
    assert.match(typo[0] ?? '', /^pages\/index\.jsails\(8,10\): error TS\d+: /);
    assert.equal(existsSync(join(root, '.jsails', 'sfc', 'pages', 'index.jsails.tsx')), true);
  });

  it('resolves the views and islands browser code imports, in the client program', async (t) => {
    const root = project(t, {
      ...Object.fromEntries(ISLAND_APP.map((file) => [file.path, file.source])),
      'tsconfig.json': STARTER_TSCONFIG,
      'tsconfig.client.json': starterProgram('tsconfig.client.json'),
      'client/main.tsx': [
        "import { render } from 'preact';",
        "import Counter from '../islands/counter.jsails';",
        "import Badge from '../ui/badge.jsails';",
        '',
        'render(',
        '  <>',
        '    <Badge text="ready" />',
        '    <Counter start={1} label="Add" />',
        '  </>,',
        '  document.body,',
        ');',
        '',
      ].join('\n'),
    });
    const { code, stdout } = await run(root);
    assert.equal(code, 0, stdout.join('\n'));
  });
});
