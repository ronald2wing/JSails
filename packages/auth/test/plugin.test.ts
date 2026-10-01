/**
 * `auth` plugin seam tests, without a database, Valkey, browser, or listener:
 * `authPlugin` defers Better Auth construction, provides its authenticator
 * under `authenticatorToken` and an `AuthService` under `authServiceToken` to
 * later extensions, releases the instance exactly once on close, fails closed
 * when reset/verification are enabled without a mail seam, and mounts the
 * registration route only when enabled. How a credential becomes an actor is
 * `authenticator.test.ts`.
 */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { definePlugin } from 'jsails/extensions';
import { publicAccess } from 'jsails/kernel';
import {
  authenticatorToken,
  MemoryRateLimitStore,
  rateLimitStoreToken,
  type RateLimitRule,
  type RateLimitStore,
} from 'jsails/security';
import { signalsToken, type SignalBus } from 'jsails/signals';
import { createTestApp } from 'jsails/testing';

import {
  authPlugin,
  authServiceToken,
  AuthInstanceError,
  passwordLoginLocked,
  SESSION_COOKIE_NAMES,
} from '../src/index.js';
import { fakeAuth, ORIGIN, SECRET, SESSION_COOKIE } from './fixtures.js';

const CREATED = new Date('2024-01-01T00:00:00.000Z');
const EXPIRY = new Date('2099-01-01T00:00:00.000Z');

/** The access of the probe routes a consumer plugin registers to reach the auth services. */
const PROBE = publicAccess('auth service probe');

/** A Better Auth stub for tests: no pool, no database, no network. */
const auth = fakeAuth(
  {
    getSession: async () => ({
      session: { id: 'session-1', createdAt: CREATED, expiresAt: EXPIRY },
      user: { id: 'u1', name: 'Ada', email: 'ada@example.com' },
    }),
    signInEmail: async () => ({ headers: new Headers({ 'set-cookie': 'session=abc' }) }),
    signOut: async () => ({ headers: new Headers({ 'set-cookie': 'session=; Max-Age=0' }) }),
  },
  { handler: async () => new Response('ok') },
);

