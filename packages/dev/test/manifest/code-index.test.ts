/**
 * Tests for the code index `build:meta` writes: the facts it projects from the
 * project index, and that core, which recomputes the fingerprint with its own
 * walk, accepts the index of an unchanged tree and refuses one of any other.
 */

import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import { loadBuildToolkit, type CodeIndex } from 'jsails/build';
import { loadRouteManifest, staticProjectLoader } from 'jsails/kernel';
import { tempDir } from 'jsails/testing';

import { codeIndexOf, createProjectIndex, runBuildMeta } from '../../src/index.js';

const PAGE = 'export default function Page() { return null; }\n';
const VIEW = '<template><p>x</p></template>\n';

function write(root: string, path: string, contents: string | Buffer): void {
  const absolute = join(root, ...path.split('/'));
  mkdirSync(join(absolute, '..'), { recursive: true });
  writeFileSync(absolute, contents);
}

function project(t: TestContext, files: Readonly<Record<string, string | Buffer>>): string {
  const root = tempDir(t);
  for (const [path, contents] of Object.entries(files)) write(root, path, contents);
  return root;
}

async function indexOf(root: string): Promise<CodeIndex> {
  const { CODE_INDEX_VERSION } = await loadBuildToolkit();
  return codeIndexOf((await createProjectIndex(root)).snapshot(), CODE_INDEX_VERSION);
}

/** Run `build:meta` for the tree at `root`. */
async function build(root: string): Promise<void> {
  const problems: string[] = [];
  const code = await runBuildMeta({
    rootDir: root,
    env: {},
    stdout: () => undefined,
    stderr: (line) => problems.push(line),
  });
  assert.equal(code, 0, problems.join('\n'));
}

const ROUTES = {
  'pages/index.tsx': PAGE,
  'pages/blog/[slug].tsx': PAGE,
  'pages/blog/layout.tsx': PAGE,
  'pages/docs/[...path].tsx': PAGE,
  'pages/shop/[[...path]].tsx': PAGE,
  'api/health.ts': 'export const GET = () => new Response();\n',
};

describe('codeIndexOf', () => {
  it('records every route the runtime serves, in the same order', async (t) => {
    const root = project(t, ROUTES);
    const snapshot = (await createProjectIndex(root)).snapshot();
    const served = await loadRouteManifest(
      staticProjectLoader({
        version: 1,
        modules: Object.fromEntries(
          [...snapshot.pages, ...snapshot.api].map(({ file }) => [file, () => Promise.resolve({})]),
        ),
        pages: snapshot.pages,
        api: snapshot.api,
        jobs: [],
        commands: [],
        components: [],
        hooks: {},
      }),
    );
    assert.equal(served.entries.length, 5);
    assert.deepEqual(
      (await indexOf(root)).routes.map((route) => [route.route, route.file]),
      served.entries.map((entry) => [entry.route, entry.file]),
    );
  });

  it('records route facts: kind, dynamic, catch-all, params and layout count', async (t) => {
    const { routes } = await indexOf(project(t, ROUTES));
    const byFile = new Map(routes.map((route) => [route.file, route]));
    assert.deepEqual(byFile.get('pages/blog/[slug].tsx'), {
      kind: 'page',
      route: '/blog/:slug',
      dynamic: true,
      catchAll: false,
      optionalCatchAll: false,
      params: ['slug'],
      file: 'pages/blog/[slug].tsx',
      layoutCount: 1,
    });
    assert.deepEqual(byFile.get('api/health.ts'), {
      kind: 'api',
      route: '/api/health',
      dynamic: false,
      catchAll: false,
      optionalCatchAll: false,
      params: [],
      file: 'api/health.ts',
      layoutCount: 0,
    });
    const docs = byFile.get('pages/docs/[...path].tsx');
    assert.deepEqual([docs?.catchAll, docs?.optionalCatchAll], [true, false]);
    assert.equal(byFile.get('pages/shop/[[...path]].tsx')?.optionalCatchAll, true);
  });

  it('records models with their tables, fields and relations', async (t) => {
    const { models } = await indexOf(
      project(t, {
        'models/account.ts': [
          "import { ApplicationRecord, type Relation } from '@jsails/database';",
          'export class Account extends ApplicationRecord {',
          "  static readonly model = { table: 'accounts', columns: { notes: column.text() } };",
          '  declare email: string;',
          '  declare age: number | null;',
          '  declare notes: string;',
          '  declare owner: Relation<Owner | null>;',
          '}',
          'export class Owner extends ApplicationRecord {',
          '  declare accounts: Relation<Account[]>;',
          '}',
          '',
        ].join('\n'),
      }),
    );
    assert.deepEqual(models, [
      {
        className: 'Account',
        tableName: 'accounts',
        fields: [
          { field: 'column', name: 'email', kind: 'string' },
          { field: 'column', name: 'age', kind: 'integer', nullable: true },
          { field: 'column', name: 'notes', kind: 'string' },
          {
            field: 'relation',
            name: 'owner',
            kind: 'belongsTo',
            nullable: true,
            target: 'Owner',
          },
        ],
      },
      {
        className: 'Owner',
        tableName: 'owner',
        fields: [{ field: 'relation', name: 'accounts', kind: 'hasMany', target: 'Account' }],
      },
    ]);
  });

  it('records components by id, export and path, and modules with their symbols', async (t) => {
    const index = await indexOf(
      project(t, {
        'components/task-list.tsx': 'export const taskList = {};\n',
        'components/card/card.jsails': VIEW,
        'shared/slug.ts': 'export const slugify = 1;\n',
        'app/notes.ts': 'export const note = 1;\n',
      }),
    );
    assert.deepEqual(index.components, [
      { id: 'card', exportName: 'card', relative: 'components/card/card.jsails' },
      { id: 'task-list', exportName: 'taskList', relative: 'components/task-list.tsx' },
    ]);
    assert.deepEqual(
      index.modules.map((module) => [
        module.relative,
        module.context,
        module.autoloadable,
        module.symbols.map((symbol) => symbol.name),
      ]),
      [
        ['app/notes.ts', 'app', false, []],
        ['components/task-list.tsx', 'server', true, ['taskList']],
        ['shared/slug.ts', 'app', true, ['slugify']],
      ],
    );
  });

  it('is deterministic: two indexes of the same tree agree', async (t) => {
    const root = project(t, ROUTES);
    assert.deepEqual(await indexOf(root), await indexOf(root));
  });
});

