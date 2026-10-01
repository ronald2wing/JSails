/**
 * Tests for the tenancy plugin: the membership and status enforcement around
 * the app's resolver, the per-request memo, the request scope that makes a
 * granted tenant ambient on every route kind, and the subdomain resolver. The
 * default lookup is tested on every driver in
 * `request-access.database.test.ts`.
 */

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it, type TestContext } from 'node:test';

import {
  ApplicationRecord,
  currentTenantScope,
  databaseToken,
  runWithTenant,
} from '@jsails/database';
import { column, defineModel } from '@jsails/database/model';
import { createTestDataSource } from '@jsails/database/testing';
import { createApp } from 'jsails/app';
import { documentOutcome } from 'jsails/pages';
import {
  runExtensions,
  type CachePartition,
  type RequestScopeSpec,
  type ScopeBinding,
} from 'jsails/extensions';
import { publicAccess } from 'jsails/kernel';
import {
  COMPONENT_UPDATE_ENDPOINT,
  serverComponentsToken,
  type ServerComponentsRuntime,
} from 'jsails/server-components';
import { anonymousActor, systemActor, type Actor } from 'jsails/security';
import {
  createTestAuthenticator,
  createTestUser,
  tempDir,
  testRouteManifest,
} from 'jsails/testing';
import {
  subdomainTenantResolver,
  tenancyPlugin,
  tenancyToken,
  type Membership,
  type TenancyPluginOptions,
  type TenancyService,
  type TenantAccessLookup,
  type TenantSummary,
} from '../src/index.js';

const CREATED = new Date('2026-03-01T00:00:00.000Z');

function makeTenant(overrides: Partial<TenantSummary> = {}): TenantSummary {
  return {
    id: 1,
    slug: 'acme',
    name: 'Acme',
    status: 'active',
    plan: null,
    ownerUserId: 'owner',
    createdAt: CREATED,
    updatedAt: CREATED,
    suspendedAt: null,
    suspensionReason: null,
    deletionDueAt: null,
    version: 1,
    ...overrides,
  };
}

function makeMembership(tenant: TenantSummary, userId: string): Membership {
  return { tenantId: tenant.id, userId, role: 'member', invitedBy: null, createdAt: CREATED };
}

/** A lookup of one tenant, by slug, and of the memberships `isMember` grants. */
function accessTo(
  tenant: TenantSummary,
  isMember: (userId: string) => boolean,
): TenantAccessLookup {
  return (reference, userId) =>
    'slug' in reference && reference.slug === tenant.slug
      ? {
          tenant,
          membership: userId !== null && isMember(userId) ? makeMembership(tenant, userId) : null,
        }
      : null;
}

function userActor(userId: string): Actor {
  return createTestUser({ id: userId, claims: { name: 'U', email: 'u@x.test' } });
}

async function serviceFor(options: TenancyPluginOptions): Promise<TenancyService> {
  const runtime = await runExtensions([tenancyPlugin(options)], { rootDir: import.meta.dirname });
  return runtime.services.get(tenancyToken);
}

/** A resolver that trusts a client header, as a naive app might write it. */
const headerResolver: TenancyPluginOptions['resolveTenant'] = (request) => {
  const slug = request.headers.get('x-tenant');
  return slug === null ? null : { slug };
};

function requestFor(slug: string): Request {
  return new Request('http://localhost/', { headers: { 'x-tenant': slug } });
}

