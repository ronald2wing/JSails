/**
 * Tests for `runSync`: a clean tree gets every file editors and tools read, a
 * tree with a conflict gets an error naming both files and nothing written.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import { tempDir } from 'jsails/testing';

import { runSync, syncsSidecars } from '../../src/index.js';

function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = tempDir(t);
  for (const [path, contents] of Object.entries(files)) {
    const absolute = join(root, ...path.split('/'));
    mkdirSync(join(absolute, '..'), { recursive: true });
    writeFileSync(absolute, contents);
  }
  return root;
}

async function run(rootDir: string) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runSync({
    rootDir,
    env: {},
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { code, stdout, stderr };
}

describe('runSync', () => {
  it('writes the declarations, the route register and the code index, and no code', async (t) => {
    const root = project(t, {
      'pages/index.tsx': 'export default () => null;\n',
      'components/task-list.tsx': 'export const taskList = {};\n',
    });
    const { code, stdout, stderr } = await run(root);

    assert.equal(code, 0);
    assert.deepEqual(stderr, []);
    assert.deepEqual(stdout, ['Synced .jsails/ (1 route(s), 1 component(s), 0 model(s)).']);
    assert.deepEqual(readdirSync(join(root, '.jsails')).sort(), [
      'autoload.client.d.ts',
      'autoload.server.d.ts',
      'index.json',
      'register.d.ts',
      'sfc',
    ]);
    const index = JSON.parse(readFileSync(join(root, '.jsails', 'index.json'), 'utf8')) as {
      components: unknown[];
    };
    assert.deepEqual(index.components, [
      { id: 'task-list', exportName: 'taskList', relative: 'components/task-list.tsx' },
    ]);
  });

  it('makes the sidecar directory without a component, so a component folder can be made', async (t) => {
    const root = project(t, { 'pages/index.tsx': 'export default () => null;\n' });
    assert.equal(await syncsSidecars(root), false);
    assert.equal((await run(root)).code, 0);
    assert.deepEqual(readdirSync(join(root, '.jsails', 'sfc')), []);
    assert.equal(await syncsSidecars(root), true);
  });

  it('prints why a component does not lower, and writes the rest', async (t) => {
    const root = project(t, {
      'pages/index.jsails': '<template>\n  <p js-for="x">x</p>\n</template>\n',
      'pages/about.tsx': 'export default () => null;\n',
    });
    const { code, stdout, stderr } = await run(root);
    assert.equal(code, 0);
    assert.match(stderr.join('\n'), /^pages\/index\.jsails:2:\d+: error sfc\.[\w.]+: /m);
    assert.match(stdout.join('\n'), /1 not lowered/);
    assert.match(readFileSync(join(root, '.jsails', 'register.d.ts'), 'utf8'), /'\/about'/);
    assert.deepEqual(readdirSync(join(root, '.jsails', 'sfc')), []);
  });

  it('refuses a duplicate route and component id, naming both files, writing nothing', async (t) => {
    const root = project(t, {
      'pages/about.tsx': 'export default () => null;\n',
      'pages/about/index.tsx': 'export default () => null;\n',
      'components/task-list.tsx': 'export const taskList = {};\n',
      'components/task_list.tsx': 'export const taskList = {};\n',
    });
    const { code, stdout, stderr } = await run(root);

    assert.equal(code, 1);
    assert.deepEqual(stdout, []);
    const named = (diagnostic: string, files: readonly string[]): boolean =>
      stderr.some((line) => [diagnostic, ...files].every((part) => line.includes(part)));
    assert.ok(
      named('duplicate_component_id', ['components/task-list.tsx', 'components/task_list.tsx']),
    );
    assert.ok(named('duplicate_route', ['pages/about.tsx', 'pages/about/index.tsx']));
    assert.equal(stderr.at(-1), 'jsails sync: 2 error(s); nothing was written');
    assert.equal(existsSync(join(root, '.jsails')), false);
  });

  it('rewrites only the files whose text changed', async (t) => {
    const root = project(t, {
      'pages/index.tsx': 'export default () => null;\n',
      'shared/slug.ts': 'export const slugify = 1;\n',
    });
    const written = (): Map<string, string> =>
      new Map(
        readdirSync(join(root, '.jsails')).map((file) => {
          const stat = statSync(join(root, '.jsails', file), { bigint: true });
          return [file, `${stat.mtimeNs} ${stat.ino}`];
        }),
      );
    assert.equal((await run(root)).code, 0);
    const first = written();
    assert.equal((await run(root)).code, 0);
    assert.deepEqual(written(), first, 'the same tree rewrites nothing');

    // A page is a route and no bare name: the declarations stay as they are.
    writeFileSync(join(root, 'pages', 'about.tsx'), 'export default () => null;\n');
    assert.equal((await run(root)).code, 0);
    assert.match(readFileSync(join(root, '.jsails', 'register.d.ts'), 'utf8'), /'\/about'/);
    assert.equal(written().get('autoload.server.d.ts'), first.get('autoload.server.d.ts'));
    assert.deepEqual([...written().keys()].sort(), [...first.keys()].sort(), 'no sibling is left');
  });
});
