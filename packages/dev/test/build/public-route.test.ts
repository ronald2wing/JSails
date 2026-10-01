/**
 * Tests for `declaresPublicRoute`: only a `route` export written as
 * `definePage(path, { access: publicAccess(…) })` counts as public; every
 * other form may be private.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { declaresPublicRoute } from '../../src/build/public-route.js';

const route = (init: string): string =>
  `import { definePage, publicAccess } from 'jsails/api';\nexport const route = ${init};\n`;

describe('declaresPublicRoute', () => {
  it('counts a definePage whose access is a publicAccess call, however it is typed', () => {
    for (const init of [
      "definePage('/a', { access: publicAccess('open') })",
      "definePage('/a', { timeoutMs: 5, access: publicAccess('open') } as const)",
      "definePage('/a', { access: publicAccess('open') }) satisfies object",
    ]) {
      assert.equal(declaresPublicRoute(route(init), 'pages/a.ts'), true, init);
    }
  });

  it('does not count an access the source does not show to be public', () => {
    for (const source of [
      route("definePage('/a', { access: ({ actor }) => actor.kind === 'user' })"),
      route("definePage('/a', { access: OPEN })"),
      route("definePage('/a', { ...spec })"),
      route("define('/a', { access: publicAccess('open') })"),
      "import { route } from './route.js';\nexport { route };\n",
      'export default function Page() { return null; }\n',
    ]) {
      assert.equal(declaresPublicRoute(source, 'pages/a.tsx'), false, source);
    }
  });
});
