/**
 * One instance of what the app and the framework share when `jsails` is a
 * `file:` linked package: Node resolves the link's own dependencies from where
 * it really lies, so the app's copy of Preact is another one. And an app that
 * resolves no Preact at all imports the framework's.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import { build, project, write, type Files } from './project-fixture.js';

const require = createRequire(import.meta.url);

/** The app's own copy of Preact: one whose hooks no renderer knows. */
const OTHER_PREACT: Files = {
  'node_modules/preact/package.json': JSON.stringify({
    name: 'preact',
    version: '11.0.1',
    type: 'module',
    exports: {
      '.': './index.js',
      './hooks': './index.js',
      './jsx-runtime': './index.js',
      './package.json': './package.json',
    },
  }),
  'node_modules/preact/index.js': [
    'export const useState = () => { throw new Error("another preact"); };',
    'export const jsx = useState, jsxs = useState, Fragment = useState;',
    '',
  ].join('\n'),
};

const APP: Files = {
  'pages/index.tsx': [
    "import { useState } from 'preact/hooks';",
    'export default function Page() {',
    '  const [count] = useState(7);',
    '  return <p>{count}</p>;',
    '}',
    '',
  ].join('\n'),
  'server/session.ts': "export { signalsToken } from 'jsails/signals';\n",
  'api/session.ts':
    "import { signalsToken } from '../server/session.js';\nexport const GET = () => new Response();\nexport { signalsToken };\n",
};

/** The real directory of the package this workspace links as `jsails`. */
const FRAMEWORK = dirname(require.resolve('jsails/package.json'));

function linked(t: TestContext, files: Files): string {
  const root = project(t, { ...APP, ...files });
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  // `junction` needs no privilege on Windows and is ignored elsewhere.
  symlinkSync(FRAMEWORK, join(root, 'node_modules', 'jsails'), 'junction');
  return root;
}

/** Render the built page with the renderer the framework resolves, in a process of its own. */
function render(root: string): string {
  const url = (path: string): string =>
    JSON.stringify(pathToFileURL(join(root, 'dist', ...path.split('/'))).href);
  const probe = [
    `import Page from ${url('pages/index.js')};`,
    `import { signalsToken } from ${url('api/session.js')};`,
    "import { signalsToken as own } from 'jsails/signals';",
    "import { renderToString } from 'jsails/render-to-string';",
    "import { h } from 'PREACT';",
    'console.log(renderToString(h(Page, null)), signalsToken === own);',
  ]
    .join('\n')
    .replace(
      'PREACT',
      pathToFileURL(createRequire(join(FRAMEWORK, 'package.json')).resolve('preact')).href,
    );
  const run = spawnSync(process.execPath, ['--input-type=module', '--eval', probe], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

describe('a linked framework', () => {
  it('renders the app with one Preact, and shares its tokens', async (t) => {
    const root = linked(t, OTHER_PREACT);
    const { code, output } = await build(root);
    assert.equal(code, 0, output);
    assert.doesNotMatch(
      readFileSync(join(root, 'dist', 'pages', 'index.js'), 'utf8'),
      /from "preact/,
    );
    assert.equal(render(root), '<p>7</p> true');
  });

  it('keeps the specifier when the app and the framework resolve one file', async (t) => {
    const root = linked(t, {});
    const { code, output } = await build(root);
    assert.equal(code, 0, output);
    assert.match(
      readFileSync(join(root, 'dist', 'pages', 'index.js'), 'utf8'),
      /from "preact\/hooks"/,
    );
    assert.equal(render(root), '<p>7</p> true');
  });

  it('resolves an app that has no Preact of its own to the framework copy', async (t) => {
    // Outside the repository, where no `node_modules` above the app holds one.
    const root = mkdtempSync(join(tmpdir(), 'jsails-dev-no-preact-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    write(root, { 'package.json': '{ "name": "app", "type": "module" }\n', ...APP });
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    symlinkSync(FRAMEWORK, join(root, 'node_modules', 'jsails'), 'junction');
    const { code, output } = await build(root);
    assert.equal(code, 0, output);
    assert.doesNotMatch(
      readFileSync(join(root, 'dist', 'pages', 'index.js'), 'utf8'),
      /from "preact/,
    );
    assert.equal(render(root), '<p>7</p> true');
  });
});
