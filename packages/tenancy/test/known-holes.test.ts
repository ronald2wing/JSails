/**
 * Known holes where tenancy meets request security, each stated as the safe
 * behaviour against a real assembled app (`createTestApp` with
 * `tenancyPlugin` and the subdomain resolver the saas starter uses).
 *
 * A tenant lives on its own subdomain under the app's public origin, so a
 * cookie-carrying write from that subdomain to itself is same-origin and must
 * pass the cross-site check, while a write from a sibling tenant's origin is
 * cross-site and must fail it. Membership must be decided for the actor's id,
 * the one id every other gate reads, whatever else the actor's claims carry.
 * A route's policy that asks for membership when there is a tenant must ask
 * about the tenant the request is bound to.
 *
 * The app serves `server.origin` plus the `*.example.com` host allowlist, so
 * each tenant subdomain resolves to its own request origin and the cross-site
 * check compares a write with that. A blanket refusal would also refuse the
 * sibling, so the sibling case first requires the same-subdomain POST to pass.
 *
 * A case that fails today is listed in `scripts/expected-failures/security.json`
 * with the work package that closes it. A case that already holds stays here
 * as an ordinary regression test.
 */

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it, type TestContext } from 'node:test';

import { definePolicy, policyAccess, role, unscoped, type UserPrincipal } from 'jsails/security';
import {
  authenticatorPlugin,
  defineAppManifest,
  definePlugin,
  EMPTY_APP_MANIFEST,
  staticProjectLoader,
} from 'jsails/kernel';
import { currentTenantId } from 'jsails/database';
import {
  createTestApp,
  createTestAuthenticator,
  createTestUser,
  tempDir,
  type TestApplication,
} from 'jsails/testing';

import {
  subdomainTenantResolver,
  tenancyPlugin,
  type TenantAccessLookup,
  type TenantSummary,
} from '../src/index.js';

/** The apex the app is published at; tenants are one label under it. */
const PUBLIC_ORIGIN = 'https://example.com';
const ACME = 'https://acme.example.com';
const GLOBEX = 'https://globex.example.com';

/**
 * An API route answering with the tenant the request ran under. It imports the
 * same `jsails/database` module instance the plugin uses, by resolved URL,
 * because the fixture lives outside the workspace.
 */
const TENANT_ECHO = `import { currentTenantId } from ${JSON.stringify(import.meta.resolve('jsails/database'))};

const echo = () => Response.json({ tenant: currentTenantId() ?? null });
export const authorize = () => true;
export const GET = echo;
export const POST = echo;
`;

const EDITORS = role('editor');

/** A route whose policy, with the default tenant rule, admits editors. */
const editorRoute = definePlugin({
  name: 'acme-editor',
  setup({ routes }) {
    routes.add({
      methods: ['GET'],
      path: '/acme-editor',
      credentials: ['cookie'],
      access: policyAccess(
        definePolicy<{ id: number }>({
          name: 'editing',
          gate: {
            list: EDITORS,
            view: EDITORS,
            create: EDITORS,
            update: EDITORS,
            delete: EDITORS,
          },
          scope: () => unscoped('the tenant guard scopes the rows'),
        }),
        'update',
      ),
      handler: () => Response.json({ tenant: currentTenantId() ?? null }),
    });
  },
});

const CREATED = new Date('2026-03-01T00:00:00.000Z');

function makeTenant(id: number, slug: string): TenantSummary {
  return {
    id,
    slug,
    name: slug,
    status: 'active',
    plan: null,
    ownerUserId: 'owner',
    createdAt: CREATED,
    updatedAt: CREATED,
    suspendedAt: null,
    suspensionReason: null,
    deletionDueAt: null,
    version: 1,
  };
}

const TENANTS = [makeTenant(1, 'acme'), makeTenant(2, 'globex')];

function userFor(id: string, claims: UserPrincipal['claims'] = {}): UserPrincipal {
  return createTestUser({ id, claims });
}

/** Members by tenant slug. */
const MEMBERS: Readonly<Record<string, readonly string[]>> = { acme: ['u1'], globex: ['u2'] };

/** The tenant a slug names, and the user's membership when {@link MEMBERS} lists it. */
const findAccess: TenantAccessLookup = (reference, userId) => {
  const tenant = TENANTS.find(({ slug }) => 'slug' in reference && reference.slug === slug);
  if (tenant === undefined) return null;
  const member = userId !== null && (MEMBERS[tenant.slug] ?? []).includes(userId);
  return {
    tenant,
    membership: member
      ? { tenantId: tenant.id, userId, role: 'member', invitedBy: null, createdAt: CREATED }
      : null,
  };
};

