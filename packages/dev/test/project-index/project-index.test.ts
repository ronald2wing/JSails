/**
 * Tests for the project index: what it finds in a tree, and every conflict it
 * reports naming both files, against real trees on disk.
 */

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import { tempDir } from 'jsails/testing';

import { createProjectIndex, type IndexDiagnostic } from '../../src/index.js';

const PAGE = 'export default function Page() { return null; }\n';

/** A project tree under a fresh directory, keyed by project-relative path. */
function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = tempDir(t);
  for (const [path, contents] of Object.entries(files)) {
    const absolute = join(root, ...path.split('/'));
    mkdirSync(join(absolute, '..'), { recursive: true });
    writeFileSync(absolute, contents);
  }
  return root;
}

function errors(diagnostics: readonly IndexDiagnostic[]): readonly IndexDiagnostic[] {
  return diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
}

describe('createProjectIndex', () => {
  it('finds routes, components, jobs, commands, models and the access hook', async (t) => {
    const root = project(t, {
      'pages/index.tsx': PAGE,
      'pages/blog/[slug].tsx': PAGE,
      'pages/layout.tsx': PAGE,
      'api/health.ts': 'export const GET = () => new Response();\n',
      'components/task-list.tsx': 'export const taskList = {};\n',
      'jobs/billing/send-invoice.job.ts': 'export default class SendInvoice {}\n',
      'jobs/helpers.ts': 'export const help = 1;\n',
      'jobs/_draft.job.ts': 'export default 1;\n',
      'commands/db/report.ts': 'export default {};\n',
      'models/post.ts': [
        "import { ApplicationRecord } from '@jsails/database';",
        'export class Post extends ApplicationRecord {',
        '  declare title: string;',
        '}',
        '',
      ].join('\n'),
      'app/access.ts': 'export const pages = 1;\n',
      'README.md': 'not indexed',
    });
    const snapshot = (await createProjectIndex(root)).snapshot();

    assert.deepEqual(errors(snapshot.diagnostics), []);
    assert.deepEqual(snapshot.pages, [
      { path: 'blog/[slug].tsx', file: 'pages/blog/[slug].tsx' },
      { path: 'index.tsx', file: 'pages/index.tsx' },
      { path: 'layout.tsx', file: 'pages/layout.tsx' },
    ]);
    assert.deepEqual(snapshot.api, [{ path: 'health.ts', file: 'api/health.ts' }]);
    assert.deepEqual(
      snapshot.routes.map((route) => [route.route, route.kind, route.layoutCount]),
      [
        ['/', 'page', 1],
        ['/api/health', 'api', 0],
        ['/blog/:slug', 'page', 1],
      ],
    );
    assert.deepEqual(snapshot.components, [
      {
        id: 'task-list',
        file: 'components/task-list.tsx',
        exportName: 'taskList',
        importable: true,
      },
    ]);
    assert.deepEqual(snapshot.jobs, [
      { name: 'billing.sendInvoice', file: 'jobs/billing/send-invoice.job.ts' },
    ]);
    assert.deepEqual(snapshot.commands, [{ name: 'db:report', file: 'commands/db/report.ts' }]);
    assert.deepEqual(
      snapshot.models.map((model) => model.className),
      ['Post'],
    );
    assert.deepEqual(snapshot.hooks, { access: 'app/access.ts' });
    assert.equal(
      snapshot.files.some((file) => file.path === 'README.md'),
      false,
    );
  });

  it('indexes a .jsails folder as one route, and its template for the runtime', async (t) => {
    const root = project(t, {
      'pages/about/about.jsails': '<template><p>about</p></template>\n',
      'pages/about/about.ts': 'export const x = 1;\n',
      'pages/contact.jsails': '<template><p>contact</p></template>\n',
      'pages/contact.server.ts': 'export const y = 1;\n',
      'pages/plain.tsx': PAGE,
    });
    const snapshot = (await createProjectIndex(root)).snapshot();

    assert.deepEqual(errors(snapshot.diagnostics), []);
    assert.deepEqual(
      snapshot.routes.map((route) => [route.route, route.file]),
      [
        ['/about', 'pages/about/about.jsails'],
        ['/contact', 'pages/contact.jsails'],
        ['/plain', 'pages/plain.tsx'],
      ],
    );
    assert.deepEqual(
      snapshot.pages.map((entry) => entry.file),
      ['pages/about/about.jsails', 'pages/contact.jsails', 'pages/plain.tsx'],
    );
  });

  it('lists each .jsails file with its kind, symbol and script exports', async (t) => {
    const root = project(t, {
      'components/user-card/user-card.jsails': '<template><p>x</p></template>\n',
      'components/user-card/user-card.ts': 'export const size = 1;\n',
      'islands/like-button.jsails':
        '<template><p>x</p></template>\n<script>\nexport const label = 1;\n</script>\n',
      'ui/badge.jsails': '<template><p>x</p></template>\n',
    });
    const snapshot = (await createProjectIndex(root)).snapshot();
    assert.deepEqual(errors(snapshot.diagnostics), []);
    assert.deepEqual(
      snapshot.sfc.map(({ file, kind, symbol, exports }) => [file, kind, symbol, exports]),
      [
        ['components/user-card/user-card.jsails', 'live', 'UserCard', ['size']],
        ['islands/like-button.jsails', 'island', 'LikeButton', ['label']],
        ['ui/badge.jsails', 'view', 'Badge', []],
      ],
    );
    assert.deepEqual(
      snapshot.islands.map((island) => island.file),
      ['islands/like-button.jsails'],
    );
    // The folder form has the id of its one-file form, and its script is no component.
    assert.deepEqual(
      snapshot.components.map((component) => [component.id, component.file]),
      [['user-card', 'components/user-card/user-card.jsails']],
    );
  });

  it('fails the folder and the one-file form of one component', async (t) => {
    const root = project(t, {
      'components/card/card.jsails': '<template><p>x</p></template>\n',
      'components/card.tsx': 'export const card = {};\n',
    });
    const codes = errors((await createProjectIndex(root)).snapshot().diagnostics).map(
      (diagnostic) => [diagnostic.code, diagnostic.files],
    );
    assert.deepEqual(codes, [
      ['duplicate_component_id', ['components/card.tsx', 'components/card/card.jsails']],
    ]);
  });

  it('fails a .jsails script the index cannot read, value-free', async (t) => {
    const root = project(t, {
      'ui/card.jsails':
        '<template><p>x</p></template>\n<script>\nexport const = "zz-secret";\n</script>\n',
    });
    const diagnostics = errors((await createProjectIndex(root)).snapshot().diagnostics);
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0]?.code ?? '', /^sfc\./);
    assert.deepEqual(diagnostics[0]?.files, ['ui/card.jsails']);
    assert.doesNotMatch(diagnostics[0]?.message ?? '', /zz-secret/);
  });

  it('finds the error hooks, and pages/_error is no route', async (t) => {
    const root = project(t, {
      'app/error.ts': 'export default () => undefined;\n',
      'pages/_error.tsx': PAGE,
      'pages/index.tsx': PAGE,
    });
    const snapshot = (await createProjectIndex(root)).snapshot();
    assert.deepEqual(errors(snapshot.diagnostics), []);
    assert.deepEqual(snapshot.hooks, { error: 'app/error.ts', errorPage: 'pages/_error.tsx' });
    assert.deepEqual(
      snapshot.pages.map((entry) => entry.file),
      ['pages/index.tsx'],
    );
  });

  it('lists the app/ modules a reference may name', async (t) => {
    const root = project(t, {
      'app/policies/post.ts': 'export const post = 1;\n',
      'app/policies/post.test.ts': 'export {};\n',
      'app/widget.client.ts': 'export {};\n',
      'app/card.jsails': '<template><p>x</p></template>\n',
    });
    const snapshot = (await createProjectIndex(root)).snapshot();
    assert.deepEqual(snapshot.appModules, ['app/policies/post.ts']);
  });

  it('fails a module whose path no import specifier can name', async (t) => {
    const root = project(t, {
      'app/100%.ts': 'export const all = 1;\n',
      'components/a#b.tsx': 'export const aB = {};\n',
      'jobs/50%.job.ts': 'export default 1;\n',
      'ui/50%.ts': 'export const half = 1;\n',
    });
    const diagnostics = errors((await createProjectIndex(root)).snapshot().diagnostics);
    assert.deepEqual(
      diagnostics.map(({ code, files }) => [code, files]),
      [
        ['unimportable_path', ['app/100%.ts']],
        ['unimportable_path', ['components/a#b.tsx']],
        ['unimportable_path', ['jobs/50%.job.ts']],
      ],
    );
  });

  it('warns about a command file whose name no command can have', async (t) => {
    const root = project(t, {
      'commands/Report.ts': 'export default {};\n',
      'commands/sync.ts': 'export default {};\n',
      'commands/sync.test.ts': 'export {};\n',
    });
    const snapshot = (await createProjectIndex(root)).snapshot();
    assert.deepEqual(snapshot.commands, [{ name: 'sync', file: 'commands/sync.ts' }]);
    assert.deepEqual(
      snapshot.diagnostics.map(({ severity, code, files }) => [severity, code, files]),
      [['warning', 'invalid_command_name', ['commands/Report.ts']]],
    );
  });

  it('fails a duplicate component id, naming both files', async (t) => {
    const root = project(t, {
      'components/task-list.tsx': 'export const taskList = {};\n',
      'components/taskList.tsx': 'export const taskList = {};\n',
    });
    const [diagnostic, ...rest] = errors((await createProjectIndex(root)).snapshot().diagnostics);
    assert.deepEqual(rest, []);
    assert.equal(diagnostic?.code, 'duplicate_component_id');
    assert.deepEqual(diagnostic?.files, ['components/task-list.tsx', 'components/taskList.tsx']);
    assert.match(
      diagnostic?.message ?? '',
      /components\/task-list\.tsx.*components\/taskList\.tsx/,
    );
  });

  it('counts a .jsails component against the same id as a module', async (t) => {
    const root = project(t, {
      'components/cards/task-card.jsails': '<template><p>x</p></template>\n',
      'components/cards/TaskCard.tsx': 'export const taskCard = {};\n',
    });
    const codes = errors((await createProjectIndex(root)).snapshot().diagnostics).map(
      (diagnostic) => [diagnostic.code, diagnostic.files],
    );
    assert.deepEqual(codes, [
      [
        'duplicate_component_id',
        ['components/cards/TaskCard.tsx', 'components/cards/task-card.jsails'],
      ],
    ]);
  });

  it('fails a duplicate route pattern, naming both files', async (t) => {
    const root = project(t, {
      'pages/about.tsx': PAGE,
      'pages/(marketing)/about.tsx': PAGE,
    });
    const [diagnostic, ...rest] = errors((await createProjectIndex(root)).snapshot().diagnostics);
    assert.deepEqual(rest, []);
    assert.equal(diagnostic?.code, 'duplicate_route');
    assert.deepEqual([...(diagnostic?.files ?? [])].sort(), [
      'pages/(marketing)/about.tsx',
      'pages/about.tsx',
    ]);
    assert.match(diagnostic?.message ?? '', /pages\/\(marketing\)\/about\.tsx/);
    assert.match(diagnostic?.message ?? '', /pages\/about\.tsx/);
  });

  it('fails a public file at the URL of a literal route, naming both files', async (t) => {
    const root = project(t, {
      'pages/feed.tsx': PAGE,
      'pages/[slug].tsx': PAGE,
      'public/feed': '<zz-secret/>',
      'public/robots.txt': 'x',
    });
    const index = await createProjectIndex(root);
    const [route] = index.snapshot().routes.filter((entry) => entry.file === 'pages/feed.tsx');
    assert.equal(route?.route, '/feed');
    const diagnostics = errors(index.snapshot().diagnostics);
    assert.deepEqual(
      diagnostics.map(({ code, files }) => [code, files]),
      [['public_file_shadows_route', ['pages/feed.tsx', 'public/feed']]],
    );
    assert.equal(index.update('public/feed', null), 'removed');
    assert.deepEqual(errors(index.snapshot().diagnostics), []);
    assert.equal(index.update('public/feed', ''), 'added');
    assert.equal(index.update('public/feed', 'new bytes'), 'unchanged');
    assert.equal(errors(index.snapshot().diagnostics).length, 1);
  });

  it('fails a .jsails file beside a module of the same name', async (t) => {
    const root = project(t, {
      'ui/card.jsails': '<template><p>x</p></template>\n',
      'ui/card.tsx': 'export function Card() { return null; }\n',
    });
    const diagnostics = errors((await createProjectIndex(root)).snapshot().diagnostics);
    assert.deepEqual(
      diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.files]),
      [['sfc_twin', ['ui/card.jsails', 'ui/card.tsx']]],
    );
  });

  it('refuses a symbol two .jsails files, or one and a module, define', async (t) => {
    const view = '<template><p>x</p></template>\n';
    const root = project(t, {
      'ui/card.jsails': view,
      'ui/other/card.jsails': view,
      'ui/Card2.tsx': 'export function Card() { return null; }\n',
      'shared/slug.ts': 'export const slugify = 1;\n',
      'shared/text.jsails': `${view}<script>\nexport const slugify = 2;\n</script>\n`,
    });
    const snapshot = (await createProjectIndex(root)).snapshot();
    assert.deepEqual(
      snapshot.diagnostics.map(({ severity, code, files }) => [severity, code, files]),
      [
        ['error', 'duplicate_symbol', ['shared/slug.ts', 'shared/text.jsails']],
        ['error', 'duplicate_symbol', ['ui/Card2.tsx', 'ui/card.jsails', 'ui/other/card.jsails']],
      ],
    );
    assert.equal(
      snapshot.diagnostics[1]?.message,
      'the name "Card" is provided by "ui/Card2.tsx" and "ui/card.jsails" and "ui/other/card.jsails"; rename all but one',
    );
    // A .jsails symbol is checked, not injected: no emit site imports a .jsails file yet.
    assert.equal(
      snapshot.autoload.some((module) => module.relative.endsWith('.jsails')),
      false,
    );
  });

  it('counts a .jsails file as a symbol only where its neighbours are', async (t) => {
    const view = '<template><p>x</p></template>\n';
    const root = project(t, {
      // Routes and modules of app/ itself are no bare names; an island is one,
      // so it takes a name of its own.
      'pages/card.jsails': view,
      'pages/team/card.jsails': view,
      'islands/card-toggle.jsails': view,
      'app/card.jsails': view,
      'app/views/card.jsails': view,
      'ui/card.jsails': view,
      // ui/ publishes components only, so a script's helper is no symbol there.
      'ui/panel.jsails': `${view}<script>\nexport const label = 1;\n</script>\n`,
      'ui/row.jsails': `${view}<script>\nexport const label = 2;\n</script>\n`,
    });
    const index = await createProjectIndex(root);
    assert.deepEqual(index.snapshot().diagnostics, []);
    assert.deepEqual(index.symbols().lookup('CardToggle', 'client')?.source, {
      path: 'islands/card-toggle.jsails',
    });
    assert.equal(index.symbols().lookup('CardToggle', 'client')?.export, 'default');
  });

  it('takes every script extension, whatever the tsconfig says', async (t) => {
    const root = project(t, {
      'tsconfig.json': '{ "include": ["pages/**/*.tsx"] }',
      'pages/index.tsx': PAGE,
      'pages/legacy.js': PAGE,
      'api/old.mjs': 'export const GET = () => new Response();\n',
      'components/widget.jsx': 'export const widget = {};\n',
      'jobs/clean.job.js': 'export default 1;\n',
      'app/access.js': 'export const pages = 1;\n',
      'app/legacy.js': 'export const legacy = 1;\n',
      'app/components/counter.tsx': 'export const size = () => document.title.length;\n',
    });
    const snapshot = (await createProjectIndex(root)).snapshot();
    assert.deepEqual(snapshot.diagnostics, []);
    assert.deepEqual(
      snapshot.routes.map((route) => route.file),
      ['pages/index.tsx', 'api/old.mjs', 'pages/legacy.js'],
    );
    assert.deepEqual(
      snapshot.components.map((component) => component.file),
      ['components/widget.jsx'],
    );
    assert.deepEqual(
      snapshot.jobs.map((job) => job.file),
      ['jobs/clean.job.js'],
    );
    assert.deepEqual(snapshot.hooks, { access: 'app/access.js' });
    assert.deepEqual(snapshot.appModules, [
      'app/access.js',
      'app/components/counter.tsx',
      'app/legacy.js',
    ]);
  });

  it('fails two job modules with one name and two access hooks', async (t) => {
    const root = project(t, {
      'jobs/send-mail.job.ts': 'export default 1;\n',
      'jobs/sendMail.job.ts': 'export default 1;\n',
      'app/access.ts': 'export const pages = 1;\n',
      'app/access.js': 'export const pages = 1;\n',
    });
    const codes = errors((await createProjectIndex(root)).snapshot().diagnostics).map(
      (diagnostic) => [diagnostic.code, diagnostic.files],
    );
    assert.deepEqual(codes, [
      ['duplicate_hook', ['app/access.js', 'app/access.ts']],
      ['duplicate_job_name', ['jobs/send-mail.job.ts', 'jobs/sendMail.job.ts']],
    ]);
  });

  it('fails an autoload module that does not parse, value-free', async (t) => {
    const root = project(t, {
      'app/utils/broken.ts': 'export const = "zz-secret-source";\n',
      'app/notes.ts': 'export const = 1;\n',
    });
    const diagnostics = errors((await createProjectIndex(root)).snapshot().diagnostics);
    assert.deepEqual(
      diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.files]),
      [['autoload.unparseable', ['app/utils/broken.ts']]],
    );
    assert.doesNotMatch(diagnostics[0]?.message ?? '', /zz-secret-source/);
  });

  it('refuses a name with two providers, naming both, whichever sides they are on', async (t) => {
    const root = project(t, {
      'shared/a.ts': 'export const slugify = 1;\n',
      'server/utils/b.ts': 'export const slugify = 2;\n',
      'shared/state.ts': 'export const useState = 1;\n',
      'package.json': JSON.stringify({ dependencies: { '@acme/kit': '1.0.0' } }),
      'node_modules/@acme/kit/package.json': JSON.stringify({
        name: '@acme/kit',
        jsails: {
          autoload: [
            { name: 'kit', from: '@acme/kit', sides: 'both' },
            { name: 'stolen', from: 'jsails/api', sides: 'both' },
          ],
        },
      }),
      'services/kit.ts': 'export const kit = 1;\n',
    });
    const index = await createProjectIndex(root);
    assert.deepEqual(
      errors(index.snapshot().diagnostics).map(({ code, message, files }) => [
        code,
        message,
        files,
      ]),
      [
        ['invalid_autoload', '@acme/kit: jsails.autoload[1] is invalid', ['package.json']],
        [
          'duplicate_symbol',
          'the name "slugify" is provided by "server/utils/b.ts" and "shared/a.ts"; rename all but one',
          ['server/utils/b.ts', 'shared/a.ts'],
        ],
        [
          'duplicate_symbol',
          'the name "kit" is provided by "@acme/kit" and "services/kit.ts"; rename all but one',
          ['services/kit.ts'],
        ],
        [
          'duplicate_symbol',
          'the name "useState" is provided by "preact/hooks" and "shared/state.ts"; rename all but one',
          ['shared/state.ts'],
        ],
      ],
    );
    assert.equal(index.symbols().lookup('slugify', 'server'), undefined);
  });

  it('never offers a name the platform defines, whichever provider has it', async (t) => {
    const root = project(t, {
      'shared/u.ts': 'export const URL = 1;\nexport const slugify = 2;\n',
      'package.json': JSON.stringify({ dependencies: { '@acme/kit': '1.0.0' } }),
      'node_modules/@acme/kit/package.json': JSON.stringify({
        name: '@acme/kit',
        jsails: {
          autoload: [
            { name: 'fetch', from: '@acme/kit', sides: 'both' },
            { name: 'kit', from: '@acme/kit', sides: 'both' },
          ],
        },
      }),
    });
    const index = await createProjectIndex(root);
    assert.deepEqual(
      errors(index.snapshot().diagnostics).map(({ code, message }) => [code, message]),
      [['invalid_autoload', '@acme/kit: jsails.autoload[0] is invalid']],
    );
    const names = index.symbols().entries.map((entry) => entry.name);
    assert.deepEqual(
      ['URL', 'fetch', 'kit', 'slugify'].filter((name) => names.includes(name)),
      ['kit', 'slugify'],
    );
  });

  it('refuses a read that fails in an import cycle, at its position', async (t) => {
    const root = project(t, {
      'services/a.ts': 'export class Alpha extends Beta {}\n',
      'services/b.ts': 'export class Beta {\n  make() {\n    return new Alpha();\n  }\n}\n',
      'shared/ok-a.ts': 'export const okA = () => okB;\n',
      'shared/ok-b.ts': 'export const okB = () => okA;\n',
    });
    const index = await createProjectIndex(root);
    const [diagnostic, ...rest] = errors(index.snapshot().diagnostics);
    assert.deepEqual(rest, []);
    assert.deepEqual(diagnostic, {
      severity: 'error',
      code: 'eval_cycle',
      message:
        '"Beta" reads "services/b.ts" while "services/a.ts" evaluates, and the two are in one import cycle, so it may not be initialized yet; read it inside a function called later, or break the cycle',
      files: ['services/a.ts', 'services/b.ts'],
      line: 1,
      column: 28,
    });
    index.update('services/b.ts', 'export class Beta {}\n');
    assert.deepEqual(errors(index.snapshot().diagnostics), []);
  });

  it('reports a model problem at its position', async (t) => {
    const root = project(t, {
      'models/post.ts': [
        "import { ApplicationRecord } from '@jsails/database';",
        'export class Post extends ApplicationRecord {',
        '  declare tags: Map<string, string>;',
        '}',
        '',
      ].join('\n'),
    });
    const [diagnostic] = errors((await createProjectIndex(root)).snapshot().diagnostics);
    assert.ok(diagnostic !== undefined);
    assert.deepEqual(diagnostic.files, ['models/post.ts']);
    assert.equal(diagnostic.line, 3);
  });

  it('collects every model of a module, and refuses one name declared twice, naming both', async (t) => {
    const post = 'export class Post extends ApplicationRecord { declare title: string; }\n';
    const index = await createProjectIndex(
      project(t, {
        'models/post.ts': post,
        'models/tags.ts':
          "export const Tag = defineTable('tags', {});\nexport class Alias extends ApplicationRecord {}\n",
        // Names no model, and is no model module.
        'models/shapes.ts': 'export interface Shape { readonly sides: number }\n',
      }),
    );
    assert.deepEqual(errors(index.snapshot().diagnostics), []);
    assert.deepEqual(
      index.snapshot().models.map(({ className, defined }) => [className, defined]),
      [
        ['Alias', false],
        ['Post', false],
        ['Tag', true],
      ],
    );

    index.update('models/blog/post.ts', post);
    assert.deepEqual(
      errors(index.snapshot().diagnostics).map(({ code, files }) => [code, files]),
      [['duplicate_model', ['models/blog/post.ts', 'models/post.ts']]],
    );
  });

  it('refuses a relation to a class that is no model, until one declares it', async (t) => {
    const index = await createProjectIndex(
      project(t, {
        'models/post.ts': [
          "import { ApplicationRecord, type Relation } from '@jsails/database';",
          'export class Post extends ApplicationRecord {',
          "  static readonly model = { relations: { editor: 'the options may replace it' } };",
          '  declare author: Relation<Author>;',
          '  declare editor: Relation<Editor>;',
          '}',
          '',
        ].join('\n'),
      }),
    );
    const [diagnostic, ...others] = errors(index.snapshot().diagnostics);
    assert.deepEqual(others, []);
    assert.equal(diagnostic?.code, 'unresolved_model');
    assert.match(diagnostic?.message ?? '', /^field 'author' refers to a type that is not a model/);
    assert.deepEqual(
      [diagnostic?.files, diagnostic?.line, diagnostic?.column],
      [['models/post.ts'], 4, 3],
    );

    index.update('models/author.ts', 'export class Author extends ApplicationRecord {}\n');
    assert.deepEqual(errors(index.snapshot().diagnostics), []);
  });

  it('ignores a path outside the indexed directories and a declaration file', async (t) => {
    const index = await createProjectIndex(project(t, {}));
    assert.equal(index.update('scripts/run.ts', 'export {};'), 'ignored');
    assert.equal(index.update('pages/types.d.ts', 'export {};'), 'ignored');
    assert.equal(index.update('pages/a.tsx', PAGE), 'added');
    assert.equal(index.update('pages/a.tsx', PAGE), 'unchanged');
    assert.equal(index.update('pages/a.tsx', `${PAGE}\n`), 'changed');
    assert.equal(index.update('pages/a.tsx', null), 'removed');
    assert.equal(index.update('pages/a.tsx', null), 'unchanged');
  });

  it('keeps one snapshot until a change', async (t) => {
    const index = await createProjectIndex(project(t, { 'pages/index.tsx': PAGE }));
    const first = index.snapshot();
    assert.equal(index.snapshot(), first);
    index.update('pages/about.tsx', PAGE);
    assert.notEqual(index.snapshot(), first);
    assert.equal(index.snapshot().routes.length, 2);
  });
});
