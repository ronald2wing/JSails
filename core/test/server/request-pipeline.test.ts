/**
 * Authentication is lazy and memoized per request: a request no route claims
 * never reaches the authenticator, and a routed request is authenticated once
 * however many stages read its actor. A token-authenticated actor is exempt
 * from the cross-site check; a cookie-authenticated one is not.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

import { publicAccess } from '../../src/api/access-ref.js';
import { createApp } from '../../src/server/app.js';
import { fixtureRoutes } from '../fixtures/route-sources.js';
import { runExtensions } from '../../src/extensions/index.js';
import { writeFixture } from '../fixtures/app.js';
import { createTestAuthenticator, createTestUser } from '../../src/testing/fixtures.js';
import {
  anonymousActor,
  type Anonymous,
  type UserPrincipal,
} from '../../src/security/principal.js';
import { type Authenticator } from '../../src/security/authenticator.js';

const distDir = fileURLToPath(new URL('../../', import.meta.url));
const root = mkdtempSync(join(distDir, 'request-pipeline-'));
after(() => rmSync(root, { recursive: true, force: true }));

writeFixture(
  root,
  'api/me.mjs',
  `export const authorize = (context) => context.actor.kind === 'user';
export const GET = (request, context) => Response.json({ id: context.actor.id ?? null });\n`,
);
writeFixture(
  root,
  'api/notes.mjs',
  `export const POST = () => Response.json({ ok: true });
export const authorize = () => true;\n`,
);
writeFixture(
  root,
  'api/context.mjs',
  `export const middleware = [
  async (context, next) => {
    globalThis.__contextProbe.middleware = context;
    return next();
  },
];
export const authorize = (context) => {
  globalThis.__contextProbe.authorize = context;
  return true;
};
export const GET = (request, context) => {
  globalThis.__contextProbe.handler = context;
  return Response.json({ id: context.actor.id ?? null });
};\n`,
);
const manifest = fixtureRoutes(root);

const USER = createTestUser({ id: 's1' });

/** An authenticator of the `sid` cookie answering `actor`, and how often it was called. */
function countingAuthenticator(actor: UserPrincipal | Anonymous): {
  readonly calls: () => number;
  readonly authenticator: Authenticator;
} {
  let calls = 0;
  return {
    calls: () => calls,
    authenticator: createTestAuthenticator({
      cookieNames: ['sid'],
      authenticate: async () => {
        calls += 1;
        return { actor };
      },
    }),
  };
}

describe('lazy authentication', () => {
  it('never authenticates an unmatched request', async () => {
    const resolver = countingAuthenticator(USER);
    const app = await createApp({
      manifest,
      authenticator: resolver.authenticator,
      onError: () => {},
    });
    const res = await app.fetch(
      new Request('http://localhost/assets/app.js', { headers: { cookie: 'sid=1' } }),
    );
    assert.equal(res.status, 404);
    assert.equal(resolver.calls(), 0);
  });

  it('resolves once for an API route read by authorize gates and the handler', async () => {
    const resolver = countingAuthenticator(USER);
    const app = await createApp({
      manifest,
      authenticator: resolver.authenticator,
    });
    const res = await app.fetch(
      new Request('http://localhost/api/me', { headers: { cookie: 'sid=1' } }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { id: 's1' });
    assert.equal(resolver.calls(), 1);
  });

  it('resolves once for an extension route and never for a request no route claims', async () => {
    const resolver = countingAuthenticator(anonymousActor);
    const runtime = await runExtensions(
      [
        {
          name: 'probe',
          setup: ({ routes }) => {
            const access = publicAccess('session resolution probe');
            routes.add({
              methods: ['GET'],
              path: '/whoami',
              access,
              handler: ({ actor }) => Response.json({ actor: actor.kind }),
            });
            routes.add({
              methods: ['GET'],
              path: '/static-ish',
              access,
              handler: () => new Response('ok'),
            });
          },
        },
      ],
      { rootDir: import.meta.dirname },
    );
    const app = await createApp({
      manifest,
      authenticator: resolver.authenticator,
      contributions: { routes: runtime.routes, transforms: runtime.transforms },
    });

    await app.fetch(new Request('http://localhost/static-ish', { headers: { cookie: 'sid=1' } }));
    assert.equal(resolver.calls(), 1, 'a plugin route claims the request');
    await app.fetch(new Request('http://localhost/nothing', { headers: { cookie: 'sid=1' } }));
    assert.equal(resolver.calls(), 1, 'an unmatched request claims nothing');

    const res = await app.fetch(
      new Request('http://localhost/whoami', { headers: { cookie: 'sid=1' } }),
    );
    assert.deepEqual(await res.json(), { actor: 'anonymous' });
    assert.equal(resolver.calls(), 2);
  });
});

describe('the cross-site check for token-authenticated actors', () => {
  async function post(headers: Record<string, string>): Promise<Response> {
    const app = await createApp({
      manifest,
      authenticator: createTestAuthenticator({ cookieNames: ['sid'], user: USER }),
    });
    return app.fetch(new Request('http://localhost/api/notes', { method: 'POST', headers }));
  }

  it('lets a token-authenticated actor mutate without Origin', async () => {
    const res = await post({ authorization: 'Bearer t1' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  });

  it('keeps the check for a cookie-authenticated actor', async () => {
    const res = await post({ cookie: 'sid=1' });
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { code: string }).code, 'access.cross_site');

    const sameOrigin = await post({ cookie: 'sid=1', origin: 'http://localhost' });
    assert.equal(sameOrigin.status, 200);
  });

  it('keeps the check for an anonymous request', async () => {
    assert.equal((await post({})).status, 403);
  });
});

describe('per-request context cache', () => {
  interface Probe {
    authorize?: unknown;
    middleware?: unknown;
    handler?: unknown;
  }
  const probe = (globalThis as { __contextProbe?: Probe }).__contextProbe ?? {};
  (globalThis as { __contextProbe?: Probe }).__contextProbe = probe;

  it('hands the access check, the middleware and the handler one RequestContext', async () => {
    const app = await createApp({
      manifest,
      authenticator: createTestAuthenticator({ cookieNames: ['sid'], user: USER }),
    });
    const res = await app.fetch(
      new Request('http://localhost/api/context?x=1', { headers: { cookie: 'sid=1' } }),
    );
    assert.deepEqual(await res.json(), { id: 's1' });
    assert.ok(probe.authorize !== undefined);
    assert.equal(probe.middleware, probe.authorize);
    assert.equal(probe.handler, probe.authorize);
  });
});