describe('tenancyPlugin', () => {
  it('refuses a user whose lookup answers with anything but a membership', async () => {
    const tenant = makeTenant();
    const context = { actor: userActor('intruder') };
    for (const membership of [undefined, null, false, 0, 'member', []]) {
      const findAccess = (() => ({ tenant, membership })) as unknown as TenantAccessLookup;
      const closed = await serviceFor({ resolveTenant: headerResolver, findAccess });
      assert.deepEqual(await closed.resolveAccess(requestFor('acme'), context), {
        status: 'refused',
        reason: 'not_member',
      });
      assert.equal(await closed.resolve(requestFor('acme'), context), null);
      const open = await serviceFor({
        resolveTenant: headerResolver,
        findAccess,
        requireMembership: false,
      });
      assert.deepEqual(await open.resolveAccess(requestFor('acme'), context), {
        status: 'granted',
        tenant,
        membership: null,
      });
    }
    const withoutKey = (() => ({ tenant })) as unknown as TenantAccessLookup;
    const service = await serviceFor({ resolveTenant: headerResolver, findAccess: withoutKey });
    assert.equal(await service.resolve(requestFor('acme'), context), null);
  });

  it('requires the data source, unless the app looks access up itself', () => {
    const plugin = tenancyPlugin({ resolveTenant: () => null });
    assert.equal(plugin.name, 'tenancy');
    assert.deepEqual(plugin.requires, [databaseToken]);
    const own = tenancyPlugin({ resolveTenant: () => null, findAccess: () => null });
    assert.equal(own.requires, undefined);
  });

  it('grants a tenant to a member of it', async () => {
    const tenant = makeTenant();
    const service = await serviceFor({
      resolveTenant: headerResolver,
      findAccess: accessTo(tenant, (userId) => userId === 'u1'),
    });

    const access = await service.resolveAccess(requestFor('acme'), { actor: userActor('u1') });
    assert.equal(access.status, 'granted');
    assert.equal(access.status === 'granted' ? access.membership?.userId : null, 'u1');
    assert.equal(await service.resolve(requestFor('acme'), { actor: userActor('u1') }), tenant);
  });

  it('refuses a tenant the signed-in user is not a member of, even when a header names it', async () => {
    const tenant = makeTenant();
    const service = await serviceFor({
      resolveTenant: headerResolver,
      findAccess: accessTo(tenant, () => false),
    });

    const context = { actor: userActor('intruder') };
    assert.deepEqual(await service.resolveAccess(requestFor('acme'), context), {
      status: 'refused',
      reason: 'not_member',
    });
    assert.equal(await service.resolve(requestFor('acme'), context), null);
  });

  it('refuses an anonymous request and a non-active tenant', async () => {
    const service = await serviceFor({
      resolveTenant: headerResolver,
      findAccess: accessTo(makeTenant(), () => true),
    });
    assert.deepEqual(await service.resolveAccess(requestFor('acme'), { actor: anonymousActor }), {
      status: 'refused',
      reason: 'anonymous',
    });

    const suspended = await serviceFor({
      resolveTenant: headerResolver,
      findAccess: accessTo(makeTenant({ status: 'suspended' }), () => true),
    });
    assert.deepEqual(
      await suspended.resolveAccess(requestFor('acme'), { actor: userActor('u1') }),
      { status: 'refused', reason: 'inactive' },
    );
  });

  it('skips membership only when explicitly told the tenant is public', async () => {
    const tenant = makeTenant();
    const service = await serviceFor({
      resolveTenant: headerResolver,
      requireMembership: false,
      findAccess: accessTo(tenant, (userId) => userId === 'u1'),
    });
    assert.deepEqual(await service.resolveAccess(requestFor('acme'), { actor: anonymousActor }), {
      status: 'granted',
      tenant,
      membership: null,
    });
    const member = await service.resolveAccess(requestFor('acme'), { actor: userActor('u1') });
    assert.equal(member.status === 'granted' ? member.membership?.userId : undefined, 'u1');
  });

  it('reports a global request and an unknown tenant as none', async () => {
    const service = await serviceFor({
      resolveTenant: () => null,
      findAccess: () => assert.fail('a global request names no tenant'),
    });
    const unknown = await serviceFor({ resolveTenant: headerResolver, findAccess: () => null });
    assert.deepEqual(await unknown.resolveAccess(requestFor('x'), { actor: userActor('u1') }), {
      status: 'none',
    });
    assert.deepEqual(await service.resolveAccess(requestFor('x'), { actor: anonymousActor }), {
      status: 'none',
    });
  });

  it('memoizes the resolver and the lookup per request', async () => {
    let resolverCalls = 0;
    let lookups = 0;
    const tenant = makeTenant();
    const service = await serviceFor({
      resolveTenant: () => {
        resolverCalls += 1;
        return { id: tenant.id };
      },
      findAccess: (_reference, userId) => {
        lookups += 1;
        return { tenant, membership: userId === null ? null : makeMembership(tenant, userId) };
      },
    });
    const request = requestFor('acme');
    const context = { actor: userActor('u1') };

    await Promise.all([service.resolve(request, context), service.resolveAccess(request, context)]);
    await service.resolve(request, context);
    assert.equal(resolverCalls, 1);
    assert.equal(lookups, 1);

    await service.resolve(requestFor('acme'), context);
    assert.equal(resolverCalls, 2, 'a new request resolves again');
  });

  it('keys the memo on the actor, not the request alone', async () => {
    let lookups = 0;
    const service = await serviceFor({
      resolveTenant: headerResolver,
      findAccess: (reference, userId) => {
        lookups += 1;
        return accessTo(makeTenant(), (id) => id === 'u1')(reference, userId);
      },
    });
    const request = requestFor('acme');

    // A consumer that asked as anonymous must not pin that refusal on the request.
    assert.deepEqual(await service.resolveAccess(request, { actor: anonymousActor }), {
      status: 'refused',
      reason: 'anonymous',
    });
    assert.equal(
      (await service.resolveAccess(request, { actor: userActor('u1') })).status,
      'granted',
    );
    // Nor does one user's grant reach a call made for another user.
    assert.deepEqual(await service.resolveAccess(request, { actor: userActor('u2') }), {
      status: 'refused',
      reason: 'not_member',
    });
    await service.resolve(request, { actor: userActor('u1') });
    assert.equal(lookups, 3, 'each user is decided once per request');
  });

  it('surfaces a synchronous resolver throw as a rejection', async () => {
    const service = await serviceFor({
      resolveTenant: () => {
        throw new Error('boom');
      },
      findAccess: () => null,
    });
    await assert.rejects(service.resolve(requestFor('x'), { actor: anonymousActor }), /boom/);
  });

  it('rejects malformed options', () => {
    assert.throws(() => tenancyPlugin(null as never), TypeError);
    assert.throws(() => tenancyPlugin({ resolveTenant: 1 as never }), TypeError);
    assert.throws(
      () => tenancyPlugin({ resolveTenant: () => null, requireMembership: 'no' as never }),
      TypeError,
    );
    assert.throws(
      () => tenancyPlugin({ resolveTenant: () => null, activeStatuses: ['acive'] as never }),
      TypeError,
    );
    assert.throws(
      () => tenancyPlugin({ resolveTenant: () => null, findAccess: {} as never }),
      TypeError,
    );
    assert.throws(
      () => tenancyPlugin({ resolveTenant: () => null, scopeRequests: 'yes' as never }),
      TypeError,
    );
  });
});

