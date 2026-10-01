/**
 * The rate limiter: the in-process store held to the store conformance cases
 * (the concurrent-consume property among them) and to its eviction order,
 * the rule declaration and its key derivation, and the stages of an assembled
 * app — the address rule before the claim, the identity rules and the
 * anonymous-write baseline after the cross-site check, the field rules after
 * the gate — with the failure-charged rules a route reports the outcome of,
 * the 429 they answer, and the in-process fallback a failing store degrades to.
 */

import assert from 'node:assert/strict';
import { describe, it, test } from 'node:test';

import { publicAccess } from '../../src/api/access-ref.js';
import { defineApi } from '../../src/api/route-definition.js';
import { RouteErrors } from '../../src/server/route-meta.js';
import { createApp, type AppOptions } from '../../src/server/app.js';
import type { HttpRoutes } from '../../src/server/http-routes.js';
import { MemoryRateLimitStore } from '../../src/security/rate-limit-memory-store.js';
import {
  ANONYMOUS_WRITE_RULE,
  RateLimitErrors,
  checkRateLimitRules,
  stageOf,
  type RateLimitEntry,
  type RateLimitRule,
  type RateLimitStore,
} from '../../src/security/rate-limit.js';
import { rateLimitOutcome } from '../../src/security/rate-limit-outcome.js';
import {
  createRateLimitRuntime,
  rateLimitKey,
  type RateLimitWarning,
} from '../../src/security/rate-limit-stages.js';
import { TokenBucket } from '../../src/security/rate-limit-token-bucket.js';
import { surfacesOf } from '../../src/security/surfaces.js';
import { createTestAuthenticator, createTestUser } from '../../src/testing/fixtures.js';
import { rateLimitStoreConformance } from '../../src/testing/rate-limit-conformance.js';
import { appRoutes, TEST_ORIGIN } from '../fixtures/app.js';

const EMPTY_MANIFEST = { entries: [], byRoute: new Map(), notFound: [] } as const;

for (const entry of rateLimitStoreConformance(async () => ({
  store: new MemoryRateLimitStore(),
  close: async () => undefined,
}))) {
  test(`MemoryRateLimitStore conformance: ${entry.name}`, () => entry.run());
}

const entry = (key: string, limit = 3, windowMs = 60_000): RateLimitEntry => ({
  key,
  limit,
  windowMs,
  cost: 1,
});

describe('MemoryRateLimitStore eviction', () => {
  it('keeps an exhausted key however many fresh keys flood it (the eviction-reset audit)', async () => {
    const full: string[] = [];
    const store = new MemoryRateLimitStore({ maxKeys: 50, onFull: () => full.push('full') });
    const victim = entry('victim', 3);
    for (let index = 0; index < 3; index += 1) await store.consume([victim], 0);
    assert.equal((await store.consume([victim], 0)).allowed, false);
    for (let index = 0; index < 5_000; index += 1) {
      await store.consume([entry(`flood:${String(index)}`, 3)], 0);
    }
    assert.equal(store.size, 50);
    assert.equal((await store.consume([victim], 0)).allowed, false, 'the flood reset the limit');
    assert.ok(full.length > 0, 'evicting keys that still owe time is reported');
  });

  it('evicts expired keys before keys that still owe time, without reporting it', async () => {
    let full = 0;
    const store = new MemoryRateLimitStore({ maxKeys: 2, onFull: () => (full += 1) });
    await store.consume([entry('old', 1, 1000)], 0);
    await store.consume([entry('owing', 1, 60_000)], 0);
    await store.consume([entry('new', 1, 60_000)], 5_000);
    assert.equal(full, 0);
    assert.equal((await store.consume([entry('owing', 1, 60_000)], 5_000)).allowed, false);
  });

  it('creates no key for a denied or checked entry', async () => {
    const store = new MemoryRateLimitStore();
    const tight = entry('tight', 1);
    await store.consume([tight], 0);
    await store.consume([tight, entry('denied-with-it')], 0);
    await store.consume([{ ...entry('checked'), check: true }], 0);
    assert.equal(store.size, 1);
  });
});

