/**
 * `.jsails` in the one build (SFC-10): a real Vite build of the compiler's
 * corpus apps, served from `dist/` and exported, and what the build adds for
 * components: one module per component named by its component path, the
 * `.jsails` stylesheet in the hashed CSS the app serves and exports, the
 * `.jsails` islands registered by the generated client entry, a live
 * component a static route reaches without a static form reported, and a
 * test build that imports a component.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import { builtProjectLoader } from 'jsails/kernel';
import { serverComponentsPlugin } from 'jsails/server-components';
import { createTestApp, type TestApplication } from 'jsails/testing';

import { CORPUS_APP } from '../sfc/corpus.js';
import { ISLAND_APP, ISLAND_IDS } from '../sfc/island-corpus.js';
import { LIVE_APP } from '../sfc/live-corpus.js';
import { build, project, type Files } from './project-fixture.js';

/** A browser navigation, so a failure is answered with the app's HTML page. */
const NAVIGATION: RequestInit = { headers: { accept: 'text/html' } };
const KEY = 'live-corpus-signing-key-0123456789abcdef';

/** The corpus page whose load always fails: a static host cannot serve it. */
const FAILING_PAGE = 'pages/broken.jsails';

/** Corpus files as a fixture project's files. */
function filesOf(corpus: readonly { readonly path: string; readonly source: string }[]): Files {
  return Object.fromEntries(corpus.map((file) => [file.path, file.source]));
}

/** The client manifest the build wrote. */
function clientManifest(root: string): {
  readonly default?: string;
  readonly entries: Readonly<
    Record<string, { readonly scripts: readonly string[]; readonly styles: readonly string[] }>
  >;
  readonly fingerprinted: readonly string[];
} {
  return JSON.parse(readFileSync(join(root, 'dist', 'client.json'), 'utf8'));
}

/** A server component definition as the plugin takes it. */
type Definition = NonNullable<
  NonNullable<Parameters<typeof serverComponentsPlugin>[0]>['components']
>[string];

/** The built app at `root`, served, exporting into `out/`. */
async function serve(
  t: TestContext,
  root: string,
  components: readonly string[] = [],
): Promise<TestApplication> {
  const definitions: Record<string, Definition> = {};
  for (const name of components) {
    const url = pathToFileURL(join(root, 'dist', 'components', `${name}.js`)).href;
    definitions[name] = ((await import(url)) as { default: Definition }).default;
  }
  const app = await createTestApp({
    project: builtProjectLoader(root),
    config: {
      rootDir: root,
      out: join(root, 'out'),
      port: 0,
      ...(components.length === 0
        ? {}
        : { extensions: [serverComponentsPlugin({ components: definitions, signingKey: KEY })] }),
    },
  });
  t.after(() => app.close());
  return app;
}

/** The URL a written export file answers: `404.html` for any unmatched URL. */
function urlOf(file: string): string {
  if (file === '404.html') return '/no-such-page';
  return `/${file.replace(/(^|\/)index\.html$/, '')}`;
}

