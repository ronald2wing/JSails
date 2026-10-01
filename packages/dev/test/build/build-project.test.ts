/**
 * Tests for the one build of an app: what each environment writes, what the
 * runtime loads of it, and what fails it.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { builtProjectLoader, loadRouteManifest } from 'jsails/kernel';

import { build, project, write } from './project-fixture.js';

const PAGE = 'export default function Page() { return <p>{slugify("A B")}</p>; }\n';
const VITE_CONFIG = (plugins: string): string =>
  `import { jsails } from '@jsails/dev';\nexport default { plugins: [${plugins}] };\n`;

/** The module at `path` of the output of `root`, as source text. */
function emitted(root: string, path: string): string {
  return readFileSync(join(root, 'dist', ...path.split('/')), 'utf8');
}

/** The client manifest of `root`. */
function clientManifest(root: string): {
  readonly default?: string;
  readonly entries: Readonly<
    Record<string, { scripts: string[]; styles: string[]; preloads: string[] }>
  >;
  readonly fingerprinted: readonly string[];
} {
  return JSON.parse(emitted(root, 'client.json'));
}

/** The app of most tests: a page, an API route, a client entry, and what they share. */
const APP = {
  'pages/index.tsx': PAGE,
  'pages/blog/[slug].tsx': 'export default () => null;\nexport const metadata = { title: "x" };\n',
  'api/health.ts': 'export const GET = (): Response => new Response("ok");\n',
  'shared/slugify.ts':
    'export const slugify = (text: string): string => text.toLowerCase().replaceAll(" ", "-");\n',
  'client/main.tsx': [
    "import './main.css';",
    'const late = () => import("./late.js");',
    'document.title = slugify("Client Side");',
    'document.addEventListener("click", () => late());',
    '',
  ].join('\n'),
  'client/late.ts': 'export const late = slugify("Late");\n',
  'client/main.css': '.brand { color: red; }\n',
} as const;