async function startTenantApp(
  t: TestContext,
  user: UserPrincipal,
  lookup: TenantAccessLookup = findAccess,
  requireMembership = true,
): Promise<TestApplication> {
  const root = tempDir(t);
  mkdirSync(join(root, 'api'), { recursive: true });
  const whoami = join(root, 'api', 'whoami.mjs');
  writeFileSync(whoami, TENANT_ECHO);
  const app = await createTestApp({
    project: staticProjectLoader(
      defineAppManifest({
        ...EMPTY_APP_MANIFEST,
        modules: { 'api/whoami.mjs': () => import(pathToFileURL(whoami).href) },
        api: [{ path: 'whoami.mjs', file: 'api/whoami.mjs' }],
      }),
    ),
    config: {
      rootDir: root,
      port: 0,
      server: { origin: PUBLIC_ORIGIN, hosts: ['*.example.com'] },
      plugins: { use: [authenticatorPlugin(createTestAuthenticator({ user })), editorRoute()] },
      extensions: [
        tenancyPlugin({
          requireMembership,
          resolveTenant: subdomainTenantResolver({ rootDomain: 'example.com' }),
          findAccess: lookup,
        }),
      ],
    },
  });
  t.after(() => app.close());
  return app;
}

/** A cookie-carrying form-style POST to `host`, sent from the page at `origin`. */
function cookiePost(host: string, origin: string): Request {
  return new Request(`${host}/api/whoami`, {
    method: 'POST',
    headers: { origin, cookie: 'session=browser' },
  });
}

describe('known holes: tenant subdomains and the cross-site check', () => {
  it('accepts a cookie POST from a tenant subdomain to itself', async (t) => {
    const app = await startTenantApp(t, userFor('u1'));
    const response = await app.fetch(cookiePost(ACME, ACME));
    assert.equal(response.status, 200, 'a tenant posting to its own subdomain is same-origin');
    assert.deepEqual(await response.json(), { tenant: 1 });
  });

  it("refuses a cookie POST from a sibling tenant's origin", async (t) => {
    const app = await startTenantApp(t, userFor('u1'));
    // The twin: the same POST from acme's own origin passes. Without it the
    // refusal below cannot tell a sibling check from refusing every subdomain.
    const own = await app.fetch(cookiePost(ACME, ACME));
    assert.equal(own.status, 200, 'the twin from the tenant origin itself passes');
    const response = await app.fetch(cookiePost(ACME, GLOBEX));
    assert.equal(response.status, 403, 'a sibling tenant origin is cross-site');
    // The same cookie POST on the apex, from the apex, passes too.
    const apex = await app.fetch(cookiePost(PUBLIC_ORIGIN, PUBLIC_ORIGIN));
    assert.equal(apex.status, 200);
  });
});

describe('known holes: membership is decided for the actor id', () => {
  it("asks about the actor's id, never a second id its claims carry", async (t) => {
    const asked: (string | null)[] = [];
    const lookup: TenantAccessLookup = (reference, userId) => {
      asked.push(userId);
      return findAccess(reference, userId);
    };
    // A `userId` claim names a member of acme; the actor's id, the id every
    // other gate reads, does not, so the tenant is refused.
    const mixed = await startTenantApp(t, userFor('u2', { userId: 'u1' }), lookup);
    const refused = await mixed.fetch(
      new Request(`${ACME}/api/whoami`, { headers: { cookie: 'session=browser' } }),
    );
    assert.deepEqual(await refused.json(), { tenant: null });
    assert.deepEqual(asked, ['u2']);

    // The member is granted the tenant.
    const member = await startTenantApp(t, userFor('u1'), lookup);
    const granted = await member.fetch(
      new Request(`${ACME}/api/whoami`, { headers: { cookie: 'session=browser' } }),
    );
    assert.deepEqual(await granted.json(), { tenant: 1 });
  });
});

describe("known holes: a policy's tenant is the one the request is bound to", () => {
  it('admits a member who holds the role and refuses an editor of another tenant', async (t) => {
    const editor = async (id: string): Promise<Response> => {
      const app = await startTenantApp(
        t,
        createTestUser({ id, roles: ['editor'] }),
        undefined,
        false,
      );
      return app.fetch(
        new Request(`${ACME}/acme-editor`, { headers: { cookie: 'session=browser' } }),
      );
    };
    const member = await editor('u1');
    assert.equal(member.status, 200, 'the twin: an editor who is a member passes');
    assert.deepEqual(await member.json(), { tenant: 1 }, 'the request is bound to the tenant');
    const outsider = await editor('u2');
    assert.equal(outsider.status, 403, 'an editor who is no member of the tenant was admitted');
  });
});