describe('the build of a .jsails app', () => {
  it('serves and exports every page byte for byte, with its stylesheet', async (t) => {
    const root = project(t, filesOf(CORPUS_APP.filter((file) => file.path !== FAILING_PAGE)));
    const { code, output } = await build(root);
    assert.equal(code, 0, output);

    // A component's module is named by its component path.
    for (const module of ['pages/index.js', 'pages/blog/[slug].js', 'ui/card.js', 'manifest.js']) {
      assert.ok(existsSync(join(root, 'dist', ...module.split('/'))), module);
    }
    // The console's list names the export a component is: its module's default.
    const { default: list } = (await import(
      pathToFileURL(join(root, 'dist', 'symbols.js')).href
    )) as {
      default: {
        symbols: readonly {
          name: string;
          export: string;
          load: () => Promise<Record<string, unknown>>;
        }[];
      };
    };
    const card = list.symbols.find((symbol) => symbol.name === 'Card');
    assert.ok(card !== undefined);
    assert.equal(card.export, 'default');
    assert.equal(typeof (await card.load())[card.export], 'function');
    assert.match(
      readFileSync(join(root, 'dist', 'pages', 'posts.js'), 'utf8'),
      /"\.\.\/ui\/post-list\.js"/,
    );

    const app = await serve(t, root);
    const result = await app.application.build();
    const outDir = join(root, 'out');
    const written = result.written
      .map((file) => relative(outDir, file).split(sep).join('/'))
      .filter((file) => file.endsWith('.html'))
      .sort();
    assert.deepEqual(written, [
      '404.html',
      'blog/again/index.html',
      'blog/hello/index.html',
      'index.html',
      'posts/index.html',
    ]);
    assert.deepEqual(result.liveOnly, []);
    for (const file of written) {
      const response = await app.request(urlOf(file), NAVIGATION);
      assert.equal(
        readFileSync(join(outDir, ...file.split('/')), 'utf8'),
        await response.text(),
        file,
      );
    }

    // The layout's `<style>` rule is in the hashed stylesheet, served and exported.
    const manifest = clientManifest(root);
    assert.equal(manifest.default, 'virtual:jsails/client');
    const [sheet] = manifest.entries['virtual:jsails/client']?.styles ?? [];
    assert.ok(sheet !== undefined);
    assert.match(sheet, /^\/assets\/[\w-]+\.css$/);
    assert.deepEqual(manifest.entries['virtual:jsails/client']?.scripts, []);
    const served = await (await app.request(sheet)).text();
    assert.match(served, /jsails-island\{display:contents\}/);
    assert.match(served, /\.layout\{display:grid\}/);
    assert.equal(readFileSync(join(outDir, ...sheet.split('/').slice(1)), 'utf8'), served);
  });

  it('registers the .jsails islands in the generated client entry', async (t) => {
    const root = project(t, {
      ...filesOf(ISLAND_APP),
      'client/main.ts': "document.documentElement.dataset['app'] = 'started';\n",
    });
    const { code, output } = await build(root);
    assert.equal(code, 0, output);
    const manifest = clientManifest(root);
    assert.equal(manifest.default, 'client/main.ts');
    const scripts = manifest.entries['client/main.ts']?.scripts ?? [];
    const bundle = scripts
      .map((url) => readFileSync(join(root, 'public', ...url.split('/').slice(1)), 'utf8'))
      .join('\n');
    /** Where the string literal `text` stands in the minified bundle, or -1. */
    const literal = (text: string): number => bundle.search(new RegExp(`[\`"']${text}[\`"']`));
    for (const id of Object.values(ISLAND_IDS)) assert.notEqual(literal(id), -1, id);
    // The islands register before the app's entry runs.
    assert.ok(literal(Object.values(ISLAND_IDS)[0] ?? '') < literal('started'));
  });

  it('warns at each live tag without a static form that a page the export renders mounts', async (t) => {
    const mount = (script = ''): string =>
      `${script}<template>\n  <main><NoFallback /></main>\n</template>\n`;
    const route = (path: string, access: string, imports: string): string =>
      `<script lang="ts">\nimport { ${imports} } from 'jsails/api';\n\nexport const route = definePage('${path}', { access: ${access} });\n</script>\n\n`;
    const root = project(t, {
      ...filesOf(LIVE_APP),
      // Exported: a literal page, one whose access is public, a layout above an exported page.
      'pages/refused.jsails': mount(),
      'pages/open.jsails': mount(
        route('/open', "publicAccess('a public page')", 'definePage, publicAccess'),
      ),
      'pages/docs/layout.jsails': '<template>\n  <div><NoFallback /><slot /></div>\n</template>\n',
      'pages/docs/index.jsails': '<template>\n  <p>Docs</p>\n</template>\n',
      // Served only: private access, a nested not-found page, a dynamic page without paths.
      'pages/private.jsails': mount(
        route('/private', "({ actor }) => actor.kind === 'user'", 'definePage'),
      ),
      'pages/blog/not-found.jsails': mount(),
      'pages/items/[id].jsails': mount(),
    });
    const { code, output } = await build(root);
    assert.equal(code, 0, output);
    const warnings = output
      .split('\n')
      .filter((line) => line.includes('sfc.live_without_static_form'));
    const live =
      'mounts the live component components/no-fallback.jsails, which has no static form';
    assert.deepEqual(
      warnings.map((line) => line.slice(0, line.indexOf(live) + live.length)),
      [
        `pages/docs/layout.jsails:2:8: warning sfc.live_without_static_form: the static route /docs ${live}`,
        `pages/open.jsails:8:9: warning sfc.live_without_static_form: the static route /open ${live}`,
        `pages/refused.jsails:2:9: warning sfc.live_without_static_form: the static route /refused ${live}`,
      ],
      output,
    );
  });

  it('serves a live page signed and exports its static form', async (t) => {
    const root = project(t, filesOf(LIVE_APP));
    const { code, output } = await build(root);
    assert.equal(code, 0, output);
    assert.doesNotMatch(output, /sfc\.live_without_static_form/);
    const app = await serve(t, root, ['task-list', 'no-fallback', 'initial']);
    const result = await app.application.build();
    assert.deepEqual(result.liveOnly, []);
    const exported = readFileSync(join(root, 'out', 'tasks', 'index.html'), 'utf8');
    assert.match(exported, /data-jsails-component="task-list"/);
    assert.match(exported, /The task list works when the site is served\./);
    const served = await (await app.request('/tasks', NAVIGATION)).text();
    assert.match(served, /data-jsails-component-snapshot="[^"]+"/);
    assert.doesNotMatch(served, /works when the site is served/);
  });

  it('fails on a component that does not compile, at its position', async (t) => {
    const root = project(t, {
      'pages/index.jsails': '<template>\n  <p js-for="x">x</p>\n</template>\n',
    });
    const { code, output } = await build(root);
    assert.notEqual(code, 0);
    assert.match(output, /pages\/index\.jsails:2:\d+: error sfc\./);
    assert.match(output, /the \.jsails component pages\/index\.jsails does not compile/);
  });
});

describe('a test build of a .jsails app', () => {
  it('compiles the components the tests import', async (t) => {
    const root = project(t, {
      'ui/badge.jsails':
        '<script setup lang="ts">\nconst props = defineProps<{ label: string }>();\n</script>\n<template>\n  <b>{{ props.label }}</b>\n</template>\n',
      'test/badge.test.ts': [
        "import assert from 'node:assert/strict';",
        "import { it } from 'node:test';",
        "import Badge from '../ui/badge.jsails';",
        "it('is a component', () => assert.equal(typeof Badge, 'function'));",
        '',
      ].join('\n'),
    });
    const { code, output } = await build(root, { test: true });
    assert.equal(code, 0, output);
    assert.match(
      readFileSync(join(root, 'dist', 'test', 'badge.test.js'), 'utf8'),
      /\.\.\/ui\/badge\.js/,
    );
    assert.ok(existsSync(join(root, 'dist', 'ui', 'badge.js')));
  });
});