describe('the build of an app', () => {
  it('writes one server module per source, which the runtime loads from the manifest', async (t) => {
    const root = project(t, APP);
    const { code, output } = await build(root);
    assert.equal(code, 0, output);

    const routes = await loadRouteManifest(builtProjectLoader(root));
    assert.deepEqual(
      routes.entries.map((entry) => [entry.route, entry.file]),
      [
        ['/', 'pages/index.tsx'],
        ['/api/health', 'api/health.ts'],
        ['/blog/:slug', 'pages/blog/[slug].tsx'],
      ],
    );
    const page = (await routes.byRoute.get('/blog/:slug')?.load()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(page).sort(), ['default', 'metadata'], 'every export is kept');

    // A bare name is imported from its provider's own module, on both sides.
    assert.match(emitted(root, 'pages/index.js'), /from "\.\.\/shared\/slugify\.js"/);
    assert.match(emitted(root, 'pages/index.js'), /from "preact\/jsx-runtime"/);
    const { fingerprinted } = clientManifest(root);
    const bundle = fingerprinted
      .filter((path) => path.endsWith('.js'))
      .map((path) => readFileSync(join(root, 'public', ...path.split('/')), 'utf8'));
    assert.ok(bundle.some((text) => text.includes('replaceAll')));

    // Nothing the app runs is below .jsails/; a project without a component
    // has an empty sidecar directory.
    assert.deepEqual(readdirSync(join(root, '.jsails')).sort(), [
      'autoload.client.d.ts',
      'autoload.server.d.ts',
      'index.json',
      'register.d.ts',
      'sfc',
    ]);
    assert.deepEqual(readdirSync(join(root, '.jsails', 'sfc')), []);
  });

  it('names the client files by their content, in a manifest of URL paths', async (t) => {
    const root = project(t, APP);
    assert.equal((await build(root)).code, 0);
    const manifest = clientManifest(root);
    assert.equal(manifest.default, 'client/main.tsx');
    const entry = manifest.entries['client/main.tsx'];
    assert.match(entry?.scripts.join() ?? '', /^\/assets\/app-[\w-]{8}\.js$/);
    assert.match(entry?.styles.join() ?? '', /^\/assets\/[\w-]+-[\w-]{8}\.css$/);
    // What the entry shares with its lazy chunk is preloaded; the lazy chunk is not.
    assert.equal(entry?.preloads.length, 1);
    assert.deepEqual(
      [...manifest.fingerprinted],
      readdirSync(join(root, 'public', 'assets'))
        .map((file) => `/assets/${file}`)
        .sort(),
    );
    for (const path of manifest.fingerprinted) assert.match(path, /-[\w-]{8}\.(?:js|css)$/);

    // A changed module renames the files it is in, and only those.
    write(root, { 'client/main.css': '.brand { color: blue; }\n' });
    assert.equal((await build(root)).code, 0);
    const after = clientManifest(root).entries['client/main.tsx'];
    assert.notDeepEqual(after?.styles, entry?.styles);
    assert.deepEqual(after?.scripts, entry?.scripts);
  });

  it('is complete without a client entry, and leaves no manifest of an earlier one', async (t) => {
    const root = project(t, { ...APP, 'vite.config.js': VITE_CONFIG('jsails({ client: [] })') });
    const { code, output } = await build(root);
    assert.equal(code, 0, output);
    assert.deepEqual(clientManifest(root), { version: 1, entries: {}, fingerprinted: [] });
    assert.equal(existsSync(join(root, 'public')), false);
  });

  it('lists each declared client entry under its own source, the first as the default', async (t) => {
    const root = project(t, {
      ...APP,
      'client/admin.ts': 'document.title = "admin";\n',
      'vite.config.js': VITE_CONFIG("jsails({ client: ['client/main.tsx', 'client/admin.ts'] })"),
    });
    const { code, output } = await build(root);
    assert.equal(code, 0, output);
    const manifest = clientManifest(root);
    assert.equal(manifest.default, 'client/main.tsx');
    assert.match(manifest.entries['client/admin.ts']?.scripts[0] ?? '', /^\/assets\/admin-/);
  });

  it('builds the root and the public directory it is handed, with the Vite config of its folder', async (t) => {
    // The layout `jsails build` hands over for an app config naming `rootDir: 'app'`
    // and its own public directory: the Vite config stays beside the app config.
    const top = project(t, {
      ...Object.fromEntries(Object.entries(APP).map(([path, text]) => [`app/${path}`, text])),
      'vite.config.js': VITE_CONFIG("jsails({ client: ['client/main.tsx', 'client/late.ts'] })"),
    });
    const root = join(top, 'app');
    const publicDir = join(top, 'www');
    const { code, output } = await build(root, { publicDir, configDir: top });
    assert.equal(code, 0, output);

    const routes = await loadRouteManifest(builtProjectLoader(root));
    assert.ok(routes.byRoute.has('/blog/:slug'), 'the pages of the root are built');
    const manifest = clientManifest(root);
    assert.ok(manifest.entries['client/late.ts'], "the folder's Vite config is the one used");
    assert.deepEqual(
      [...manifest.fingerprinted],
      readdirSync(join(publicDir, 'assets'))
        .map((file) => `/assets/${file}`)
        .sort(),
      'each URL of the manifest is a file of the public directory at that path',
    );
    assert.equal(existsSync(join(root, 'public')), false);
    assert.equal(existsSync(join(top, 'dist')), false);
  });

  it('writes the bundle to the folder its Vite base names, and refuses a base that names none', async (t) => {
    const root = project(t, {
      ...APP,
      'vite.config.js': VITE_CONFIG('jsails()').replace(
        'export default {',
        "export default { base: '/static/',",
      ),
    });
    const { code, output } = await build(root);
    assert.equal(code, 0, output);
    const manifest = clientManifest(root);
    assert.match(manifest.entries['client/main.tsx']?.scripts[0] ?? '', /^\/static\/app-/);
    assert.deepEqual(
      [...manifest.fingerprinted],
      readdirSync(join(root, 'public', 'static'))
        .map((file) => `/static/${file}`)
        .sort(),
    );
    assert.equal(existsSync(join(root, 'public', 'assets')), false);

    for (const base of ['https://cdn.example/x/', '/', './', '/a/../b/']) {
      const refused = project(t, {
        ...APP,
        'vite.config.js': VITE_CONFIG('jsails()').replace(
          'export default {',
          `export default { base: ${JSON.stringify(base)},`,
        ),
      });
      const { code: failed, output: said } = await build(refused);
      assert.equal(failed, 1, base);
      assert.match(said, /the Vite base must be a URL path below the site root/, base);
      assert.equal(existsSync(join(refused, 'public')), false, base);
      assert.ok(!said.includes('cdn.example'), 'the base is not echoed');
    }
  });

  it('rewrites no unchanged file of .jsails/', async (t) => {
    const root = project(t, APP);
    const stamps = (): Map<string, string> =>
      new Map(
        readdirSync(join(root, '.jsails')).map((file) => {
          const stat = statSync(join(root, '.jsails', file), { bigint: true });
          return [file, `${stat.mtimeNs} ${stat.ino}`];
        }),
      );
    assert.equal((await build(root)).code, 0);
    const first = stamps();
    assert.equal((await build(root)).code, 0);
    assert.deepEqual(stamps(), first);
  });

  it('removes the modules of deleted sources and keeps what other steps own', async (t) => {
    const root = project(t, APP);
    assert.equal((await build(root)).code, 0);
    write(root, { 'dist/assets/kept.br': 'x', 'dist/plugins/acme/index.js': 'x' });
    rmSync(join(root, 'pages', 'blog'), { recursive: true });
    assert.equal((await build(root)).code, 0);
    assert.equal(existsSync(join(root, 'dist', 'pages', 'blog')), false);
    assert.ok(existsSync(join(root, 'dist', 'pages', 'index.js')));
    assert.ok(existsSync(join(root, 'dist', 'assets', 'kept.br')));
    assert.ok(existsSync(join(root, 'dist', 'plugins', 'acme', 'index.js')));
  });

  it('maps a server stack to the source line, below an injected import', async (t) => {
    const root = project(t, {
      ...APP,
      'server/fail.ts': [
        'interface Input { readonly text: string }',
        '',
        'export function fail(input: Input): never {',
        '  throw new TypeError(slugify(input.text));',
        '}',
        '',
      ].join('\n'),
      'api/fail.ts':
        "import { fail } from '../server/fail.js';\nexport const GET = (): Response => fail({ text: 'a' });\n",
    });
    assert.equal((await build(root)).code, 0);
    const probe = `import { GET } from ${JSON.stringify(
      pathToFileURL(join(root, 'dist', 'api', 'fail.js')).href,
    )};\ntry { GET(); } catch (error) { console.log(error.stack); }\n`;
    const { stdout } = spawnSync(
      process.execPath,
      ['--enable-source-maps', '--input-type=module', '--eval', probe],
      { encoding: 'utf8' },
    );
    assert.match(stdout, /server[\\/]fail\.ts:4:\d+/);
  });
});

