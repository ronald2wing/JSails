/**
 * The static starter in `.jsails` (SFC-12): the preset `jsails create` writes,
 * built by the one build, typechecked, served and exported. Every route the
 * export writes is the page the server answers, and equals the export of the
 * starter before its conversion (`fixtures/static-starter/`, the TSX
 * starter's `out/`), so the conversion changed no byte of a page beyond what
 * a `.jsails` component renders by design. A template typo fails
 * `jsails typecheck` at its `.jsails` line and column.
 *
 * Tailwind and daisyUI are not installed in this repository, so the project
 * swaps the preset's `vite.config.ts` and `ui/styles.css` for copies without
 * them; the HTML depends on the stylesheet only through its hashed URL, which
 * the comparison normalizes. verify:starter builds the preset as generated.
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createStarterFiles } from 'jsails';
import { builtProjectLoader } from 'jsails/kernel';
import { createTestApp } from 'jsails/testing';

import { runTypecheck } from '../../src/index.js';
import { build, project } from './project-fixture.js';

/** The pre-conversion export, one file per route as `out/` holds it. */
const SNAPSHOT = fileURLToPath(
  new URL('../../../test/build/fixtures/static-starter/', import.meta.url),
);

/** The preset's build and stylesheet without Tailwind and daisyUI. */
const WITHOUT_TAILWIND = {
  'vite.config.ts': [
    "import { jsails } from '@jsails/dev';",
    "import { defineConfig } from 'vite';",
    '',
    'export default defineConfig({ plugins: [jsails()] });',
    '',
  ].join('\n'),
  'ui/styles.css': 'body { margin: 0; }\n',
};

/** A browser navigation. */
const NAVIGATION: RequestInit = { headers: { accept: 'text/html' } };

/**
 * A page with what differs by design removed: the content hash of an asset
 * URL; the scope attribute (`data-s`) the compiler puts on every component's
 * root elements (SFC-08); and the island marker element, a `<div>` the TSX
 * starter wrote by hand where `.jsails` renders `<jsails-island>` (SFC-07).
 * Everything else must be equal byte for byte.
 */
function normalize(html: string): string {
  return html
    .replace(/(\/assets\/[\w.-]+?)-[\w-]{8}\.(css|js)/g, '$1-HASH.$2')
    .replace(/ data-s="[0-9a-z]+"/g, '')
    .replace(/<jsails-island( data-jsails-island=)/g, '<div$1')
    .replace(/<\/jsails-island>/g, '</div>');
}

/** The URL a written export file answers. */
function urlOf(file: string): string {
  return `/${file.replace(/(^|\/)index\.html$/, '')}`;
}

/**
 * Hold the process's working directory and `SITE_URL` for this test, and give
 * back the step that moves into a project root, as `jsails build` runs:
 * collections read their directories from there. Called before `project()`,
 * whose removal is an after hook too, so the working directory is restored
 * first: node runs after hooks in the order they were added, and Windows
 * refuses to remove the working directory.
 */
function holdWorkingDirectory(t: TestContext): (root: string) => void {
  const before = process.cwd();
  const siteUrl = process.env['SITE_URL'];
  t.after(() => {
    process.chdir(before);
    if (siteUrl !== undefined) process.env['SITE_URL'] = siteUrl;
  });
  return (root) => {
    process.chdir(root);
    // The snapshot is the export of the config's local-preview origin.
    delete process.env['SITE_URL'];
  };
}

async function typecheck(rootDir: string) {
  const stdout: string[] = [];
  const code = await runTypecheck({
    rootDir,
    env: process.env,
    stdout: (line) => stdout.push(line),
    stderr: (line) => stdout.push(line),
  });
  return { code, output: stdout };
}

/** The 1-based line and column of the first `needle` in `text`. */
function positionOf(text: string, needle: string): { line: number; column: number } {
  const index = text.indexOf(needle);
  assert.notEqual(index, -1, needle);
  const before = text.slice(0, index).split('\n');
  return { line: before.length, column: (before.at(-1)?.length ?? 0) + 1 };
}

describe('the static starter', () => {
  it('builds, serves every route as it exports it, equal to the pre-conversion export, and typechecks', async (t) => {
    const { files } = await createStarterFiles({ starter: true });
    assert.deepEqual(
      Object.keys(files).filter(
        (path) => /\.tsx?$/.test(path) && /^(pages|ui|islands)\//.test(path),
      ),
      [],
      'every page, view and island of the static starter is a .jsails file',
    );
    const enter = holdWorkingDirectory(t);
    const root = project(t, { ...files, ...WITHOUT_TAILWIND });
    enter(root);

    const built = await build(root);
    assert.equal(built.code, 0, built.output);

    const config = (
      (await import(pathToFileURL(join(root, 'jsails.app.js')).href)) as {
        default: Record<string, unknown>;
      }
    ).default;
    const app = await createTestApp({
      project: builtProjectLoader(root),
      config: { ...config, rootDir: root, out: join(root, 'out'), port: 0 },
    });
    t.after(() => app.close());
    const result = await app.application.build();
    const outDir = join(root, 'out');
    const written = result.written
      .map((file) => relative(outDir, file).split(sep).join('/'))
      .filter((file) => file.endsWith('.html'))
      .sort();
    const snapshot = readdirSync(SNAPSHOT, { recursive: true, encoding: 'utf8' })
      .map((file) => file.split(sep).join('/'))
      .filter((file) => file.endsWith('.html'))
      .sort();
    assert.deepEqual(written, snapshot);

    for (const file of written) {
      const exported = readFileSync(join(outDir, ...file.split('/')), 'utf8');
      const served = await (await app.request(urlOf(file), NAVIGATION)).text();
      assert.equal(served, exported, `${file}: served and exported differ`);
      assert.equal(
        normalize(exported),
        normalize(readFileSync(join(SNAPSHOT, ...file.split('/')), 'utf8')),
        `${file}: differs from the pre-conversion export`,
      );
    }

    // The island renders on the server and the generated client entry registers it.
    const loadMore = readFileSync(join(outDir, 'load-more', 'index.html'), 'utf8');
    assert.match(loadMore, /<jsails-island data-jsails-island="load-more"/);
    const manifest = JSON.parse(readFileSync(join(root, 'dist', 'client.json'), 'utf8')) as {
      readonly fingerprinted: readonly string[];
    };
    const scripts = manifest.fingerprinted.filter((file) => file.endsWith('.js'));
    assert.ok(
      scripts.some((file) =>
        /[`'"]load-more[`'"]/.test(readFileSync(join(outDir, ...file.split('/')), 'utf8')),
      ),
      'a client chunk registers the load-more island',
    );

    const clean = await typecheck(root);
    assert.equal(clean.code, 0, clean.output.join('\n'));

    const card = join(root, 'ui', 'post-card.jsails');
    const planted = readFileSync(card, 'utf8').replace(
      '{{ readingMinutes }}',
      '{{ readingMinute }}',
    );
    writeFileSync(card, planted);
    const typo = await typecheck(root);
    assert.equal(typo.code, 1, typo.output.join('\n'));
    const { line, column } = positionOf(planted, 'readingMinute }}');
    const reported = typo.output.filter((entry) => entry.includes("'readingMinute'"));
    assert.ok(reported.length > 0, typo.output.join('\n'));
    for (const entry of reported) {
      assert.match(
        entry,
        new RegExp(`^ui/post-card\\.jsails\\(${line},${column}\\): error TS\\d+: `),
      );
    }
  });
});
