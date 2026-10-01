/**
 * Tests for the emitted build manifest and route register: the text is
 * deterministic and names every module of the index once (that the runtime loads
 * the manifest a build makes of it is `build/build-project.test.ts`).
 */

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import { tempDir } from 'jsails/testing';

import { createProjectIndex, emitAppManifest, emitRouteRegister } from '../../src/index.js';

function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = tempDir(t);
  for (const [path, contents] of Object.entries(files)) {
    const absolute = join(root, ...path.split('/'));
    mkdirSync(join(absolute, '..'), { recursive: true });
    writeFileSync(absolute, contents);
  }
  return root;
}

describe('emitAppManifest', () => {
  it('emits one literal import per module and is byte-stable', async (t) => {
    const root = project(t, {
      'pages/index.tsx': 'export default () => null;\n',
      'components/task-list.tsx': 'export const taskList = {};\n',
      'components/card.jsails': '<template><p>x</p></template>\n',
      'jobs/clean.job.ts': 'export default 1;\n',
      'app/access.ts': 'export const pages = 1;\n',
      'app/error.ts': 'export default () => undefined;\n',
      'app/policies/post.ts': 'export const post = 1;\n',
      'pages/_error.tsx': 'export default () => null;\n',
    });
    const snapshot = (await createProjectIndex(root)).snapshot();
    const text = emitAppManifest(snapshot);

    assert.equal(text, emitAppManifest((await createProjectIndex(root)).snapshot()));
    assert.match(
      text,
      /'pages\/index\.tsx': \(\) => import\('jsails-project:pages\/index\.tsx'\),/,
    );
    assert.match(text, /'app\/access\.ts': \(\) => import\('jsails-project:app\/access\.ts'\),/);
    assert.match(
      text,
      /\{ id: 'task-list', file: 'components\/task-list\.tsx', exportName: 'taskList' \}/,
    );
    assert.match(
      text,
      /hooks: \{ access: 'app\/access\.ts', error: 'app\/error\.ts', errorPage: 'pages\/_error\.tsx' \}/,
    );
    assert.match(
      text,
      /'pages\/_error\.tsx': \(\) => import\('jsails-project:pages\/_error\.tsx'\),/,
    );
    assert.match(text, /'app\/policies\/post\.ts': \(\) => import/);
    // A `.jsails` live component is imported as its module's default export.
    assert.match(
      text,
      /'components\/card\.jsails': \(\) => import\('jsails-project:components\/card\.jsails'\),/,
    );
    assert.match(
      text,
      /\{ id: 'card', file: 'components\/card\.jsails', exportName: 'default' \},/,
    );
    // No models: no registry import.
    assert.doesNotMatch(text, /virtual:jsails\/models/);
  });
});

describe('emitRouteRegister', () => {
  it('augments jsails/api with every pattern and its kind', async (t) => {
    const root = project(t, {
      'pages/index.tsx': 'export default () => null;\n',
      'api/users/[id].ts': 'export {};\n',
    });
    const text = emitRouteRegister((await createProjectIndex(root)).snapshot());
    assert.match(text, /declare module 'jsails\/api' \{/);
    assert.match(text, /'\/': 'page';/);
    assert.match(text, /'\/api\/users\/:id': 'api';/);
  });

  it('declares an empty route set for an app without routes', async (t) => {
    const text = emitRouteRegister((await createProjectIndex(project(t, {}))).snapshot());
    assert.match(text, /routes: \{\};/);
  });
});