describe('rate-limit rules', () => {
  const rule = (overrides: Partial<RateLimitRule> = {}): RateLimitRule => ({
    name: 'r',
    limit: 1,
    windowMs: 1000,
    by: ['address'],
    ...overrides,
  });
  const problemOf = (value: unknown, body?: { kind: 'json'; maxBytes: number }): unknown => {
    try {
      checkRateLimitRules(value, { body, fields: true });
    } catch (error) {
      assert.ok(RateLimitErrors.is(error, 'invalid_rule'));
      return (error as { context: { problem: string } }).context.problem;
    }
    return undefined;
  };

  it('names the first problem of a malformed declaration, value-free', () => {
    assert.equal(problemOf('nope'), 'invalid_rules');
    assert.equal(problemOf([rule({ name: 'Upper' })]), 'invalid_name');
    assert.equal(problemOf([rule({ name: ANONYMOUS_WRITE_RULE })]), 'reserved_name');
    assert.equal(problemOf([rule(), rule()]), 'duplicate_name');
    assert.equal(problemOf([rule({ limit: 0 })]), 'invalid_limit');
    assert.equal(problemOf([rule({ windowMs: 1.5 })]), 'invalid_window');
    assert.equal(problemOf([rule({ by: [] })]), 'invalid_parts');
    assert.equal(problemOf([rule({ resetOnSuccess: true })]), 'invalid_charge');
    assert.equal(problemOf([rule({ lockout: true })]), 'invalid_charge');
    assert.equal(
      problemOf([rule({ charge: 'failure', resetOnSuccess: true, lockout: true })]),
      'invalid_charge',
    );
    assert.equal(
      problemOf([rule({ replacesBaseline: true, by: [{ literal: 'all' }] })]),
      'invalid_baseline',
    );
    assert.equal(
      problemOf([rule({ replacesBaseline: true, by: ['address', 'actor'] })]),
      'invalid_baseline',
    );
    assert.equal(problemOf([rule({ by: [{ field: 'email' }] })]), 'field_without_body');
    assert.equal(
      problemOf([rule({ by: [{ field: 'email' }] })], { kind: 'json', maxBytes: 2 * 1024 * 1024 }),
      'field_without_body',
    );
    assert.equal(
      problemOf([rule({ by: [{ field: 'email' }] })], { kind: 'json', maxBytes: 1024 }),
      undefined,
    );
  });

  it('places each rule in the stage its parts need', () => {
    assert.equal(stageOf(rule({ by: ['address', { literal: 'x' }] })), 'address');
    assert.equal(stageOf(rule({ by: ['actor'] })), 'identity');
    assert.equal(stageOf(rule({ by: ['tenant', 'address'] })), 'identity');
    assert.equal(stageOf(rule({ applies: 'anonymous' })), 'identity');
    assert.equal(stageOf(rule({ by: ['actor', { field: 'email' }] })), 'body');
  });

  it('derives a fixed-length key that names the rule and window, never the raw values', () => {
    const key = rateLimitKey(rule({ name: 'login', windowMs: 900_000 }), ['203.0.113.9']);
    assert.match(key, /^rl:login:900000:[A-Za-z0-9_-]{43}$/);
    assert.equal(key.includes('203.0.113.9'), false);
    // Length prefixes keep part boundaries: ['ab', 'c'] and ['a', 'bc'] differ.
    assert.notEqual(rateLimitKey(rule(), ['ab', 'c']), rateLimitKey(rule(), ['a', 'bc']));
  });
});

describe('TokenBucket', () => {
  it('admits a burst of its capacity, then refills at its rate up to the capacity', () => {
    let now = 0;
    const bucket = new TokenBucket({ capacity: 3, refillPerSecond: 2, now: () => now });
    assert.deepEqual(
      [bucket.take(), bucket.take(), bucket.take(), bucket.take()],
      [true, true, true, false],
    );
    now = 500;
    assert.equal(bucket.take(), true);
    assert.equal(bucket.take(), false);
    now = 60_000;
    assert.equal(bucket.tokens, 3);
    assert.equal(bucket.take(4), false, 'a refused take spends nothing');
    assert.equal(bucket.tokens, 3);
  });
});

/** A store that records every key it is asked about, by operation, over a memory store. */
function spyStore(inner: RateLimitStore = new MemoryRateLimitStore()) {
  const calls: { readonly op: string; readonly keys: readonly string[] }[] = [];
  const store: RateLimitStore = {
    consume: (entries, now) => {
      calls.push({ op: 'consume', keys: entries.map((item) => item.key) });
      return inner.consume(entries, now);
    },
    penalize: (entries, now) => {
      calls.push({ op: 'penalize', keys: entries.map((item) => item.key) });
      return inner.penalize(entries, now);
    },
    reset: (keys) => {
      calls.push({ op: 'reset', keys });
      return inner.reset(keys);
    },
  };
  /** Every key of rule `name` any call named. */
  const keysOf = (name: string): string[] =>
    calls.flatMap((call) => call.keys.filter((key) => key.startsWith(`rl:${name}:`)));
  return { store, calls, keysOf };
}