/** The request scopes a plugin registered. */
async function scopesFor(options: TenancyPluginOptions): Promise<readonly RequestScopeSpec[]> {
  const runtime = await runExtensions([tenancyPlugin(options)], { rootDir: import.meta.dirname });
  return runtime.requestScopes;
}

/** What `scope` resolves to for `request` with a settled actor. */
async function resolveScope(
  scope: RequestScopeSpec,
  request: Request,
  actor: Actor,
): Promise<ScopeBinding | Response | undefined> {
  const url = new URL(request.url);
  return scope.resolve({
    request,
    url,
    params: {},
    actor,
    locale: undefined,
    origin: { origin: url.origin, host: url.host, canonical: false },
    client: { via: 'unknown', bucket: 'unknown' },
  });
}

/** Resolve `scope` for `request`, then run `observe` inside its binding, if any. */
async function runScope<T>(
  scope: RequestScopeSpec,
  request: Request,
  actor: Actor,
  observe: () => Promise<T> | T,
): Promise<T | undefined> {
  const binding = await resolveScope(scope, request, actor);
  assert.ok(!(binding instanceof Response), 'the tenancy scope never answers a request');
  return binding === undefined ? observe() : binding.run(observe);
}

/** The cache partition `scope` names for a member's request. */
async function partitionOf(scope: RequestScopeSpec): Promise<CachePartition | undefined> {
  const binding = await resolveScope(scope, requestFor('acme'), userActor('u1'));
  assert.ok(binding !== undefined && !(binding instanceof Response));
  return binding.partition;
}

class Project extends ApplicationRecord {
  declare id: number;
  declare tenantId: number;
  declare name: string;
}
defineModel(Project, {
  table: 'tenancy_test_projects',
  columns: { tenantId: column.integer(), name: column.string(100) },
  tenant: 'tenantId',
});

