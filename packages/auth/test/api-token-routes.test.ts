/**
 * Tests for the `/api/tokens` routes: `authPlugin` registers them only when
 * enabled, manages tokens for a cookie-authenticated user alone (a token
 * presented to them is refused 401), and core's access chain refuses a
 * cross-site mutation (the request's `Origin`; no token).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { anonymousActor } from 'jsails/security';
import { createTestApp } from 'jsails/testing';

import { createApiTokenHandlers } from '../src/api-token-routes.js';
import { createApiTokenService } from '../src/api-token-service.js';
import { authPlugin, type Auth, type CreatedApiToken } from '../src/index.js';
import {
  cookieUser,
  createInMemoryTokenStore,
  fakeAuth,
  ORIGIN,
  requestContext,
  SESSION_COOKIE,
  tokenUser,
  USER_ID,
} from './fixtures.js';

describe('createApiTokenHandlers', () => {
  it('manages tokens for a cookie-authenticated user only, never for a token', async () => {
    const service = createApiTokenService({
      store: createInMemoryTokenStore(),
      expiresInDays: 30,
    });
    const handlers = createApiTokenHandlers(service);

    for (const actor of [tokenUser(), anonymousActor]) {
      const refused = await handlers.list(requestContext(actor));
      assert.equal(refused.status, 401);
      assert.deepEqual(await refused.json(), {
        type: 'about:blank',
        title: 'Unauthorized',
        status: 401,
        detail: 'authentication required',
        code: 'unauthorized',
      });
    }

    const withCookie = await handlers.list(requestContext(cookieUser()));
    assert.equal(withCookie.status, 200);
  });

  it('answers a malformed create body in the error envelope', async () => {
    const service = createApiTokenService({
      store: createInMemoryTokenStore(),
      expiresInDays: 30,
    });
    const handlers = createApiTokenHandlers(service);

    const request = new Request(`${ORIGIN}/api/tokens`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: 'not json',
    });
    const response = await handlers.create({ ...requestContext(cookieUser()), request });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      type: 'about:blank',
      title: 'Bad Request',
      status: 400,
      detail: 'request body must be valid JSON',
      code: 'invalid_body',
    });
  });
});

describe('authPlugin api tokens', () => {
  function sessionAuth(authenticated: boolean): Auth {
    return fakeAuth({
      getSession: async () =>
        authenticated
          ? {
              session: {
                id: 'session-1',
                createdAt: new Date('2024-01-01T00:00:00.000Z'),
                expiresAt: new Date('2099-01-01T00:00:00.000Z'),
              },
              user: { id: USER_ID, name: 'Ada', email: 'ada@example.com' },
            }
          : null,
    });
  }

  async function buildApp(options: { enabled: boolean; authenticated?: boolean }) {
    const store = createInMemoryTokenStore();
    const app = await createTestApp({
      config: {
        port: 0,
        extensions: [
          authPlugin({
            createAuth: () => sessionAuth(options.authenticated ?? true),
            apiTokens: { enabled: options.enabled, store },
          }),
        ],
      },
    });
    return { app, store };
  }

  it('mints, lists, and revokes a token over the mounted routes', async () => {
    const { app } = await buildApp({ enabled: true });

    const created = await app.json<CreatedApiToken>('/api/tokens', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'content-type': 'application/json',
        cookie: SESSION_COOKIE,
      },
      body: JSON.stringify({ name: 'ci' }),
    });

    assert.equal(created.name, 'ci');
    assert.equal(typeof created.token, 'string');
    assert.equal(typeof created.id, 'string');

    const listed = await app.json<Array<{ id: string; token?: string }>>('/api/tokens', {
      headers: { cookie: SESSION_COOKIE },
    });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, created.id);
    assert.equal('token' in (listed[0] ?? {}), false);

    const removed = await app.json<{ revoked: boolean }>(`/api/tokens/${created.id}`, {
      method: 'DELETE',
      headers: { origin: ORIGIN, cookie: SESSION_COOKIE },
    });
    assert.equal(removed.revoked, true);

    const gone = await app.request(`/api/tokens/${created.id}`, {
      method: 'DELETE',
      headers: { origin: ORIGIN, cookie: SESSION_COOKIE },
    });
    assert.equal(gone.status, 404);

    await app.close();
  });

  it('rejects an unauthenticated management request', async () => {
    const { app } = await buildApp({ enabled: true, authenticated: false });

    const response = await app.request('/api/tokens', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'ci' }),
    });
    assert.equal(response.status, 401);

    await app.close();
  });

  it('refuses a minted token presented to the token routes, and an unknown cookie', async () => {
    const { app, store } = await buildApp({ enabled: true });
    const created = await app.json<CreatedApiToken>('/api/tokens', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json', cookie: SESSION_COOKIE },
      body: JSON.stringify({ name: 'ci' }),
    });
    const withToken = await app.request('/api/tokens', {
      headers: { authorization: `Bearer ${created.token}` },
    });
    assert.equal(withToken.status, 401);
    assert.equal(withToken.headers.get('www-authenticate'), 'Bearer error="invalid_token"');
    assert.equal(((await withToken.json()) as { code: string }).code, 'access.credential_rejected');
    assert.equal((await store.list(USER_ID)).length, 1);
    await app.close();

    const signedOut = await buildApp({ enabled: true, authenticated: false });
    const unknown = await signedOut.app.request('/api/tokens', {
      headers: { cookie: 'better-auth.session_token=revoked' },
    });
    assert.equal(unknown.status, 401);
    assert.deepEqual(unknown.headers.getSetCookie(), [
      'better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax',
    ]);
    await signedOut.app.close();
  });

  it('rejects a cross-site mutation, and one that names no site', async () => {
    const { app, store } = await buildApp({ enabled: true });

    const sites: readonly Record<string, string>[] = [
      { origin: 'https://evil.example' },
      { 'sec-fetch-site': 'cross-site' },
      {},
    ];
    for (const headers of sites) {
      const response = await app.request('/api/tokens', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', cookie: SESSION_COOKIE },
        body: JSON.stringify({ name: 'ci' }),
      });
      assert.equal(response.status, 403);
    }
    assert.equal((await store.list(USER_ID)).length, 0);

    await app.close();
  });

  it('does not mount the token surface when disabled (default)', async () => {
    const { app } = await buildApp({ enabled: false });

    const response = await app.request('/api/tokens', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'content-type': 'application/json',
        cookie: SESSION_COOKIE,
      },
      body: JSON.stringify({ name: 'ci' }),
    });
    assert.equal(response.status, 404);

    await app.close();
  });
});