/** One file of every kind the two walks could disagree about. */
const TREE: Readonly<Record<string, string | Buffer>> = {
  ...ROUTES,
  'pages/about.jsails': VIEW,
  'pages/team/team.jsails': VIEW,
  'pages/team/team.ts': 'export const size = 1;\n',
  'pages/team/team.css': 'p { color: red; }\n',
  'pages/types.d.ts': 'export {};\n',
  'pages/notes.md': '# notes\n',
  'app/.hidden.ts': 'export {};\n',
  'services/.cache/kept.ts': 'export {};\n',
  'pages/bytes.tsx': Buffer.concat([Buffer.from(PAGE), Buffer.from([0x2f, 0x2f, 0xff, 0x0a])]),
  'pages/windows.tsx': `﻿${PAGE.replace('\n', '\r\n')}`,
  'middleware/log.ts': 'export {};\n',
  'serializers/post.ts': 'export {};\n',
  'content/config.ts': 'export {};\n',
  'app/components/counter.tsx': 'export const counter = 1;\n',
  'ui/card.jsails': VIEW,
  'islands/like.jsails': VIEW,
  'mail/welcome.jsails': VIEW,
  'jobs/clean.job.ts': 'export default 1;\n',
  'public/robots.txt': 'x',
  'scripts/run.ts': 'export {};\n',
};

describe('the fingerprint of a built index', () => {
  it('is the one core computes over the same tree', async (t) => {
    const { readCodeIndex } = await loadBuildToolkit();
    const root = project(t, TREE);
    await build(root);
    const index = readCodeIndex(root);
    assert.deepEqual(index, await indexOf(root));
    // Building again over a tree that now holds the artifacts changes nothing.
    await build(root);
    assert.deepEqual(readCodeIndex(root), index);
  });

  it('is stale to core after any input changes, appears or is removed', async (t) => {
    const { readCodeIndex } = await loadBuildToolkit();
    const root = project(t, ROUTES);
    const stale = { code: 'stale_index' };
    await build(root);

    write(root, 'pages/about.jsails', VIEW);
    assert.throws(() => readCodeIndex(root), stale);
    await build(root);
    assert.deepEqual(
      readCodeIndex(root)
        .routes.map((route) => route.file)
        .filter((file) => file.endsWith('.jsails')),
      ['pages/about.jsails'],
    );

    write(root, 'pages/about.jsails', `${VIEW}<script>\nexport const a = 1;\n</script>\n`);
    assert.throws(() => readCodeIndex(root), stale);
    await build(root);
    rmSync(join(root, 'pages', 'about.jsails'));
    assert.throws(() => readCodeIndex(root), stale);
    await build(root);

    write(root, 'pages/index.tsx', `${PAGE}\n`);
    assert.throws(() => readCodeIndex(root), stale);
    await build(root);
    write(root, 'README.md', 'not an input');
    assert.equal(readCodeIndex(root).routes.length, 5);
  });
});