const tenantBody = (): { tenant: string | number | null } => ({
  tenant: currentTenantScope().tenantId ?? null,
});

/** A component runtime stand-in whose lanes report the ambient tenant. */
const tenantAnswer = async (): Promise<Response> => Response.json(tenantBody());
const probeComponents = {
  routes: {
    update: tenantAnswer,
    uploadTicket: tenantAnswer,
    upload: tenantAnswer,
    download: tenantAnswer,
    uploadBodyBytes: 1024 * 1024,
    laneTotalMs: { update: 30_000, uploadTicket: 30_000, upload: 300_000, download: 600_000 },
  },
} as unknown as ServerComponentsRuntime;

describe('tenancyPlugin request scope', () => {
  const tenant = makeTenant({ id: 7 });
  const options: TenancyPluginOptions = {
    resolveTenant: headerResolver,
    findAccess: accessTo(tenant, (userId) => userId === 'u1'),
  };

  it('runs a member’s request inside its tenant', async () => {
    const [scope] = await scopesFor(options);
    assert.ok(scope);
    const tenantId = await runScope(
      scope,
      requestFor('acme'),
      userActor('u1'),
      () => currentTenantScope().tenantId,
    );
    assert.equal(tenantId, 7);
    assert.equal(currentTenantScope().tenantId, undefined);
  });

  it('sets no tenant for a refused or global request', async () => {
    const [scope] = await scopesFor(options);
    assert.ok(scope);
    const cases: readonly (readonly [Request, Actor])[] = [
      [requestFor('acme'), userActor('intruder')],
      [requestFor('acme'), anonymousActor],
      [requestFor('nobody'), userActor('u1')],
    ];
    const observed = await Promise.all(
      cases.map(([request, actor]) =>
        runScope(scope, request, actor, () => ({ tenantId: currentTenantScope().tenantId })),
      ),
    );
    assert.deepEqual(observed, [
      { tenantId: undefined },
      { tenantId: undefined },
      { tenantId: undefined },
    ]);
  });

  it('registers a request scope and no route, guard or transform', async () => {
    const runtime = await runExtensions([tenancyPlugin(options)], { rootDir: import.meta.dirname });
    assert.equal(runtime.requestScopes.length, 1);
    assert.equal(runtime.requestScopes[0]?.cache, 'partition');
    assert.deepEqual([runtime.routes, runtime.guards, runtime.transforms], [[], [], []]);
  });

  it('names the tenant as a cache partition read from the actor by default', async () => {
    const [scope] = await scopesFor(options);
    assert.ok(scope);
    assert.deepEqual(await partitionOf(scope), { name: 'tenant', value: '7', from: 'actor' });
  });

  it('reads the partition source from tenantSource, else the resolver', async () => {
    const [stated] = await scopesFor({ ...options, tenantSource: 'header' });
    assert.ok(stated);
    assert.equal((await partitionOf(stated))?.from, 'header');
    const resolveTenant = Object.assign(headerResolver.bind(null), { source: 'path' as const });
    const [declared] = await scopesFor({ ...options, resolveTenant });
    assert.ok(declared);
    assert.equal((await partitionOf(declared))?.from, 'path');
    const [overridden] = await scopesFor({ ...options, resolveTenant, tenantSource: 'actor' });
    assert.ok(overridden);
    assert.equal((await partitionOf(overridden))?.from, 'actor');
    assert.throws(() => tenancyPlugin({ ...options, tenantSource: 'cookie' as never }), TypeError);
  });

  it('declares the host as the source of a subdomain resolver', () => {
    assert.equal(subdomainTenantResolver({ rootDomain: 'example.test' }).source, 'host');
  });

  it('registers no scope when scopeRequests is false', async () => {
    assert.deepEqual(await scopesFor({ ...options, scopeRequests: false }), []);
  });

  it('reaches pages, API routes, component updates, and plugin routes', async (t: TestContext) => {
    const root = tempDir(t);
    mkdirSync(join(root, 'api'));
    const probe = join(root, 'api', 'probe.mjs');
    writeFileSync(
      probe,
      `import { currentTenantScope } from ${JSON.stringify(import.meta.resolve('@jsails/database'))};
export const authorize = () => true;
export const GET = () => Response.json({ tenant: currentTenantScope().tenantId ?? null });
`,
    );
    const runtime = await runExtensions(
      [
        {
          name: 'components',
          setup: ({ services }) => services.provide(serverComponentsToken, probeComponents),
        },
        tenancyPlugin(options),
        {
          name: 'probe',
          setup: ({ routes }) =>
            routes.add({
              methods: ['GET'],
              path: '/plugin/probe',
              access: publicAccess('tenancy probe'),
              handler: () => Response.json(tenantBody()),
            }),
        },
      ],
      { rootDir: import.meta.dirname },
    );
    const app = await createApp({
      manifest: testRouteManifest({
        pages: { 'index.mjs': { default: () => null } },
        api: { 'probe.mjs': () => import(pathToFileURL(probe).href) },
      }),
      services: runtime.services,
      contributions: { routes: runtime.routes, transforms: runtime.transforms },
      requestScopes: runtime.requestScopes,
      authenticator: createTestAuthenticator({
        cookieNames: ['uid'],
        authenticate: (carrier) => ({
          actor: createTestUser({ id: carrier.cookies.get('uid') ?? 'unknown' }),
        }),
      }),
      renderer: { render: () => documentOutcome(JSON.stringify(tenantBody())) },
    });

    const tenantsFor = async (user: string): Promise<unknown[]> => {
      const headers = { 'x-tenant': 'acme', cookie: `uid=${user}` };
      const responses = await Promise.all([
        app.fetch(new Request('http://localhost/', { headers })),
        app.fetch(new Request('http://localhost/api/probe', { headers })),
        app.fetch(
          new Request(`http://localhost${COMPONENT_UPDATE_ENDPOINT}`, {
            method: 'POST',
            headers: { ...headers, origin: 'http://localhost', 'content-type': 'application/json' },
            body: '{}',
          }),
        ),
        app.fetch(new Request('http://localhost/plugin/probe', { headers })),
      ]);
      return Promise.all(
        responses.map(async (response) => {
          assert.equal(response.status, 200);
          return ((await response.json()) as { tenant: unknown }).tenant;
        }),
      );
    };

    assert.deepEqual(await tenantsFor('u1'), [7, 7, 7, 7]);
    assert.deepEqual(await tenantsFor('intruder'), [null, null, null, null]);
  });

  it('holds tenant-scoped models to the granted tenant', async (t: TestContext) => {
    const dataSource = await createTestDataSource([Project], { database: 'memory' });
    t.after(() => dataSource.close());
    await runWithTenant(7, () => Project.create({ name: 'mine' }));
    await runWithTenant(8, () => Project.create({ name: 'theirs' }));
    const [scope] = await scopesFor(options);
    assert.ok(scope);

    const names = (user: string): Promise<string[] | undefined> =>
      runScope(scope, requestFor('acme'), userActor(user), () => Project.all().pluck('name'));
    assert.deepEqual(await names('u1'), ['mine']);
    assert.deepEqual(await names('intruder'), []);
  });
});

