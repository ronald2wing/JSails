/**
 * Tests for `runBuildMeta`: a clean tree gets every artifact, a tree with a
 * conflict gets an error naming both files and nothing written.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import { tempDir } from 'jsails/testing';

import { runBuildMeta } from '../src/index.js';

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
  const code = await runBuildMeta({
    rootDir,
    env: {},
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { code, stdout, stderr };
}

describe('runBuildMeta', () => {
  it('writes the manifest, register, code index, model registry and symbol tables', async (t) => {
    const root = project(t, {
      'pages/index.tsx': 'export default () => null;\n',
      'components/task-list.tsx': 'export const taskList = {};\n',
    });
    const { code, stdout, stderr } = await run(root);

    assert.equal(code, 0);
    assert.deepEqual(stderr, []);
    assert.deepEqual(stdout, ['Generated .jsails/ (1 route(s), 1 component(s), 0 model(s)).']);
    for (const file of [
      'manifest.ts',
      'register.d.ts',
      'index.json',
      'models.registry.ts',
      'autoload.json',
      'framework-symbols.d.ts',
      'project-symbols.app.d.ts',
    ]) {
      assert.ok(existsSync(join(root, '.jsails', file)), file);
    }
    const index = JSON.parse(readFileSync(join(root, '.jsails', 'index.json'), 'utf8')) as {
      components: unknown[];
    };
    assert.deepEqual(index.components, [
      { id: 'task-list', exportName: 'taskList', relative: 'components/task-list.tsx' },
    ]);
  });

  it('names the model registry in the manifest, and defines in it the models of the app', async (t) => {
    const root = project(t, {
      'models/post.ts': [
        "import { ApplicationRecord } from '@jsails/database';",
        'export class Post extends ApplicationRecord {',
        '  declare title: string;',
        '}',
        '',
      ].join('\n'),
    });
    const { code, stderr } = await run(root);

    assert.equal(code, 0, stderr.join('\n'));
    const registry = readFileSync(join(root, '.jsails', 'models.registry.ts'), 'utf8');
    assert.match(registry, /import \{ Post \} from '\.\.\/models\/post\.js';/);
    assert.match(registry, /defineAppModel\(Post, \{/);
    assert.match(registry, /export const models: readonly ModelTarget\[\] = \[\n {2}Post,\n\];/);
    assert.match(
      readFileSync(join(root, '.jsails', 'manifest.ts'), 'utf8'),
      /models: \(\) => import\('\.\/models\.registry\.js'\),/,
    );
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
    assert.ok(
      stderr.some(
        (line) =>
          line.includes('duplicate_component_id') &&
          line.includes('components/task-list.tsx') &&
          line.includes('components/task_list.tsx'),
      ),
      stderr.join('\n'),
    );
    assert.ok(
      stderr.some(
        (line) =>
          line.includes('duplicate_route') &&
          line.includes('pages/about.tsx') &&
          line.includes('pages/about/index.tsx'),
      ),
      stderr.join('\n'),
    );
    assert.equal(stderr.at(-1), 'build:meta: 2 error(s); nothing was written');
    assert.equal(existsSync(join(root, '.jsails')), false);
  });

  it('rewrites only the files whose text changed', async (t) => {
    const root = project(t, {
      'pages/index.tsx': 'export default () => null;\n',
      'shared/slug.ts': 'export const slugify = 1;\n',
    });
    const written = (): Map<string, string> =>
      new Map(
        readdirSync(join(root, '.jsails'), { recursive: true, encoding: 'utf8' })
          .map((file) => [file, statSync(join(root, '.jsails', file), { bigint: true })] as const)
          .filter(([, stat]) => stat.isFile())
          .map(([file, stat]) => [file, `${stat.mtimeNs} ${stat.ino}`]),
      );
    assert.equal((await run(root)).code, 0);
    const first = written();
    assert.ok(first.has('manifest.ts') && first.has('autoload.json'));
    assert.equal((await run(root)).code, 0);
    assert.deepEqual(written(), first, 'the same tree rewrites nothing');

    // A page is in the manifest and no symbol table: no client rebuild follows.
    writeFileSync(join(root, 'pages', 'about.tsx'), 'export default () => null;\n');
    assert.equal((await run(root)).code, 0);
    assert.match(readFileSync(join(root, '.jsails', 'manifest.ts'), 'utf8'), /pages\/about\.tsx/);
    assert.equal(written().get('autoload.json'), first.get('autoload.json'));
    assert.deepEqual([...written().keys()].sort(), [...first.keys()].sort(), 'no sibling is left');
  });
});