/** A caller is signed in by the cookie `sid`, as the user it names; `sid=bad` is rejected. */
const BY_COOKIE = createTestAuthenticator({
  cookieNames: ['sid'],
  headerNames: [],
  authenticate: (carrier) => {
    const id = carrier.cookies.get('sid') ?? '';
    return id === 'bad'
      ? { rejected: 'invalid', credential: 'cookie' }
      : { actor: createTestUser({ id: `u-${id}` }) };
  },
});

async function limitedApp(
  register: (routes: HttpRoutes) => void,
  options: Partial<AppOptions> = {},
): Promise<{ readonly fetch: (path: string, init?: RequestInit) => Promise<Response> }> {
  const app = await createApp({
    manifest: EMPTY_MANIFEST,
    contributions: appRoutes(register),
    authenticator: BY_COOKIE,
    ...options,
  });
  return { fetch: async (path, init) => app.fetch(new Request(`${TEST_ORIGIN}${path}`, init)) };
}

const post = (body: Record<string, string>, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST',
  headers: { origin: TEST_ORIGIN, 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

/** A sign-in route: an address rule, an identifier failure rule; `ok` is the right password. */
function signInRoute(routes: HttpRoutes, address = 100, identifier = 2): void {
  routes.add({
    methods: ['POST'],
    path: '/sign-in',
    access: publicAccess('test sign-in'),
    body: { kind: 'json', maxBytes: 1024 },
    rateLimit: [
      { name: 'login.address', limit: address, windowMs: 60_000, by: ['address'] },
      {
        name: 'login.identifier',
        limit: identifier,
        windowMs: 60_000,
        by: ['address', { field: 'email' }],
        charge: 'failure',
        resetOnSuccess: true,
      },
    ],
    async handler(context) {
      const body = await context.body.json({
        validate: (input: unknown) => input as { email: string; password: string },
      });
      const outcome = rateLimitOutcome(context);
      if (body.password === 'ok') {
        await outcome.succeeded();
        return new Response('in');
      }
      await outcome.failed();
      return new Response('wrong', { status: 401 });
    },
  });
}

describe('rate limits of an assembled app', () => {
  it('denies on the address rule before the claim and creates no identifier key', async () => {
    const spy = spyStore();
    const app = await limitedApp((routes) => signInRoute(routes, 1), {
      rateLimit: { store: spy.store },
    });
    assert.equal((await app.fetch('/sign-in', post({ email: 'a@x', password: 'no' }))).status, 401);
    spy.calls.length = 0;
    const denied = await app.fetch('/sign-in', post({ email: 'b@x', password: 'no' }));
    assert.equal(denied.status, 429);
    assert.equal(denied.headers.get('ratelimit-policy'), '"login.address";q=1;w=60');
    assert.equal(denied.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(spy.keysOf('login.identifier'), []);
    assert.deepEqual(spy.keysOf(ANONYMOUS_WRITE_RULE), []);
  });

  it("forgets a caller's failures on success and never touches another account's", async () => {
    const app = await limitedApp((routes) => signInRoute(routes));
    const attempt = (email: string, password: string) =>
      app.fetch('/sign-in', post({ email, password }));
    assert.equal((await attempt('ada@x', 'no')).status, 401);
    assert.equal((await attempt('grace@x', 'no')).status, 401);
    assert.equal((await attempt('ada@x', 'ok')).status, 200);
    assert.equal((await attempt('ada@x', 'no')).status, 401);
    assert.equal((await attempt('ada@x', 'no')).status, 401);
    assert.equal((await attempt('ada@x', 'no')).status, 429);
    assert.equal((await attempt('grace@x', 'no')).status, 401);
    assert.equal((await attempt(' GRACE@x', 'ok')).status, 429, 'normalised to one identifier');
  });

  it('charges an unreadable body under the empty identifier', async () => {
    const app = await limitedApp((routes) => {
      routes.add({
        methods: ['POST'],
        path: '/sign-in',
        access: publicAccess('test sign-in'),
        body: { kind: 'json', maxBytes: 1024 },
        rateLimit: [{ name: 'per-email', limit: 1, windowMs: 60_000, by: [{ field: 'email' }] }],
        handler: () => new Response('ok'),
      });
    });
    const crafted = (): RequestInit => ({
      method: 'POST',
      headers: { origin: TEST_ORIGIN, 'content-type': 'text/plain' },
      body: 'garbage',
    });
    assert.notEqual((await app.fetch('/sign-in', crafted())).status, 429);
    assert.equal((await app.fetch('/sign-in', crafted())).status, 429);
  });

  it('charges the anonymous-write baseline to anonymous writes only, after the cross-site check', async () => {
    const spy = spyStore();
    const app = await limitedApp(
      (routes) => {
        routes.add({
          methods: ['GET', 'POST'],
          path: '/notes',
          access: publicAccess('test notes'),
          handler: () => new Response('ok'),
        });
      },
      { rateLimit: { store: spy.store, anonymousWrites: { limit: 2, windowMs: 60_000 } } },
    );
    const write = (headers: Record<string, string> = {}) =>
      app.fetch('/notes', { method: 'POST', headers: { origin: TEST_ORIGIN, ...headers } });
    assert.equal((await app.fetch('/notes')).status, 200);
    assert.equal((await app.fetch('/notes')).status, 200);
    assert.equal((await app.fetch('/notes')).status, 200, 'a read is never charged');
    const forged = await app.fetch('/notes', {
      method: 'POST',
      headers: { origin: 'https://evil.example', cookie: 'sid=1' },
    });
    assert.equal(forged.status, 403);
    assert.deepEqual(spy.keysOf(ANONYMOUS_WRITE_RULE), [], 'a forged write spends nothing');
    assert.equal((await write()).status, 200);
    assert.equal((await write()).status, 200);
    assert.equal((await write()).status, 429);
    assert.equal(
      (await write({ cookie: 'sid=1' })).status,
      200,
      'a signed-in caller is not charged',
    );
  });

  it('lets a rule stand in for the baseline on its own surface only', async () => {
    const app = await createApp({
      manifest: EMPTY_MANIFEST,
      rateLimit: { anonymousWrites: { limit: 1, windowMs: 60_000 } },
      contributions: appRoutes((routes) => {
        for (const [path, rateLimit] of [
          [
            '/hooks',
            [
              {
                name: 'hooks',
                limit: 3,
                windowMs: 60_000,
                by: ['address'],
                replacesBaseline: true,
              },
            ],
          ],
          ['/form', [{ name: 'form', limit: 100, windowMs: 60_000, by: ['address'] }]],
        ] as const) {
          routes.add({
            methods: ['POST'],
            path,
            access: publicAccess('test'),
            credentials: [],
            rateLimit,
            handler: () => new Response('ok'),
          });
        }
      }),
    });
    const statuses = async (path: string, times: number): Promise<number[]> => {
      const seen: number[] = [];
      for (let index = 0; index < times; index += 1) {
        seen.push(
          (await app.fetch(new Request(`${TEST_ORIGIN}${path}`, { method: 'POST' }))).status,
        );
      }
      return seen;
    };
    // Neither surface spends the other's budget: the hook is bounded by its own.
    assert.deepEqual(await statuses('/hooks', 4), [200, 200, 200, 429]);
    assert.deepEqual(await statuses('/form', 2), [200, 429]);
    assert.deepEqual(
      surfacesOf(app)
        ?.entries()
        .filter((surface) => ['/hooks', '/form'].includes(surface.match.pattern))
        .map((surface) => surface.rateLimit?.map((item) => item.name)),
      [['hooks'], ['form', ANONYMOUS_WRITE_RULE]],
    );
  });

  it('holds a lockout rule refused for one window, which exactly one failure reports', async () => {
    let now = 1_000_000;
    const inner = new MemoryRateLimitStore();
    const store: RateLimitStore = {
      consume: (entries) => inner.consume(entries, now),
      penalize: (entries) => inner.penalize(entries, now),
      reset: (keys) => inner.reset(keys),
    };
    const reported: (readonly string[])[] = [];
    // Both racing failures are admitted before either is reported.
    let waiting: (() => void)[] = [];
    let hold = 0;
    const app = await limitedApp(
      (routes) => {
        routes.add({
          methods: ['POST'],
          path: '/sign-in',
          access: publicAccess('test sign-in'),
          body: { kind: 'json', maxBytes: 1024 },
          rateLimit: [
            {
              name: 'locking',
              limit: 4,
              windowMs: 60_000,
              by: [{ field: 'email' }],
              charge: 'failure',
              lockout: true,
            },
          ],
          async handler(context) {
            if (hold > 0) {
              hold -= 1;
              const admitted = new Promise<void>((resolve) => waiting.push(resolve));
              if (hold === 0) {
                for (const release of waiting) release();
                waiting = [];
              }
              await admitted;
            }
            reported.push(await rateLimitOutcome(context).failed());
            return new Response('wrong', { status: 401 });
          },
        });
      },
      { rateLimit: { store } },
    );
    const attempt = () => app.fetch('/sign-in', post({ email: 'ada@x' }));
    for (let index = 0; index < 3; index += 1) assert.equal((await attempt()).status, 401);
    assert.deepEqual(reported, [[], [], []]);
    hold = 2;
    const raced = await Promise.all([attempt(), attempt()]);
    assert.deepEqual(
      raced.map((response) => response.status),
      [401, 401],
    );
    assert.deepEqual(reported.flat(), ['locking'], 'one failure set the lock');

    // One refill interval (a quarter window) frees a unit, not the key.
    for (const after of [0, 15_001, 59_999]) {
      now = 1_000_000 + after;
      const refused = await attempt();
      assert.equal(refused.status, 429);
      assert.equal(refused.headers.get('ratelimit-policy'), '"locking";q=4;w=60');
      assert.equal(refused.headers.get('retry-after'), String(Math.ceil((60_000 - after) / 1000)));
    }
    assert.equal((await app.fetch('/sign-in', post({ email: 'grace@x' }))).status, 401);
    now = 1_000_000 + 60_000;
    assert.equal((await attempt()).status, 401);
  });

  it('reports a process-local store once, and only for an app with a rule', () => {
    const warnings: string[] = [];
    const runtime = () =>
      createRateLimitRuntime({
        production: true,
        warn: (warning) => warnings.push(warning.code),
      });
    const open = runtime();
    assert.equal(open.compile(open.rulesFor(['GET', 'HEAD'], undefined), undefined), undefined);
    assert.deepEqual(warnings, [], 'an app that limits nothing is told nothing');
    const limited = runtime();
    assert.ok(limited.compile(limited.rulesFor(['POST'], undefined), undefined));
    assert.ok(limited.compile(limited.rulesFor(['GET', 'POST'], undefined), undefined));
    assert.deepEqual(warnings, ['JSAILS_RATE_LIMIT_PROCESS_LOCAL']);
  });

  it('states every rule, the baseline included, on the surface descriptor', async () => {
    const app = await createApp({
      manifest: EMPTY_MANIFEST,
      contributions: appRoutes((routes) => signInRoute(routes)),
    });
    const surface = surfacesOf(app)
      ?.entries()
      .find((candidate) => candidate.match.pattern === '/sign-in');
    assert.deepEqual(
      surface?.rateLimit?.map((item) => item.name),
      ['login.address', 'login.identifier', ANONYMOUS_WRITE_RULE],
    );
  });

  it('keys an actor rule on the principal, and an anonymous caller on its address', async () => {
    const spy = spyStore();
    const app = await limitedApp(
      (routes) => {
        routes.add({
          methods: ['POST'],
          path: '/act',
          access: publicAccess('test act'),
          rateLimit: [{ name: 'per-actor', limit: 1, windowMs: 60_000, by: ['actor'] }],
          handler: () => new Response('ok'),
        });
      },
      { rateLimit: { store: spy.store } },
    );
    const act = (headers: Record<string, string> = {}) =>
      app.fetch('/act', { method: 'POST', headers: { origin: TEST_ORIGIN, ...headers } });
    assert.equal((await act({ cookie: 'sid=1' })).status, 200);
    assert.equal((await act({ cookie: 'sid=1' })).status, 429);
    assert.equal((await act({ cookie: 'sid=2' })).status, 200, 'so has another user');
    assert.equal((await act()).status, 200, 'the anonymous caller has a budget of its own');
    assert.equal(new Set(spy.keysOf('per-actor')).size, 3);
  });

  it('keys an actor part beside a field on the same principal', async () => {
    const app = await limitedApp((routes) => {
      routes.add({
        methods: ['POST'],
        path: '/act',
        access: publicAccess('test act'),
        body: { kind: 'json', maxBytes: 1024 },
        rateLimit: [
          { name: 'per-actor-item', limit: 1, windowMs: 60_000, by: ['actor', { field: 'item' }] },
        ],
        handler: () => new Response('ok'),
      });
    });
    const act = async (item: string, sid?: string): Promise<number> =>
      (await app.fetch('/act', post({ item }, sid === undefined ? {} : { cookie: `sid=${sid}` })))
        .status;
    assert.equal(await act('a', '1'), 200);
    assert.equal(await act('a', '1'), 429);
    assert.equal(await act('b', '1'), 200);
    assert.equal(await act('a', '2'), 200);
    assert.equal(await act('a'), 200);
  });

  it('answers a rejected credential before the identity rules, which it spends nothing of', async () => {
    const spy = spyStore();
    const app = await limitedApp(
      (routes) => {
        routes.add({
          methods: ['POST'],
          path: '/act',
          access: publicAccess('test act'),
          rateLimit: [{ name: 'per-actor', limit: 1, windowMs: 60_000, by: ['actor'] }],
          handler: () => new Response('ok'),
        });
      },
      { rateLimit: { store: spy.store, anonymousWrites: { limit: 1, windowMs: 60_000 } } },
    );
    const act = async (headers: Record<string, string>): Promise<number> =>
      (await app.fetch('/act', { method: 'POST', headers: { origin: TEST_ORIGIN, ...headers } }))
        .status;
    assert.equal(await act({ cookie: 'sid=bad' }), 401);
    assert.equal(await act({ cookie: 'sid=bad' }), 401);
    assert.deepEqual(spy.keysOf('per-actor'), []);
    assert.deepEqual(spy.keysOf(ANONYMOUS_WRITE_RULE), []);
    assert.equal(await act({}), 200);
  });

  it('counts in this process when the store fails, and says so once a minute', async () => {
    const warnings: RateLimitWarning[] = [];
    let now = 0;
    const broken: RateLimitStore = {
      consume: () => Promise.reject(new Error('down')),
      penalize: () => Promise.reject(new Error('down')),
      reset: () => Promise.reject(new Error('down')),
    };
    const runtime = createRateLimitRuntime({
      store: broken,
      now: () => now,
      warn: (warning) => warnings.push(warning),
    });
    const tight = entry('k', 1);
    assert.equal((await runtime.consume([tight])).allowed, true);
    assert.equal((await runtime.consume([tight])).allowed, false, 'the fallback still limits');
    now = 30_000;
    await runtime.consume([tight]);
    now = 61_000;
    await runtime.consume([tight]);
    assert.deepEqual(
      warnings.map((warning) => warning.code),
      ['JSAILS_RATE_LIMIT_STORE_UNAVAILABLE', 'JSAILS_RATE_LIMIT_STORE_UNAVAILABLE'],
    );
  });

  it('refuses two different rules under one name, and a field rule without a body', async () => {
    await assert.rejects(
      limitedApp((routes) => {
        for (const [path, limit] of [
          ['/a', 1],
          ['/b', 2],
        ] as const) {
          routes.add({
            methods: ['POST'],
            path,
            access: publicAccess('test'),
            rateLimit: [{ name: 'shared', limit, windowMs: 1000, by: ['address'] }],
            handler: () => new Response('ok'),
          });
        }
      }),
      (error: unknown) => RateLimitErrors.is(error, 'conflicting_rule'),
    );
    await assert.rejects(
      limitedApp((routes) => {
        routes.mount('/m', () => new Response('ok'), {
          access: publicAccess('test'),
          rateLimit: [
            // @ts-expect-error A mount reads no body for the chain: no field part.
            { name: 'm', limit: 1, windowMs: 1000, by: [{ field: 'email' }] },
          ],
        });
      }),
      (error: unknown) => RouteErrors.is(error, 'invalid_route'),
    );
    await assert.rejects(
      limitedApp((routes) => {
        routes.add({
          methods: ['POST'],
          path: '/raw',
          access: publicAccess('test'),
          body: { kind: 'raw', maxBytes: 1024 },
          rateLimit: [
            // @ts-expect-error A field part needs a JSON or form body.
            { name: 'raw', limit: 1, windowMs: 1000, by: [{ field: 'email' }] },
          ],
          handler: () => new Response('ok'),
        });
      }),
      (error: unknown) => RouteErrors.is(error, 'invalid_route'),
    );
  });

  it('accepts a rateLimit declaration on a defineApi route', () => {
    const definition = defineApi('/api/x', {
      access: publicAccess('test'),
      rateLimit: [{ name: 'x', limit: 1, windowMs: 1000, by: ['address'] }],
      POST: () => new Response('ok'),
    });
    assert.equal(definition.spec.rateLimit?.[0]?.name, 'x');
  });
});