describe('authPlugin', () => {
  it('declares the Better Auth tables as unmanaged when they may share the app database', () => {
    assert.deepEqual(authPlugin().schema, {
      unmanagedTables: ['user', 'session', 'account', 'verification', 'deviceCode'],
    });
    assert.equal(authPlugin({ twoFactor: false }).schema?.unmanagedTables?.length, 5);
    assert.deepEqual(authPlugin({ twoFactor: {} }).schema?.unmanagedTables, [
      'user',
      'session',
      'account',
      'verification',
      'deviceCode',
      'twoFactor',
    ]);
    // The app's data source is the app database, so its tables are declared too.
    const dataSource = { options: { type: 'sqlite', database: ':memory:' } };
    assert.equal(authPlugin({ database: dataSource }).schema?.unmanagedTables?.length, 5);
    // An explicit config names a database of its own: nothing to leave out.
    assert.equal(
      authPlugin({ database: { type: 'sqlite', location: ':memory:' } }).schema,
      undefined,
    );
  });

  it('refuses true for an opt-in plugin instead of guessing what it means', () => {
    assert.throws(() => authPlugin({ twoFactor: true as never }), {
      name: 'TypeError',
      message: 'twoFactor must be an options object or false',
    });
    assert.throws(() => authPlugin({ magicLink: true as never }), {
      name: 'TypeError',
      message: 'magicLink must be an options object or false',
    });
  });

  it('defers Better Auth construction until first use (setup needs no database)', async () => {
    // No `createAuth` override and no database variables: assembly must not
    // build the instance (which would throw on the missing MariaDB env vars), so
    // `jsails build` / static export works without a database. Only a live
    // request or consumer that authenticates a credential forces construction.
    const app = await createTestApp({
      config: { port: 0, extensions: [authPlugin()] },
    });
    await app.close();
  });

  it('provides its authenticator and the auth service to later extensions', async () => {
    const seen: unknown[] = [];
    const consumer = definePlugin({
      name: 'auth-consumer',
      requires: [authenticatorToken, authServiceToken],
      setup({ services, routes }) {
        const service = services.get(authServiceToken);
        const authenticator = services.get(authenticatorToken);
        routes.add({
          methods: ['GET'],
          path: '/whoami',
          access: PROBE,
          handler: ({ actor }) => {
            seen.push(service.getAuth() === auth, authenticator.cookieNames.length);
            return Response.json(
              actor.kind === 'user'
                ? { id: actor.id, credential: actor.credential.id, claims: actor.claims }
                : null,
            );
          },
        });
      },
    });
    const app = await createTestApp({
      config: {
        port: 0,
        extensions: [authPlugin({ createAuth: () => auth }), consumer],
      },
    });

    const response = await app.request('/whoami', { headers: { cookie: SESSION_COOKIE } });
    assert.deepEqual(await response.json(), {
      id: 'u1',
      credential: 'session-1',
      claims: { name: 'Ada', email: 'ada@example.com' },
    });
    assert.deepEqual(seen, [true, 2]);
    assert.equal(await (await app.request('/whoami')).json(), null);

    await app.close();
  });

  it('mounts the login route and forwards the session cookie', async () => {
    const app = await createTestApp({
      config: { port: 0, extensions: [authPlugin({ createAuth: () => auth })] },
    });

    const response = await app.request('/api/login', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: 'a@b.co', password: 'pw' }).toString(),
      redirect: 'manual',
    });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/dashboard');
    assert.equal(response.headers.get('set-cookie'), 'session=abc');

    await app.close();
  });

  it('lets a stale session cookie through where a session starts or ends', async () => {
    const reached: string[] = [];
    let lookups = 0;
    const stale = fakeAuth(
      {
        getSession: async () => {
          lookups += 1;
          return null;
        },
        signOut: async () => {
          reached.push('signOut');
          return {
            headers: new Headers({ 'set-cookie': 'better-auth.session_token=; Max-Age=0' }),
          };
        },
        signInEmail: async () => {
          reached.push('signInEmail');
          return { headers: new Headers({ 'set-cookie': 'better-auth.session_token=fresh' }) };
        },
        signUpEmail: async () => {
          reached.push('signUpEmail');
          return { headers: new Headers() };
        },
      },
      {
        handler: async (request: Request) => {
          reached.push(new URL(request.url).pathname);
          return new Response('ok');
        },
      },
    );
    const app = await createTestApp({
      config: {
        port: 0,
        extensions: [
          authPlugin({ createAuth: () => stale, registration: { enabled: true }, magicLink: {} }),
          definePlugin({
            name: 'probe',
            setup: ({ routes }) =>
              routes.add({
                methods: ['GET'],
                path: '/whoami',
                access: PROBE,
                handler: () => new Response(),
              }),
          }),
        ],
      },
    });
    const cookie = `${SESSION_COOKIE_NAMES[0]}=revoked`;
    const send = (path: string, fields: Record<string, string>) => {
      const init = formInit(fields);
      return app.request(path, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), cookie },
        redirect: 'manual',
      });
    };

    const logout = await send('/api/logout', {});
    assert.equal(logout.status, 303);
    assert.equal(logout.headers.get('location'), '/login');
    assert.match(logout.headers.get('set-cookie') ?? '', /Max-Age=0/);

    const login = await send('/api/login', { email: 'a@b.co', password: 'pw' });
    assert.equal(login.status, 303);
    assert.equal(login.headers.get('set-cookie'), 'better-auth.session_token=fresh');

    const register = await send('/api/register', { name: 'A', email: 'a@b.co', password: 'pw' });
    assert.equal(register.status, 200);
    // The Better Auth twins are surfaces of their own, and read none either.
    const twin = await app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json', cookie },
      body: JSON.stringify({ email: 'a@b.co', password: 'pw' }),
    });
    assert.equal(twin.status, 200);
    // A magic link opened in a browser still holding the old cookie.
    const link = await app.request('/api/auth/magic-link/verify?token=t', { headers: { cookie } });
    assert.equal(link.status, 200);
    assert.deepEqual(reached, [
      'signOut',
      'signInEmail',
      'signUpEmail',
      '/api/auth/sign-in/email',
      '/api/auth/magic-link/verify',
    ]);
    assert.equal(lookups, 0, "core's authenticator reads no session there");

    // The control: a route reading the session refuses the cookie and clears it.
    const refused = await app.request('/whoami', { headers: { cookie } });
    assert.equal(refused.status, 401);
    assert.match(refused.headers.get('set-cookie') ?? '', /Max-Age=0/);
    assert.equal(lookups, 1);

    // The forms keep the cross-site check, though they read no cookie of core's.
    for (const path of [
      '/api/login',
      '/api/logout',
      '/api/register',
      '/api/auth/sign-out',
      '/api/auth/sign-in/email',
    ]) {
      const init = formInit({ email: 'a@b.co', password: 'pw' });
      const foreign = await app.request(path, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string>),
          origin: 'https://evil.example',
          cookie,
        },
      });
      assert.equal(foreign.status, 403, path);
      assert.equal(((await foreign.json()) as { code?: string }).code, 'access.cross_site');
    }
    assert.equal(reached.length, 5);
    await app.close();
  });

  it('releases the auth instance pool exactly once on close', async () => {
    let disposed = 0;
    const disposable = fakeAuth(
      {},
      {
        handler: async () => new Response('ok'),
        dispose: async () => {
          disposed += 1;
        },
      },
    );

    const app = await createTestApp({
      config: { port: 0, extensions: [authPlugin({ createAuth: () => disposable })] },
    });

    // Force deferred construction through a mounted auth route.
    const response = await app.request('/api/auth/session');
    assert.equal(response.status, 200);
    assert.equal(disposed, 0);

    await app.close();
    assert.equal(disposed, 1);

    // A second close is idempotent: `Application.close` is single-shot, and the
    // instance's own dispose guard would also make a re-run a no-op.
    await app.close();
    assert.equal(disposed, 1);
  });

  it('does not throw on close when the auth instance lacks dispose', async () => {
    const app = await createTestApp({
      config: { port: 0, extensions: [authPlugin({ createAuth: () => auth })] },
    });

    // Force deferred construction; the stub has no `dispose`, so the plugin
    // cleanup must skip it rather than throw.
    const response = await app.request('/api/auth/session');
    assert.equal(response.status, 200);

    await app.close();
  });

  it('fails closed at construction when passwordReset is enabled without sendMail', () => {
    assert.throws(() => authPlugin({ passwordReset: { enabled: true } }), {
      name: 'TypeError',
      message: /sendMail/,
    });
  });

  it('fails closed at construction when verification is enabled without sendMail', () => {
    assert.throws(() => authPlugin({ verification: { enabled: true } }), /sendMail/);
  });

  it('accepts reset/verification when a sendMail callback is supplied', () => {
    assert.doesNotThrow(() =>
      authPlugin({
        sendMail: async () => {},
        passwordReset: { enabled: true },
        verification: { enabled: true },
      }),
    );
  });

  it('mounts POST /api/register when registration is enabled', async () => {
    const app = await createTestApp({
      config: {
        port: 0,
        extensions: [
          authPlugin({
            registration: { enabled: true },
            createAuth: () => fakeAuth({ signUpEmail: async () => ({ token: null, user: {} }) }),
          }),
        ],
      },
    });

    const response = await app.request('/api/register', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        name: 'Ada',
        email: 'ada@example.com',
        password: 'pw12345678',
      }).toString(),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok' });
    await app.close();
  });
});

