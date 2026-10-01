/**
 * What `jsails make:page` and `jsails make:view` write, in the project they
 * write it into: the generated components and their companion tests build,
 * run and type-check under the web presets' `tsconfig.json` (which, unlike
 * the static preset's, includes `test/`), and the generated page is served
 * inside the document its app gives every page:
 *
 * - beside the `ui/layout` shell of the admin, saas and blog presets, inside
 *   `UiLayout` with the client bundle, as those presets' own pages are;
 * - under a root `pages/layout`, inside that layout and nothing else;
 * - with neither, in a document of its own that still links the bundle.
 *
 * The generators run as the CLI runs them, from core's built `bin.cjs`.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createStarterFiles } from 'jsails';
import { builtProjectLoader } from 'jsails/kernel';
import { createTestApp } from 'jsails/testing';

import { runTypecheck } from '../../src/index.js';
import { build, project, type Files } from './project-fixture.js';

/** Core's CLI entry, from this module's place in this package's `dist/`. */
const CLI = fileURLToPath(new URL('../../../../../core/dist/src/cli/bin.cjs', import.meta.url));

/** A browser navigation. */
const NAVIGATION: RequestInit = { headers: { accept: 'text/html' } };

/** A client entry with a stylesheet, so the bundle has both kinds of tag. */
const CLIENT: Files = {
  'client/main.ts': "import './styles.css';\n\ndocument.documentElement.dataset['app'] = 'up';\n",
  'client/styles.css': 'body { margin: 0; }\n',
};

/** The web presets' `tsconfig.json` and `ui/layout.tsx`, as `jsails create --saas` writes them. */
async function webPresetFiles(): Promise<Files> {
  const { files } = await createStarterFiles({ saas: true });
  const pick = (path: string): string => {
    const text = files[path];
    assert.ok(text !== undefined, `the saas preset writes ${path}`);
    return text;
  };
  return { 'tsconfig.json': pick('tsconfig.json'), 'ui/layout.tsx': pick('ui/layout.tsx') };
}

/** Run `jsails <args>` in `root`, as a developer would there; fails the test unless it exits 0. */
function jsails(root: string, ...args: string[]): void {
  const run = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 0, `jsails ${args.join(' ')}\n${run.stdout}\n${run.stderr}`);
}

/**
 * Build the project's tests, run the given ones, and type-check the project:
 * each must pass.
 */
async function checkTests(root: string, tests: readonly string[]): Promise<void> {
  const built = await build(root, { test: true });
  assert.equal(built.code, 0, built.output);
  const run = spawnSync(
    process.execPath,
    ['--test', ...tests.map((test) => join(root, 'dist', ...test.split('/')))],
    // A test runner's own children report through its channel, not their exit code.
    { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } },
  );
  assert.equal(run.status, 0, run.stdout);

  const output: string[] = [];
  const code = await runTypecheck({
    rootDir: root,
    env: process.env,
    stdout: (line) => output.push(line),
    stderr: (line) => output.push(line),
  });
  assert.equal(code, 0, output.join('\n'));
}

/**
 * Build the app and answer the HTML of each path it serves, without the
 * scope attribute (`data-s`) the compiler may put on a component's root
 * elements, which these assertions do not concern.
 */
async function serve(t: TestContext, root: string, paths: readonly string[]): Promise<string[]> {
  const built = await build(root);
  assert.equal(built.code, 0, built.output);
  const app = await createTestApp({
    project: builtProjectLoader(root),
    config: { rootDir: root, out: join(root, 'out'), port: 0 },
  });
  t.after(() => app.close());
  const pages: string[] = [];
  for (const path of paths) {
    const response = await app.request(path, NAVIGATION);
    assert.equal(response.status, 200, path);
    pages.push((await response.text()).replace(/ data-s="[0-9a-z]+"/g, ''));
  }
  return pages;
}

/** The client bundle's stylesheet and module script URLs, from the build's manifest. */
function bundleOf(root: string): { readonly style: string; readonly script: string } {
  const manifest = JSON.parse(readFileSync(join(root, 'dist', 'client.json'), 'utf8')) as {
    readonly fingerprinted: readonly string[];
  };
  const style = manifest.fingerprinted.find((file) => file.endsWith('.css'));
  const script = manifest.fingerprinted.find((file) => file.endsWith('.js'));
  assert.ok(style !== undefined && script !== undefined, manifest.fingerprinted.join(', '));
  return { style, script };
}