describe('a build that fails', () => {
  const unbuilt = (root: string): boolean => !existsSync(join(root, 'dist', 'manifest.js'));

  it('names both files of a duplicate route and of a duplicate component id', async (t) => {
    const root = project(t, {
      'pages/about.tsx': 'export default () => null;\n',
      'pages/about/index.tsx': 'export default () => null;\n',
      'components/task-list.tsx': 'export const taskList = {};\n',
      'components/task_list.tsx': 'export const taskList = {};\n',
    });
    const { code, stderr, output } = await build(root);
    assert.equal(code, 1);
    const line = (found: string): string =>
      output.split('\n').find((text) => text.includes(found)) ?? '';
    assert.match(line('duplicate_component_id'), /components\/task-list\.tsx/);
    assert.match(line('duplicate_component_id'), /components\/task_list\.tsx/);
    assert.match(line('duplicate_route'), /pages\/about\.tsx/);
    assert.match(line('duplicate_route'), /pages\/about\/index\.tsx/);
    assert.match(stderr.at(-1) ?? '', /^jsails build: .*nothing was built/);
    assert.ok(unbuilt(root));
    assert.equal(existsSync(join(root, '.jsails')), false);
  });

  it('refuses a server-only module in the browser, and a missing client entry', async (t) => {
    const leak = project(t, {
      ...APP,
      'server/key.server.ts': 'export const key = "zz";\n',
      'client/late.ts': "export { key as late } from '../server/key.server.js';\n",
    });
    const leaked = await build(leak);
    assert.equal(leaked.code, 1);
    assert.match(leaked.output, /server-only module reached the client bundle/);

    const missing = project(t, {
      ...APP,
      'vite.config.js': VITE_CONFIG("jsails({ client: 'client/none.tsx' })"),
    });
    const refused = await build(missing);
    assert.equal(refused.code, 1);
    assert.match(refused.output, /the client entry client\/none\.tsx does not exist/);
    assert.ok(unbuilt(missing));
  });

  it('refuses a Vite config without the plugin', async (t) => {
    const root = project(t, { ...APP, 'vite.config.js': 'export default {};\n' });
    const { code, output } = await build(root);
    assert.equal(code, 1);
    assert.match(output, /does not use the jsails\(\) plugin/);
    assert.ok(unbuilt(root));
  });

  it('says where a module does not parse', async (t) => {
    const root = project(t, { ...APP, 'client/late.ts': 'export const = 1;\n' });
    const { code, output } = await build(root);
    assert.equal(code, 1);
    assert.match(output, /late\.ts/);
  });
});