/** A form POST to the test app. */
function formInit(fields: Record<string, string>): RequestInit {
  return {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
    redirect: 'manual',
  };
}

describe('authPlugin hardening', () => {
  it('throttles POST /api/login by default, keyed on the normalized email', async () => {
    let attempts = 0;
    const counting = fakeAuth({
      signInEmail: async () => {
        attempts += 1;
        throw new Error('bad password');
      },
    });
    const app = await createTestApp({
      config: { port: 0, extensions: [authPlugin({ createAuth: () => counting })] },
    });

    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      // Case and whitespace variants of one address share one bucket.
      const email = i % 2 === 0 ? 'Victim@Example.com' : ' victim@example.COM ';
      statuses.push((await app.request('/api/login', formInit({ email, password: 'x' }))).status);
    }
    assert.deepEqual(
      statuses.slice(0, 10),
      Array.from({ length: 10 }, () => 303),
    );
    assert.deepEqual(statuses.slice(10), [429, 429]);
    assert.equal(attempts, 10);
    await app.close();
  });

  it('throttles POST /api/login per client address across many emails', async () => {
    let attempts = 0;
    const counting = fakeAuth({
      signInEmail: async () => {
        attempts += 1;
        throw new Error('bad password');
      },
    });
    const app = await createTestApp({
      config: {
        port: 0,
        server: { trustedProxies: { hops: 1 } },
        extensions: [authPlugin({ createAuth: () => counting })],
      },
    });

    const statuses: number[] = [];
    for (let i = 0; i < 102; i += 1) {
      const email = `spray${i}@example.com`;
      const init = formInit({ email, password: 'x' });
      // A fresh forged left-most entry per attempt must not mint a fresh bucket.
      const headers = {
        ...(init.headers as Record<string, string>),
        'x-forwarded-for': `10.9.${i}.1, 203.0.113.7`,
      };
      statuses.push((await app.request('/api/login', { ...init, headers })).status);
    }
    assert.ok(statuses.slice(0, 100).every((status) => status === 303));
    assert.deepEqual(statuses.slice(100), [429, 429]);
    assert.equal(attempts, 100);
    await app.close();
  });

  it('lets rateLimits replace a group preset', async () => {
    const app = await createTestApp({
      config: {
        port: 0,
        extensions: [
          authPlugin({
            createAuth: () => auth,
            rateLimits: {
              login: [{ name: 'app.login', limit: 3, windowMs: 60_000, by: ['address'] }],
            },
          }),
        ],
      },
    });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const response = await app.request(
        '/api/login',
        formInit({ email: `a${i}@b.co`, password: 'x' }),
      );
      statuses.push(response.status);
    }
    assert.deepEqual(statuses, [303, 303, 303, 429]);
    await app.close();
  });

  it('spends one sign-in budget through the form and its Better Auth twin', async () => {
    let reached = 0;
    const router = fakeAuth(
      {
        signInEmail: async () => {
          throw new Error('bad password');
        },
      },
      {
        handler: async () => {
          reached += 1;
          return new Response('{}', { status: 401 });
        },
      },
    );
    const app = await createTestApp({
      config: {
        port: 0,
        extensions: [
          authPlugin({
            createAuth: () => router,
            rateLimits: {
              login: [
                {
                  name: 'auth.login.identifier',
                  limit: 1,
                  windowMs: 60_000,
                  by: ['address', { field: 'email' }],
                  charge: 'failure',
                },
              ],
            },
          }),
        ],
      },
    });
    const failed = await app.request(
      '/api/login',
      formInit({ email: 'ada@example.com', password: 'x' }),
    );
    assert.equal(failed.status, 303);
    const response = await app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'Ada@Example.com', password: 'x' }),
    });
    assert.equal(response.status, 429);
    assert.equal(reached, 0);
    await app.close();
  });

  it('locks password sign-in for an hour once 50 failures on an email exhaust the default ceiling', async () => {
    const locked: string[] = [];
    let checked = 0;
    // The store's clock is the test's: the app passes its own instant.
    let now = Date.UTC(2026, 0, 1);
    const inner = new MemoryRateLimitStore();
    const store: RateLimitStore = {
      consume: (entries) => inner.consume(entries, now),
      penalize: (entries) => inner.penalize(entries, now),
      reset: (keys) => inner.reset(keys),
    };
    const bus: SignalBus = {
      observe: () => undefined,
      emit: async (event, payload) => {
        if (event === passwordLoginLocked) locked.push((payload as { email: string }).email);
        return [];
      },
    };
    const provided = definePlugin({
      name: 'lock-window',
      setup({ services }) {
        services.provide(signalsToken, bus);
        services.provide(rateLimitStoreToken, store);
      },
    });
    const app = await createTestApp({
      config: {
        port: 0,
        server: { trustedProxies: { hops: 1 } },
        extensions: [
          provided,
          authPlugin({
            createAuth: () =>
              fakeAuth({
                signInEmail: async () => {
                  checked += 1;
                  throw new Error('bad password');
                },
              }),
          }),
        ],
      },
    });
    try {
      let client = 0;
      // A fresh address per attempt: neither address rule is ever near its limit.
      const attempt = async (): Promise<Response> => {
        client += 1;
        const init = formInit({ email: 'victim@example.com', password: 'x' });
        return app.request('/api/login', {
          ...init,
          headers: {
            ...(init.headers as Record<string, string>),
            'x-forwarded-for': `198.51.100.${String(client)}`,
          },
        });
      };
      const HOUR_MS = 60 * 60_000;
      for (let index = 0; index < 50; index += 1) assert.equal((await attempt()).status, 303);
      assert.deepEqual(locked, ['victim@example.com']);

      // One refill interval (an hour / 50) frees a unit of the count, never the lock.
      for (const after of [0, HOUR_MS / 50 + 1, HOUR_MS / 2, HOUR_MS - 1]) {
        now = Date.UTC(2026, 0, 1) + after;
        const refused = await attempt();
        assert.equal(refused.status, 429, `at +${String(after)} ms`);
        assert.equal(
          refused.headers.get('retry-after'),
          String(Math.ceil((HOUR_MS - after) / 1000)),
        );
      }
      assert.equal(checked, 50, 'no password is checked while the lock holds');
      assert.deepEqual(locked, ['victim@example.com'], 'raised once per lock');

      now = Date.UTC(2026, 0, 1) + HOUR_MS;
      for (let index = 0; index < 50; index += 1) assert.equal((await attempt()).status, 303);
      assert.equal((await attempt()).status, 429);
      assert.deepEqual(locked, ['victim@example.com', 'victim@example.com']);
    } finally {
      await app.close();
    }
  });

  it('raises passwordLoginLocked when failures on one email exhaust the ceiling', async () => {
    const locked: string[] = [];
    const counting = fakeAuth({
      signInEmail: async () => {
        throw new Error('bad password');
      },
    });
    const bus: SignalBus = {
      observe: () => undefined,
      emit: async (event, payload) => {
        if (event === passwordLoginLocked) locked.push((payload as { email: string }).email);
        return [];
      },
    };
    const signals = definePlugin({
      name: 'lock-signals',
      setup({ services }) {
        services.provide(signalsToken, bus);
      },
    });
    const app = await createTestApp({
      config: {
        port: 0,
        extensions: [
          signals,
          authPlugin({
            createAuth: () => counting,
            rateLimits: {
              login: [
                {
                  name: 'auth.login.email',
                  limit: 2,
                  windowMs: 60_000,
                  by: [{ field: 'email' }],
                  charge: 'failure',
                  lockout: true,
                },
              ],
            },
          }),
        ],
      },
    });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const email = i === 1 ? ' VICTIM@example.com' : 'victim@example.com';
      statuses.push((await app.request('/api/login', formInit({ email, password: 'x' }))).status);
    }
    assert.deepEqual(statuses, [303, 303, 429]);
    assert.deepEqual(locked, ['victim@example.com']);
    await app.close();
  });

  it('never lets a bearer token reach the Better Auth router', async () => {
    const seen: (string | null)[] = [];
    const router = fakeAuth(
      {},
      {
        handler: async (request: Request) => {
          seen.push(request.headers.get('authorization'));
          return new Response('ok');
        },
      },
    );
    const app = await createTestApp({
      config: { port: 0, extensions: [authPlugin({ createAuth: () => router })] },
    });

    const response = await app.request('/api/auth/revoke-other-sessions', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        authorization: 'Bearer leaked-api-token',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(response.status, 200);
    assert.deepEqual(seen, [null]);
    await app.close();
  });

  it('approves a device code only with the browser session, never a bearer token', async () => {
    const forwarded: (string | null)[] = [];
    const device = fakeAuth({
      getSession: async ({ headers }: { headers: Headers }) =>
        headers.get('cookie') === SESSION_COOKIE
          ? {
              session: { id: 'session-1', createdAt: CREATED, expiresAt: EXPIRY },
              user: { id: 'u1', name: 'Ada', email: 'ada@example.com' },
            }
          : null,
      deviceApprove: async (input: { headers: Headers }) => {
        forwarded.push(new Headers(input.headers).get('authorization'));
        return { success: true };
      },
    });
    const app = await createTestApp({
      config: { port: 0, extensions: [authPlugin({ createAuth: () => device })] },
    });
    const init = formInit({ user_code: 'ABCD', action: 'approve' });
    const headers = init.headers as Record<string, string>;
    const response = await app.request('/api/device/approve', {
      ...init,
      headers: { ...headers, cookie: SESSION_COOKIE },
    });
    assert.equal(response.status, 303);
    assert.deepEqual(forwarded, [null]);

    // A bearer token is no browser session: the cookie-only route refuses it
    // 401 before the handler runs, alone or beside the cookie.
    const refusals: readonly Record<string, string>[] = [
      { authorization: 'Bearer t' },
      { authorization: 'Bearer t', cookie: SESSION_COOKIE },
    ];
    for (const credentials of refusals) {
      const refused = await app.request('/api/device/approve', {
        ...init,
        headers: { ...headers, ...credentials },
      });
      assert.equal(refused.status, 401);
    }
    assert.deepEqual(forwarded, [null]);
    await app.close();
  });

  it("refuses a cross-site post to the Better Auth router but not the CLI's device calls", async () => {
    let signIns = 0;
    const router = fakeAuth(
      {},
      {
        handler: async (request: Request) => {
          if (new URL(request.url).pathname.endsWith('/sign-in/email')) signIns += 1;
          return Response.json({ ok: true });
        },
      },
    );
    const app = await createTestApp({
      config: { port: 0, extensions: [authPlugin({ createAuth: () => router })] },
    });
    const json = { 'content-type': 'application/json' };
    const crossSite = await app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { ...json, origin: 'https://evil.example' },
      body: JSON.stringify({ email: 'a@b.co', password: 'x' }),
    });
    assert.equal(crossSite.status, 403);
    assert.equal(((await crossSite.json()) as { code?: string }).code, 'access.cross_site');
    assert.equal(signIns, 0);

    // The device flow's calls send no Origin and read no core credential.
    for (const path of ['/api/auth/device/code', '/api/auth/device/token']) {
      const response = await app.request(path, { method: 'POST', headers: json, body: '{}' });
      assert.equal(response.status, 200, path);
    }
    await app.close();
  });

  it('looks the session up once per request, however many stages read the actor', async () => {
    let lookups = 0;
    const counting = fakeAuth({
      getSession: async () => {
        lookups += 1;
        return {
          session: { id: 'session-1', createdAt: CREATED, expiresAt: EXPIRY },
          user: { id: 'u1', name: 'Ada', email: 'ada@example.com' },
        };
      },
    });
    const consumer = definePlugin({
      name: 'double-consumer',
      setup({ routes }) {
        routes.add({
          methods: ['GET'],
          path: '/twice',
          access: ({ actor }) => actor.kind === 'user',
          middleware: [
            async ({ actor }, next) =>
              actor.kind === 'user' ? next() : new Response(null, { status: 500 }),
          ],
          handler: ({ actor }) => new Response(actor.kind),
        });
      },
    });
    const app = await createTestApp({
      config: { port: 0, extensions: [authPlugin({ createAuth: () => counting }), consumer] },
    });
    const response = await app.request('/twice', { headers: { cookie: SESSION_COOKIE } });
    assert.equal(await response.text(), 'user');
    assert.equal(lookups, 1);
    await app.close();
  });

  it('refuses an injected instance whose sign-up is open while registration is off', async () => {
    /** The error code `getAuth()` throws for an injected instance, or `ok`. */
    async function probe(injected: ReturnType<typeof fakeAuth>): Promise<string> {
      let outcome = 'ok';
      const consumer = definePlugin({
        name: 'auth-probe',
        requires: [authServiceToken],
        setup({ services, routes }) {
          const service = services.get(authServiceToken);
          routes.add({
            methods: ['GET'],
            path: '/probe',
            access: PROBE,
            handler: () => {
              try {
                service.getAuth();
              } catch (error) {
                outcome = error instanceof AuthInstanceError ? error.code : 'other';
              }
              return new Response('done');
            },
          });
        },
      });
      const app = await createTestApp({
        config: { port: 0, extensions: [authPlugin({ createAuth: () => injected }), consumer] },
      });
      await app.request('/probe');
      await app.close();
      return outcome;
    }

    const refuseCreation = {
      user: {
        create: {
          before: async () => {
            throw new Error('registration is closed');
          },
        },
      },
    };
    const open = fakeAuth(
      {},
      { options: { emailAndPassword: { enabled: true }, databaseHooks: refuseCreation } },
    );
    assert.equal(await probe(open), 'unsafe_instance');

    const locked = fakeAuth(
      {},
      {
        options: {
          emailAndPassword: {
            enabled: true,
            disableSignUp: true,
            revokeSessionsOnPasswordReset: true,
          },
          databaseHooks: refuseCreation,
        },
      },
    );
    assert.equal(await probe(locked), 'ok');

    // Sign-up is off, but magic links (or social providers) would create the
    // account on first sign-in: without a creation hook the instance is open.
    const magicLinkOpen = fakeAuth(
      {},
      {
        options: {
          emailAndPassword: {
            enabled: true,
            disableSignUp: true,
            revokeSessionsOnPasswordReset: true,
          },
          plugins: [{ id: 'magic-link' }],
        },
      },
    );
    assert.equal(await probe(magicLinkOpen), 'unsafe_instance');
  });

  it('builds its instance on the configured database instead of the environment', async () => {
    const previous = process.env.DATABASE_TYPE;
    // An environment no dialect serves proves the explicit option decides.
    process.env.DATABASE_TYPE = 'oracle';
    try {
      let database: unknown;
      const consumer = definePlugin({
        name: 'auth-database-probe',
        requires: [authServiceToken],
        setup({ services, routes }) {
          const service = services.get(authServiceToken);
          routes.add({
            methods: ['GET'],
            path: '/probe',
            access: PROBE,
            handler: () => {
              database = service.getAuth().options.database;
              return new Response('done');
            },
          });
        },
      });
      const app = await createTestApp({
        config: {
          port: 0,
          extensions: [
            authPlugin({ secret: SECRET, database: { type: 'sqlite', location: ':memory:' } }),
            consumer,
          ],
        },
      });
      assert.equal((await app.request('/probe')).status, 200);
      assert.ok(database instanceof DatabaseSync);
      await app.close();
      // The plugin's shutdown released the SQLite handle.
      assert.equal(database.isOpen, false);
    } finally {
      if (previous === undefined) delete process.env.DATABASE_TYPE;
      else process.env.DATABASE_TYPE = previous;
    }
  });
});

