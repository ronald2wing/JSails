/**
 * Tests for core's `jsails lint` command, through the compiled CLI: its usage
 * errors and help, that it runs the lint of the project's own `@jsails/dev`
 * (which holds the linter and its own tests) with the project root and
 * `--fix`, and the install line when the project has none.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { runCli } from '../spawn-cli.js';

const roots: string[] = [];

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** The steps core requires of `@jsails/dev`; `runLint` records what it ran with. */
const FAKE_DEV = [
  "import { writeFileSync } from 'node:fs';",
  "import { join } from 'node:path';",
  'const done = () => Promise.resolve(0);',
  'export const runBuild = done;',
  'export const runSync = done;',
  'export const runTypecheck = done;',
  'export const runConvert = done;',
  'export const planComponentFolder = () => Promise.resolve(undefined);',
  'export const syncsSidecars = () => Promise.resolve(false);',
  'export async function runLint(options) {',
  "  writeFileSync(join(options.rootDir, 'lint.json'), JSON.stringify({ fix: options.fix ?? false }));",
  "  options.stdout('linted');",
  '  return 3;',
  '}',
  '',
].join('\n');

/** A project outside the checkout, with the fake `@jsails/dev` or none. */
function project(withDev: boolean): string {
  const root = mkdtempSync(join(tmpdir(), 'lint-'));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), '{ "type": "module" }\n');
  if (withDev) {
    const dir = join(root, 'node_modules', '@jsails', 'dev');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      '{ "name": "@jsails/dev", "type": "module", "exports": "./index.js" }\n',
    );
    writeFileSync(join(dir, 'index.js'), FAKE_DEV);
  }
  return root;
}

/** Run the compiled CLI's `jsails lint` in `cwd`, as a child with its own environment. */
async function lint(
  cwd: string,
  ...args: string[]
): Promise<{ code: number | null; stdout: string[]; stderr: string[] }> {
  const result = await runCli(['lint', ...args], { cwd });
  const lines = (text: string): string[] => text.replace(/\n$/, '').split('\n');
  return { code: result.status, stdout: lines(result.stdout), stderr: lines(result.stderr) };
}

const ran = (root: string): unknown => JSON.parse(readFileSync(join(root, 'lint.json'), 'utf8'));

describe('jsails lint', () => {
  it('reports usage errors with exit code 2, and prints its help', async () => {
    const root = project(true);
    for (const args of [['extra'], ['--bogus'], ['--dir']]) {
      const result = await lint(root, ...args);
      assert.equal(result.code, 2);
      assert.equal(result.stderr.at(-1), 'Run "jsails lint --help" for usage.');
    }
    const help = await lint(root, '--help');
    assert.equal(help.code, 0);
    assert.match(help.stdout[0] ?? '', /^jsails lint - Sync, then run the project's ESLint/);
    assert.match(help.stdout.join('\n'), /--fix/);
  });

  it("runs the project's @jsails/dev lint at --dir, with --fix, answering its exit code", async () => {
    const root = project(true);
    const plain = await lint(root);
    assert.equal(plain.code, 3);
    assert.deepEqual(plain.stdout, ['linted']);
    assert.deepEqual(ran(root), { fix: false });

    const outer = mkdtempSync(join(tmpdir(), 'lint-cwd-'));
    roots.push(outer);
    const fixed = await lint(outer, '--dir', root, '--fix');
    assert.equal(fixed.code, 3);
    assert.deepEqual(ran(root), { fix: true });
  });

  it('prints the install line in a project without @jsails/dev', async () => {
    const result = await lint(project(false));
    assert.equal(result.code, 1);
    assert.match(result.stderr.join('\n'), /@jsails\/dev is not installed in this project/);
  });
});
