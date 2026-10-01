/**
 * The page outcome contract (REQ-08) on a `.jsails` page: a page whose `load`
 * redirects a signed-out visitor and answers a signed-in one with
 * `reply.props` and a status, buffered and streamed. Served, the redirect is
 * an empty body with its `Location` and the document carries the status;
 * exported, the redirect is recorded in `redirects.json`. The type row proves
 * that the template sees only the props, never a field of the reply. Core's
 * own test of the contract covers the hand-written modules.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { generateStaticSite } from 'jsails/pages';
import { createTestApp, type TestApplication } from 'jsails/testing';

import { scopeMarker, sfcScopeId } from '../../src/sfc/style.js';
import { compileFixtureApp, type CompiledFixtureApp } from './compiled-fixture.js';
import { fixtureProject, fixtureRoutes } from './core-runtime.js';

/** A browser navigation, so a failure is answered with the app's HTML page. */
const NAVIGATION: RequestInit = { headers: { accept: 'text/html' }, redirect: 'manual' };

/** A `.jsails` page that redirects a signed-out visitor and greets a signed-in one. */
function gatePage(streamed: boolean): string {
  return `<script lang="ts">
import type { RequestContext } from 'jsails';
import { reply } from 'jsails/pages';
${streamed ? '\nexport const stream = true;\n' : ''}
export async function load(context: RequestContext) {
  if (context.url.searchParams.get('signed') !== 'in') {
    return reply.redirect('/login?next=%2Fgate');
  }
  return reply.props({ greeting: 'welcome' }, { status: 203 });
}
</script>

<template>
  <p>{{ greeting }}</p>
</template>
`;
}

const scratch = mkdtempSync(join(tmpdir(), 'jsails-sfc-outcome-'));
let fixture: CompiledFixtureApp | undefined;
let app: TestApplication | undefined;

before(async () => {
  fixture = compileFixtureApp([
    { path: 'pages/gate.jsails', source: gatePage(false) },
    { path: 'pages/streamed/gate.jsails', source: gatePage(true) },
  ]);
  app = await createTestApp({
    project: fixtureProject(fixture.root),
    config: { rootDir: fixture.root, port: 0 },
  });
});

after(async () => {
  await app?.close();
  fixture?.dispose();
  rmSync(scratch, { recursive: true, force: true });
});

describe('a .jsails page answers the outcome contract', () => {
  for (const streamed of [false, true]) {
    const route = streamed ? '/streamed/gate' : '/gate';
    it(`${route}: redirected signed out, rendered with its status signed in`, async () => {
      assert.ok(app !== undefined);
      const out = await app.request(route, NAVIGATION);
      assert.equal(out.status, 302);
      assert.equal(out.headers.get('location'), '/login?next=%2Fgate');
      await out.body?.cancel();
      const inside = await app.request(`${route}?signed=in`, NAVIGATION);
      assert.equal(inside.status, 203);
      const file = streamed ? 'pages/streamed/gate.jsails' : 'pages/gate.jsails';
      assert.ok((await inside.text()).includes(`<p${scopeMarker(sfcScopeId(file))}>welcome</p>`));
    });
  }

  it('is exported as a recorded redirect', async () => {
    assert.ok(fixture !== undefined);
    const outDir = join(scratch, 'out');
    const result = await generateStaticSite({
      root: fixture.root,
      manifest: fixtureRoutes(fixture.root),
      outDir,
    });
    assert.deepEqual(JSON.parse(readFileSync(join(outDir, 'redirects.json'), 'utf8')), {
      redirects: [
        { from: '/gate', to: '/login?next=%2Fgate', status: 302 },
        { from: '/streamed/gate', to: '/login?next=%2Fgate', status: 302 },
      ],
    });
    assert.deepEqual(
      result.redirects.map((entry) => entry.from),
      ['/gate', '/streamed/gate'],
    );
  });

  it('lets the template read the props and nothing of the reply', () => {
    const typed = compileFixtureApp([
      { path: 'pages/gate.jsails', source: gatePage(false) },
      {
        path: 'pages/leak.jsails',
        source: gatePage(false).replace('{{ greeting }}', '{{ location }}'),
      },
    ]);
    try {
      const result = typed.typecheck();
      assert.deepEqual(result.unparsed, []);
      const files = [...new Set(result.diagnostics.map((entry) => entry.file))];
      assert.deepEqual(files, ['pages/leak.jsails']);
    } finally {
      typed.dispose();
    }
  });
});