/** A Better Auth stub whose router records every request it is handed. */
function recordingRouter(respond: (request: Request) => Response = () => new Response('{}')) {
  const seen: Request[] = [];
  const auth = fakeAuth(
    {},
    {
      handler: async (request: Request) => {
        seen.push(request);
        return respond(request);
      },
    },
  );
  return { auth, seen };
}

describe('authPlugin Better Auth router', () => {
  it('charges every credential endpoint whatever its body, and hides its other spellings', async () => {
    const { auth: router, seen } = recordingRouter(() => new Response('{}', { status: 401 }));
    const one = (name: string): readonly RateLimitRule[] => [
      { name, limit: 1, windowMs: 60_000, by: ['address'] },
    ];
    const app = await createTestApp({
      config: {
        port: 0,
        extensions: [
          authPlugin({
            createAuth: () => router,
            twoFactor: {},
            magicLink: {},
            rateLimits: {
              login: one('t.login'),
              'password-reset-confirm': one('t.confirm'),
              'two-factor': one('t.two-factor'),
              'magic-link-verify': one('t.verify'),
              'session-password': one('t.session-password'),
            },
          }),
        ],
      },
    });
    const post = (path: string, type: string, body: string) =>
      app.request(`/api/auth${path}`, {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': type },
        body,
      });

    // Better Auth is handed the JSON the limiter parsed, whatever the type said.
    const crafted = await post(
      '/sign-in/email',
      'application/json; boundary=multipart/form-data',
      JSON.stringify({ email: 'Ada@Example.com', password: 'x' }),
    );
    assert.equal(crafted.status, 401);
    assert.equal(seen[0]?.headers.get('content-type'), 'application/json');
    assert.deepEqual(await seen[0]?.json(), { email: 'Ada@Example.com', password: 'x' });
    assert.equal((await post('/sign-in/email', 'text/plain', 'garbage')).status, 429);
    assert.equal((await post('/reset-password', 'application/json', '{"token":"t"}')).status, 401);
    assert.equal((await post('/reset-password', 'application/json', '{"token":"t"}')).status, 429);
    assert.equal((await post('/two-factor/verify-totp', 'application/json', '{}')).status, 401);
    assert.equal(
      (await post('/two-factor/verify-backup-code', 'application/json', '{"code":"1"}')).status,
      429,
    );
    assert.equal((await app.request('/api/auth/magic-link/verify?token=t')).status, 401);
    assert.equal((await app.request('/api/auth/magic-link/verify?token=t')).status, 429);
    assert.equal((await post('/verify-password', 'application/json', '{}')).status, 401);
    for (const path of ['/change-password', '/delete-user', '/two-factor/enable']) {
      assert.equal((await post(path, 'application/json', '{"password":"x"}')).status, 429, path);
    }
    // A spelling of a credential path the route table did not match never
    // reaches Better Auth through the catch-all.
    for (const path of ['/sign-in/email/', '//sign-in/email', '/Sign-In/Email']) {
      assert.equal((await post(path, 'application/json', '{}')).status, 404, path);
    }
    // An escaped spelling the route table decodes reaches the surface itself.
    assert.equal((await post('/sign-in/%65mail', 'application/json', '{}')).status, 429);
    assert.equal(seen.length, 5);
    await app.close();
  });

  it('counts current-password failures per user over every address, and refuses a stale cookie', async () => {
    let checks = 0;
    const router = fakeAuth(
      {
        getSession: async ({ headers }: { headers: Headers }) => {
          const id = /session_token=(\w+)/.exec(headers.get('cookie') ?? '')?.[1] ?? '';
          return id === 'revoked'
            ? null
            : {
                session: { id, createdAt: CREATED, expiresAt: EXPIRY },
                user: { id, name: 'Ada', email: 'ada@example.com' },
              };
        },
      },
      {
        handler: async () => {
          checks += 1;
          return new Response('{}', { status: 400 });
        },
      },
    );
    const app = await createTestApp({
      config: {
        port: 0,
        server: { trustedProxies: { hops: 1 } },
        extensions: [authPlugin({ createAuth: () => router })],
      },
    });
    let client = 0;
    // A stolen cookie used from a fresh address each time.
    const guess = async (path: string, session: string): Promise<number> => {
      client += 1;
      const response = await app.request(`/api/auth${path}`, {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          'content-type': 'application/json',
          cookie: `${SESSION_COOKIE_NAMES[0]}=${session}`,
          'x-forwarded-for': `198.51.100.${String(client)}`,
        },
        body: JSON.stringify({ password: 'guess' }),
      });
      return response.status;
    };
    for (let index = 0; index < 10; index += 1) {
      assert.equal(
        await guess(index % 2 === 0 ? '/verify-password' : '/change-password', 'ada'),
        400,
      );
    }
    assert.equal(await guess('/verify-password', 'ada'), 429);
    assert.equal(checks, 10);
    assert.equal(await guess('/verify-password', 'grace'), 400, 'another user has its own budget');
    assert.equal(await guess('/verify-password', 'revoked'), 401);
    assert.equal(checks, 11, 'a stale cookie reaches no password check');
    await app.close();
  });

  it('limits two-factor attempts per client address with the default preset', async () => {
    const { auth: router, seen } = recordingRouter();
    const app = await createTestApp({
      config: {
        port: 0,
        server: { trustedProxies: { hops: 1 } },
        extensions: [authPlugin({ createAuth: () => router, twoFactor: {} })],
      },
    });
    const statuses: number[] = [];
    for (let i = 0; i < 32; i += 1) {
      const response = await app.request('/api/auth/two-factor/verify-totp', {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.8',
        },
        body: '{"code":"000000"}',
      });
      statuses.push(response.status);
    }
    assert.ok(statuses.slice(0, 30).every((status) => status === 200));
    assert.deepEqual(statuses.slice(30), [429, 429]);
    assert.equal(seen.length, 30);
    await app.close();
  });

  it("never forgets two-factor failures on another sign-in's success or a code sent again", async () => {
    const guesses: string[] = [];
    const router = fakeAuth(
      {},
      {
        handler: async (request: Request) => {
          if (new URL(request.url).pathname.endsWith('/send-otp')) return new Response('{}');
          const { code } = (await request.json()) as { code: string };
          if (code === 'wrong') guesses.push(code);
          return new Response('{}', { status: code === 'mine' ? 200 : 401 });
        },
      },
    );
    const app = await createTestApp({
      config: {
        port: 0,
        server: { trustedProxies: { hops: 1 } },
        extensions: [authPlugin({ createAuth: () => router, twoFactor: {} })],
      },
    });
    const post = (path: string, code: string) =>
      app.request(`/api/auth/two-factor/${path}`, {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.8',
        },
        body: JSON.stringify({ code }),
      });
    for (let index = 0; index < 8; index += 1) await post('verify-totp', 'wrong');
    assert.equal((await post('verify-totp', 'mine')).status, 200);
    assert.equal((await post('send-otp', 'none')).status, 200);
    for (let index = 0; index < 8; index += 1) await post('verify-totp', 'wrong');
    // The preset's ten failures, whatever succeeded between them.
    assert.equal(guesses.length, 10);
    await app.close();
  });

  it('hands Better Auth the resolved client address, never a client-supplied one', async () => {
    const { auth: router, seen } = recordingRouter();
    const app = await createTestApp({
      config: {
        port: 0,
        server: { trustedProxies: { hops: 1 } },
        extensions: [authPlugin({ createAuth: () => router })],
      },
    });
    await app.request('/api/auth/get-session', {
      headers: {
        'x-forwarded-for': '6.6.6.6, 198.51.100.4',
        forwarded: 'for=6.6.6.6',
        'x-real-ip': '6.6.6.6',
      },
    });
    await app.request('/api/auth/get-session');
    // Better Auth reads X-Forwarded-For; core left exactly the resolved client there.
    assert.equal(seen[0]?.headers.get('x-forwarded-for'), '198.51.100.4');
    assert.equal(seen[0]?.headers.get('forwarded'), null);
    assert.equal(seen[0]?.headers.get('x-real-ip'), null);
    // No forwarded entry and no socket (an in-process request): no address at all.
    assert.equal(seen[1]?.headers.get('x-forwarded-for'), null);
    await app.close();
  });

  it("never lets a client-written X-Forwarded-For reach Better Auth with trustedProxies 'none'", async () => {
    const { auth: router, seen } = recordingRouter();
    const app = await createTestApp({
      config: { port: 0, extensions: [authPlugin({ createAuth: () => router })] },
    });
    await app.request('/api/auth/get-session', { headers: { 'x-forwarded-for': '6.6.6.6' } });
    assert.equal(seen[0]?.headers.get('x-forwarded-for'), null);
    await app.close();
  });

  it('answers 404 for the endpoints that list or revoke sessions by token', async () => {
    const { auth: router, seen } = recordingRouter();
    const app = await createTestApp({
      config: { port: 0, extensions: [authPlugin({ createAuth: () => router })] },
    });
    for (const [method, path] of [
      ['GET', '/list-sessions'],
      ['GET', '/list-sessions/'],
      ['GET', '/multi-session/list-device-sessions'],
      ['POST', '/revoke-session'],
      ['POST', '/multi-session/revoke'],
    ] as const) {
      const response = await app.request(`/api/auth${path}`, {
        method,
        ...(method === 'POST'
          ? {
              headers: { origin: ORIGIN, 'content-type': 'application/json' },
              body: '{"token":"t"}',
            }
          : {}),
      });
      assert.equal(response.status, 404, path);
    }
    assert.equal(seen.length, 0);
    await app.close();
  });

  it('strips the session token from router responses page script can read', async () => {
    const { auth: router } = recordingRouter((request) => {
      const path = new URL(request.url).pathname;
      const headers = new Headers({
        'content-type': 'application/json',
        'set-auth-token': 'raw-session-token',
        'access-control-expose-headers': 'set-auth-token, x-other',
      });
      headers.append('set-cookie', 'a=1; HttpOnly');
      headers.append('set-cookie', 'b=2; HttpOnly');
      if (path.endsWith('/get-session')) {
        return Response.json(
          { session: { id: 's1', token: 'raw-session-token' }, user: { id: 'u1' } },
          { headers },
        );
      }
      if (path.endsWith('/device/token')) {
        return Response.json({ access_token: 'cli-token', token_type: 'Bearer' });
      }
      return Response.json(
        { redirect: false, token: 'raw-session-token', user: { id: 'u1' } },
        {
          headers,
        },
      );
    });
    const app = await createTestApp({
      config: {
        port: 0,
        extensions: [authPlugin({ createAuth: () => router })],
      },
    });

    const signIn = await app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.co', password: 'x' }),
    });
    assert.deepEqual(await signIn.json(), { redirect: false, user: { id: 'u1' } });
    assert.equal(signIn.headers.get('set-auth-token'), null);
    assert.equal(signIn.headers.get('access-control-expose-headers'), 'x-other');
    assert.deepEqual(signIn.headers.getSetCookie(), ['a=1; HttpOnly', 'b=2; HttpOnly']);

    const session = await app.request('/api/auth/get-session');
    assert.deepEqual(await session.json(), { session: { id: 's1' }, user: { id: 'u1' } });

    // The device flow's token is the CLI's to receive.
    const device = await app.request('/api/auth/device/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.deepEqual(await device.json(), { access_token: 'cli-token', token_type: 'Bearer' });
    await app.close();
  });

  it('wires verification mail at construction and refuses an injected instance without it', async () => {
    let wired: unknown;
    let refused = 'ok';
    const probe = () =>
      definePlugin({
        name: 'verification-probe',
        requires: [authServiceToken],
        setup({ services, routes }) {
          const service = services.get(authServiceToken);
          routes.add({
            methods: ['GET'],
            path: '/probe',
            access: PROBE,
            handler: () => {
              try {
                wired = service.getAuth().options.emailVerification?.sendVerificationEmail;
              } catch (error) {
                refused = error instanceof AuthInstanceError ? error.code : 'other';
              }
              return new Response('done');
            },
          });
        },
      });
    const built = await createTestApp({
      config: {
        port: 0,
        extensions: [
          authPlugin({
            secret: SECRET,
            database: { type: 'sqlite', location: ':memory:' },
            sendMail: async () => {},
            verification: { enabled: true },
          }),
          probe(),
        ],
      },
    });
    await built.request('/probe');
    await built.close();
    assert.equal(typeof wired, 'function');

    const injected = await createTestApp({
      config: {
        port: 0,
        extensions: [
          authPlugin({
            createAuth: () => fakeAuth({}, { options: {} }),
            sendMail: async () => {},
            verification: { enabled: true },
          }),
          probe(),
        ],
      },
    });
    await injected.request('/probe');
    await injected.close();
    assert.equal(refused, 'unsafe_instance');
  });

  it('leaves no floating promise behind when the instance context rejects', async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onRejection);
    try {
      const failing = fakeAuth(
        {},
        {
          options: {
            emailVerification: { sendVerificationEmail: async () => {} },
            databaseHooks: { user: { create: { before: async () => false } } },
          },
          handler: async () => new Response('{}'),
        },
      );
      // A getter, so the rejected context exists only if something reads it.
      Object.defineProperty(failing, '$context', {
        get: () => Promise.reject(new Error('database unreachable')),
      });
      const app = await createTestApp({
        config: {
          port: 0,
          extensions: [
            authPlugin({
              createAuth: () => failing,
              sendMail: async () => {},
              verification: { enabled: true },
            }),
          ],
        },
      });
      await app.request('/api/auth/ok');
      await new Promise((resolve) => setImmediate(resolve));
      await app.close();
      assert.deepEqual(rejections, []);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});
