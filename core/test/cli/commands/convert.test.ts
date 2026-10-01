/**
 * Tests for core's `jsails convert` command: its usage errors and help, that
 * it runs the conversion of the project's own `@jsails/dev` (which holds the
 * `.jsails` compiler and its own tests of the conversion), and the install
 * line when the project has none.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { dispatch } from '../../../src/cli/dispatch.js';

const roots: string[] = [];

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/**
 * A project directory: inside the checkout, where the workspace's
 * `@jsails/dev` resolves, or outside it, where nothing does.
 */
function project(inside: boolean): string {
  const parent = inside ? fileURLToPath(new URL('../..', import.meta.url)) : tmpdir();
  const root = mkdtempSync(join(parent, 'convert-'));
  roots.push(root);
  return root;
}

async function convert(
  root: string,
  ...args: string[]
): Promise<{ code: number; stdout: string[]; stderr: string[] }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await dispatch(['convert', ...args], {
    cwd: root,
    stdout: (text) => stdout.push(...text.replace(/\n$/, '').split('\n')),
    stderr: (line) => stderr.push(line),
  });
  return { code, stdout, stderr };
}

describe('jsails convert', () => {
  it('reports usage errors with exit code 2, and prints its help', async () => {
    const root = project(true);
    for (const args of [[], ['a.jsails', 'b.jsails'], ['--force', 'a.jsails']]) {
      const result = await convert(root, ...args);
      assert.equal(result.code, 2);
      assert.equal(result.stderr.at(-1), 'Run "jsails convert --help" for usage.');
    }
    const help = await convert(root, '--help');
    assert.equal(help.code, 0);
    assert.match(help.stdout[0] ?? '', /^jsails convert - Toggle a \.jsails component/);
  });

  it("runs the project's @jsails/dev", async () => {
    const root = project(true);
    mkdirSync(join(root, '.jsails', 'sfc'), { recursive: true });
    mkdirSync(join(root, 'pages'));
    writeFileSync(join(root, 'pages', 'about.jsails'), '<template>\n  <p>About</p>\n</template>\n');
    const result = await convert(root, 'pages/about.jsails');
    assert.equal(result.code, 0, result.stderr.join('\n'));
    assert.equal(result.stdout[0], 'Converted pages/about.jsails into the folder about/');
    assert.equal(existsSync(join(root, 'pages', 'about', 'about.jsails')), true);
  });

  it('prints the install line in a project without @jsails/dev', async () => {
    const root = project(false);
    const result = await convert(root, 'pages/about.jsails');
    assert.equal(result.code, 1);
    assert.match(result.stderr.join('\n'), /@jsails\/dev is not installed in this project/);
  });
});
