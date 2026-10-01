/**
 * Tests for `adminPlugin`: the default-deny auth gate, the app authenticator
 * the panel reads its actor from, and plugin-contributed pages, resources,
 * and navigation.
 *
 * The gate is proven default-deny per request (no credential, a rejected or
 * failing credential, a truthy non-boolean or throwing authorize). The admin
 * package does not depend on `@jsails/auth`: any plugin providing an
 * authenticator under `authenticatorToken` works, so a test authenticator
 * stands in for it. A plugin's `register` receives a builder, its
 * contributions are mounted under the panel path exactly like panel-declared
 * pages and resources, and a page/resource slug collision is rejected at
 * assembly time with a value-free `AdminDefinitionError`.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { UserPrincipal } from 'jsails/security';
import { authenticatorPlugin } from 'jsails/kernel';
import { createTestApp, createTestAuthenticator } from 'jsails/testing';

import {
  AdminDefinitionError,
  adminPlugin,
  DEFAULT_ADMIN_PATH,
  defineAdminPage,
  defineAdminPanel,
  defineAdminPlugin,
  defineResource,
  type Resource,
} from '../src/index.js';
import { allowAll, createAdminTestApp, SESSION, SESSION_COOKIE } from './fixtures.js';

describe('admin auth gate', () => {
  it('denies a request that carries no credential', async () => {
    const app = await createAdminTestApp({ authorize: () => true }, { actor: null });
    const response = await app.request(DEFAULT_ADMIN_PATH);
    assert.equal(response.status, 401);
    await app.close();
  });

  it('answers a rejected cookie 401 and a failing authenticator 503 (fail closed)', async () => {
    for (const [authenticate, status] of [
      [() => ({ rejected: 'expired', credential: 'cookie' }) as const, 401],
      [
        () => {
          throw new Error('boom');
        },
        503,
      ],
    ] as const) {
      const app = await createTestApp({
        config: {
          port: 0,
          plugins: { use: [authenticatorPlugin(createTestAuthenticator({ authenticate }))] },
          extensions: [adminPlugin(defineAdminPanel({ authorize: () => true }))],
        },
      });
      const response = await app.request(DEFAULT_ADMIN_PATH, {
        headers: { cookie: SESSION_COOKIE },
      });
      assert.equal(response.status, status);
      assert.doesNotMatch(await response.text(), /boom/);
      await app.close();
    }
  });

  it('denies a truthy non-boolean authorize result', async () => {
    const app = await createAdminTestApp({
      // Cast a deliberately wrong return type through `unknown` so the gate's
      // runtime "exact true only" check is exercised against a truthy non-boolean.
      authorize: (() => 'yes') as unknown as (actor: UserPrincipal) => boolean,
    });
    const response = await app.request(DEFAULT_ADMIN_PATH);
    assert.equal(response.status, 403);
    await app.close();
  });

  it('denies when authorize throws', async () => {
    const app = await createAdminTestApp({
      authorize: () => {
        throw new Error('nope');
      },
    });
    const response = await app.request(DEFAULT_ADMIN_PATH);
    assert.equal(response.status, 403);
    await app.close();
  });

  it('denies a non-admin (authorize resolves false)', async () => {
    const app = await createAdminTestApp({ authorize: () => false });
    const response = await app.request(DEFAULT_ADMIN_PATH);
    assert.equal(response.status, 403);
    await app.close();
  });

  it('does not leak a distinguishing 404 for an unauthorized nested probe', async () => {
    const app = await createAdminTestApp({
      authorize: () => false,
      pages: [
        defineAdminPage({
          authorize: allowAll,
          slug: 'settings',
          label: 'Settings',
          render: () => 'x',
        }),
      ],
    });
    const response = await app.request(`${DEFAULT_ADMIN_PATH}/settings`);
    assert.equal(response.status, 403);
    await app.close();
  });

  it('does not leak the actor id in the forbidden body', async () => {
    const app = await createAdminTestApp({ authorize: () => false });
    const response = await app.request(DEFAULT_ADMIN_PATH);
    const body = await response.text();
    assert.equal(body.includes(SESSION.id), false);
    await app.close();
  });
});

describe('admin panel without an app authenticator', () => {
  it('admits no one: nothing ever authenticates the cookie', async () => {
    const app = await createTestApp({
      config: {
        port: 0,
        extensions: [adminPlugin(defineAdminPanel({ authorize: () => true }))],
      },
    });
    const response = await app.request('/admin', { headers: { cookie: SESSION_COOKIE } });
    assert.equal(response.status, 401);
    await app.close();
  });
});

const notesResource: Resource = defineResource({
  authorize: allowAll,
  slug: 'notes',
  label: 'Notes',
  columns: [{ name: 'id', label: 'ID' }],
  fields: [{ name: 'id', label: 'ID', type: 'text' }],
  list: async () => ({ rows: [{ id: '1' }], total: 1 }),
});

const reportsPage = defineAdminPage({
  authorize: allowAll,
  slug: 'reports',
  label: 'Reports',
  render: () => '<h1>Reports</h1>',
});

const extras = defineAdminPlugin({
  id: 'extras',
  register(builder) {
    builder.addPage(reportsPage);
    builder.addNavigationItem({ label: 'Docs', href: 'https://example.com/docs', group: 'Help' });
    builder.addResource(notesResource);
  },
});

describe('admin plugin contributions', () => {
  it('mounts a contributed page, resource, and navigation item', async () => {
    const app = await createAdminTestApp({ adminPlugins: [extras] });

    const reports = await app.request('/admin/reports');
    assert.equal(reports.status, 200);
    assert.match(await reports.text(), /Reports/);

    const notes = await app.request('/admin/notes');
    assert.equal(notes.status, 200);
    assert.match(await notes.text(), /Notes/);

    const dashboard = await app.request('/admin');
    const body = await dashboard.text();
    assert.match(body, /Reports/);
    assert.match(body, /Notes/);
    assert.match(body, /Docs/);
    assert.match(body, /<h2>Help<\/h2>/);

    await app.close();
  });

  it('rejects a page/resource slug collision at assembly time', async () => {
    const colliding = defineAdminPlugin({
      id: 'colliding',
      register(builder) {
        builder.addPage(
          defineAdminPage({
            authorize: allowAll,
            slug: 'shared',
            label: 'Shared',
            render: () => 'x',
          }),
        );
        builder.addResource(
          defineResource({
            authorize: allowAll,
            slug: 'shared',
            label: 'Shared',
            columns: [{ name: 'id', label: 'ID' }],
            fields: [{ name: 'id', label: 'ID', type: 'text' }],
            list: async () => ({ rows: [], total: 0 }),
          }),
        );
      },
    });

    await assert.rejects(
      createAdminTestApp({ adminPlugins: [colliding] }),
      (error: unknown) => error instanceof AdminDefinitionError && error.code === 'duplicate_name',
    );
  });
});