describe('a test build', () => {
  it('compiles the test files into the server graph and no client', async (t) => {
    const root = project(t, {
      ...APP,
      'test/slug.test.ts': [
        "import assert from 'node:assert/strict';",
        "import { it } from 'node:test';",
        "it('slugs', () => assert.equal(slugify('A B'), 'a-b'));",
        '',
      ].join('\n'),
      'test/browser/home.spec.ts': 'throw new Error();\n',
      'test/browser/home.test.ts': 'throw new Error();\n',
    });
    const { code, output } = await build(root, { test: true });
    assert.equal(code, 0, output);
    assert.deepEqual(
      readdirSync(join(root, 'dist', 'test')).filter((file) => file.endsWith('.js')),
      ['slug.test.js'],
    );
    assert.equal(existsSync(join(root, 'public')), false);
    const run = spawnSync(
      process.execPath,
      ['--test', join(root, 'dist', 'test', 'slug.test.js')],
      // A test runner's own children report through its channel, not their exit code.
      { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } },
    );
    assert.equal(run.status, 0, run.stdout);

    // The next plain build removes them again.
    assert.equal((await build(root)).code, 0);
    assert.equal(existsSync(join(root, 'dist', 'test')), false);
  });
});

describe('a build contribution', () => {
  const PACKAGE = {
    'package.json': JSON.stringify({
      name: 'app',
      type: 'module',
      dependencies: { '@acme/stamp': '1.0.0' },
    }),
    'node_modules/@acme/stamp/package.json': JSON.stringify({
      name: '@acme/stamp',
      version: '1.0.0',
      type: 'module',
      jsails: { build: '@acme/stamp/build' },
      exports: { './build': './build.js', './package.json': './package.json' },
    }),
  };

  it('rewrites the app modules of both environments, before bare names are imported', async (t) => {
    const root = project(t, {
      ...APP,
      ...PACKAGE,
      'node_modules/@acme/stamp/build.js': [
        'export default { transform(code, { path, environment }) {',
        '  if (!/STAMP/.test(code)) return undefined;',
        '  return { code: code.replace("STAMP", `slugify("${environment} ${path}")`) };',
        '} };',
        '',
      ].join('\n'),
      'api/health.ts': 'export const stamp = STAMP;\nexport const GET = () => new Response();\n',
      'client/late.ts': 'export const late = STAMP;\n',
    });
    const { code, output } = await build(root);
    assert.equal(code, 0, output);
    assert.match(emitted(root, 'api/health.js'), /slugify\("server api\/health\.ts"\)/);
    assert.match(emitted(root, 'api/health.js'), /from "\.\.\/shared\/slugify\.js"/);
    const late = clientManifest(root).fingerprinted.find((path) => path.includes('late'));
    assert.match(
      readFileSync(join(root, 'public', ...(late ?? '').split('/')), 'utf8'),
      /client client\/late\.ts/,
    );
  });

  it('fails the build when its module exports none', async (t) => {
    const root = project(t, {
      ...APP,
      ...PACKAGE,
      'node_modules/@acme/stamp/build.js': 'export default 1;\n',
    });
    const { code, output } = await build(root);
    assert.equal(code, 1);
    assert.match(output, /the build contribution of a dependency/);
    assert.equal(existsSync(join(root, 'dist')), false);
  });
});

describe('the emitted modules', () => {
  it('are the same bytes for the same sources', async (t) => {
    const first = project(t, APP);
    assert.equal((await build(first)).code, 0);
    const names = ['manifest.js', 'symbols.js', 'pages/index.js', 'client.json'];
    const texts = names.map((name) => emitted(first, name));
    assert.equal((await build(first)).code, 0);
    assert.deepEqual(
      names.map((name) => emitted(first, name)),
      texts,
    );
    // The project's own path is in none of them.
    for (const text of texts) assert.ok(!text.includes(first));
  });
});

describe('the order of a server module', () => {
  it('evaluates what it imports as its source does, packages and bare names included', async (t) => {
    const log = (name: string): string =>
      `((globalThis as { order?: string[] }).order ??= []).push('${name}');\n`;
    const root = project(t, {
      'node_modules/order-package/package.json':
        '{ "name": "order-package", "type": "module", "exports": "./index.js" }',
      'node_modules/order-package/index.js':
        "(globalThis.order ??= []).push('package'); export const fromPackage = 1;\n",
      'config/a.ts': `${log('a')}export const a = 1;\n`,
      'config/z.ts': `${log('z')}export const z = 1;\n`,
      'config/first.ts': `${log('first')}export {};\n`,
      'config/barrel.ts': `${log('barrel')}export { z } from './z.js';\n`,
      'models/subject.ts': [
        "import { fromPackage } from 'order-package';",
        "import { z } from '../config/barrel.js';",
        "import '../config/first.js';",
        "import { a } from '../config/a.js';",
        'export const subject = [fromPackage, z, a];',
        '',
      ].join('\n'),
    });
    assert.equal((await build(root)).code, 0);
    const holder = globalThis as { order?: string[] };
    t.after(() => delete holder.order);
    await import(pathToFileURL(join(root, 'dist', 'models', 'subject.js')).href);
    assert.deepEqual(holder.order, ['package', 'z', 'barrel', 'first', 'a']);
  });
});