/** Assert `html` links the bundle with the markers soft navigation reads. */
function assertLinksBundle(html: string, root: string): void {
  const { style, script } = bundleOf(root);
  assert.ok(
    html.includes(`<link rel="stylesheet" href="${style}" data-turbo-track="reload"`),
    `the page links the stylesheet ${style}:\n${html}`,
  );
  assert.ok(
    html.includes(`<script type="module" src="${script}"`),
    `the page loads the module script ${script}:\n${html}`,
  );
}

/** How many times `needle` occurs in `text`. */
function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe('make:page and make:view in the app they generate into', () => {
  it('beside the web presets ui/layout shell: the page renders in UiLayout, and the tests pass and type-check', async (t) => {
    const root = project(t, { ...(await webPresetFiles()), ...CLIENT });
    // A project that syncs sidecars, where `--mfc` may write a folder.
    mkdirSync(join(root, '.jsails', 'sfc'), { recursive: true });
    jsails(root, 'make:page', 'pricing');
    jsails(root, 'make:page', 'plans', '--mfc');
    jsails(root, 'make:view', 'price-card');
    jsails(root, 'make:view', 'plan-row', '--mfc');

    await checkTests(root, [
      'test/pages/pricing.test.js',
      'test/pages/plans.test.js',
      'test/ui/price-card.test.js',
      'test/ui/plan-row.test.js',
    ]);

    const [pricing, plans] = await serve(t, root, ['/pricing', '/plans']);
    for (const [html, title, path] of [
      [pricing ?? '', 'Pricing', '/pricing'],
      [plans ?? '', 'Plans', '/plans'],
    ] as const) {
      // UiLayout's document: its theme, title, navigation and footer around the page.
      assert.match(html, /^<!DOCTYPE html><html lang="en" data-theme="aqua">/);
      assert.ok(html.includes(`<title>${title}</title>`), html);
      assert.ok(
        html.includes('<nav class="flex items-center gap-1 text-sm" aria-label="Primary">'),
      );
      assert.ok(html.includes('<footer class="border-t border-base-300/70">'));
      // A component's content is inline, so its edge whitespace renders as one space.
      assert.match(
        html,
        new RegExp(`<main [^>]*> <h1>${title}</h1><p>You are at ${path}\\.</p> </main>`),
      );
      assertLinksBundle(html, root);
    }
  });

  it('under a root pages/layout: the page renders inside that layout only', async (t) => {
    const root = project(t, {
      ...(await webPresetFiles()),
      ...CLIENT,
      'pages/layout.jsails': [
        '<script lang="ts">',
        "import { ClientAssetTags } from 'jsails/view';",
        '</script>',
        '',
        '<template>',
        '  <html lang="en">',
        '    <head>',
        '      <ClientAssetTags :assets="context.clientAssets?.()" />',
        '    </head>',
        '    <body>',
        '      <nav>Site</nav>',
        '      <main><slot /></main>',
        '    </body>',
        '  </html>',
        '</template>',
        '',
      ].join('\n'),
    });
    jsails(root, 'make:page', 'pricing');

    await checkTests(root, ['test/pages/pricing.test.js']);

    const [html = ''] = await serve(t, root, ['/pricing']);
    assert.match(
      html,
      /<body><nav>Site<\/nav><main><h1>Pricing<\/h1><p>You are at \/pricing\.<\/p><\/main><\/body>/,
    );
    // The layout's document, and no second shell from the page.
    assert.equal(count(html, '<html'), 1);
    assert.equal(count(html, '<main'), 1);
    assert.equal(count(html, 'aria-label="Primary"'), 0);
    assertLinksBundle(html, root);
  });

  it('with no layout: the page writes its own document and links the client bundle', async (t) => {
    const { 'tsconfig.json': tsconfig = '' } = await webPresetFiles();
    const root = project(t, { 'tsconfig.json': tsconfig, ...CLIENT });
    jsails(root, 'make:page', 'pricing');

    await checkTests(root, ['test/pages/pricing.test.js']);

    const [html = ''] = await serve(t, root, ['/pricing']);
    assert.match(html, /^<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/);
    assert.ok(html.includes('<title>Pricing</title>'), html);
    assert.match(
      html,
      /<body><main><h1>Pricing<\/h1><p>You are at \/pricing\.<\/p><\/main><\/body>/,
    );
    assertLinksBundle(html, root);
  });
});