describe('the member a tenant is decided for', () => {
  it('is the user actor alone: a service actor is no member', async () => {
    const tenant = makeTenant();
    const asked: (string | null)[] = [];
    const service = await serviceFor({
      resolveTenant: headerResolver,
      findAccess: (reference, userId) => {
        asked.push(userId);
        return accessTo(tenant, () => true)(reference, userId);
      },
    });
    const system = { actor: systemActor('job:x') };
    assert.deepEqual(await service.resolveAccess(requestFor('acme'), system), {
      status: 'refused',
      reason: 'anonymous',
    });
    assert.equal(
      (await service.resolveAccess(requestFor('acme'), { actor: userActor('u1') })).status,
      'granted',
    );
    assert.deepEqual(asked, [null, 'u1']);
  });
});

describe('subdomainTenantResolver', () => {
  it('names the tenant of exactly one label under the root domain', async () => {
    const resolver = subdomainTenantResolver({ rootDomain: 'example.test' });
    const named = (url: string) => resolver(new Request(url), { actor: anonymousActor });
    assert.deepEqual(await named('http://Acme.Example.test/'), { slug: 'acme' });
    assert.equal(await named('http://example.test/'), null);
    assert.equal(await named('http://a.b.example.test/'), null);
    assert.equal(await named('http://acme.elsewhere.test/'), null);
    assert.equal(resolver.source, 'host');
  });
});
