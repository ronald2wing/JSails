/**
 * What a tenant request costs and trusts, on every driver: one statement
 * reads the tenant and the membership, a request that names no tenant sends
 * none, and nothing is kept between requests, so a revoked membership and a
 * suspended tenant are refused by the very next one.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, it } from 'node:test';

import { database, databaseToken, type JsailsDataSource } from '@jsails/database';
import {
  countStatements,
  createTestDataSource,
  forEachDriver,
  matrixTestDatabase,
  type TestDataSource,
} from '@jsails/database/testing';
import { definePlugin, runExtensions } from 'jsails/extensions';
import { anonymousActor } from 'jsails/security';
import { createTestUser } from 'jsails/testing';

import { createDatabaseTenancyStore } from '../src/database-tenancy-store.js';
import {
  subdomainTenantResolver,
  Tenant,
  tenancyModels,
  tenancyPlugin,
  tenancyToken,
  type TenancyService,
} from '../src/index.js';
import type { TenancyStore } from '../src/tenancy-store.js';
import { at, createTenant } from './store-contract-cases.js';

const member = { actor: createTestUser({ id: 'carol' }) };
const anonymous = { actor: anonymousActor };

/** The `databaseToken` service of a data source the test owns. */
function provideDataSource(dataSource: JsailsDataSource) {
  return definePlugin({
    name: 'test-database',
    setup: ({ services }) =>
      services.provide(databaseToken, { closed: false, get: async () => dataSource }),
  });
}

void forEachDriver('tenant request access', () => {
  let dataSource: TestDataSource;
  let store: TenancyStore;
  let service: TenancyService;
  let close: () => Promise<void>;

  before(async () => {
    dataSource = await createTestDataSource(tenancyModels, { database: matrixTestDatabase() });
    store = createDatabaseTenancyStore({ dataSource });
    const runtime = await runExtensions(
      [
        provideDataSource(dataSource),
        tenancyPlugin({ resolveTenant: subdomainTenantResolver({ rootDomain: 'example.test' }) }),
      ],
      { rootDir: import.meta.dirname },
    );
    service = runtime.services.get(tenancyToken);
    close = () => runtime.close();
  });
  afterEach(async () => {
    await Tenant.all().deleteAll();
  });
  after(async () => {
    await close();
    await dataSource.close();
  });

  const request = (host = 'acme.example.test'): Request => new Request(`http://${host}/`);

  async function join(): Promise<number> {
    const tenant = await createTenant(store, 'acme', 'alice');
    await store.transaction(async (tx) => {
      await tx.insertMembership({
        tenantId: tenant.id,
        userId: 'carol',
        role: 'admin',
        invitedBy: 'alice',
        createdAt: at(1),
      });
    });
    return tenant.id;
  }

  it('reads the tenant and the membership in one statement per request', async () => {
    const id = await join();
    const current = request();
    const ledger = await countStatements(dataSource, async () => {
      const access = await service.resolveAccess(current, member);
      assert.equal(access.status, 'granted');
      assert.equal(access.status === 'granted' ? access.tenant.id : 0, id);
      assert.equal(access.status === 'granted' ? access.membership?.role : '', 'admin');
      assert.equal((await service.resolve(current, member))?.slug, 'acme');
    });
    assert.equal(ledger.count, 1);
    for (const context of [member, anonymous]) {
      for (const host of ['acme.example.test', 'nobody.example.test']) {
        const single = await countStatements(dataSource, () =>
          service.resolveAccess(request(host), context),
        );
        assert.equal(single.count, 1);
      }
      const none = await countStatements(dataSource, () =>
        service.resolveAccess(request('example.test'), context),
      );
      assert.equal(none.count, 0);
    }
  });

  it('refuses a revoked membership on the very next request', async () => {
    const id = await join();
    assert.equal((await service.resolve(request(), member))?.id, id);
    await store.transaction((tx) => tx.deleteMembership(id, 'carol'));
    assert.deepEqual(await service.resolveAccess(request(), member), {
      status: 'refused',
      reason: 'not_member',
    });
  });

  it('refuses a suspended tenant on the very next request', async () => {
    const id = await join();
    assert.equal((await service.resolve(request(), member))?.id, id);
    await store.transaction((tx) =>
      tx.updateTenant(id, 1, {
        status: 'suspended',
        suspendedAt: at(5),
        suspensionReason: 'unpaid',
        updatedAt: at(5),
      }),
    );
    assert.deepEqual(await service.resolveAccess(request(), member), {
      status: 'refused',
      reason: 'inactive',
    });
  });

  it('reads through the data source of the database() plugin', async () => {
    await dataSource.close();
    const runtime = await runExtensions(
      [
        tenancyPlugin({ resolveTenant: () => ({ slug: 'acme' }) }),
        database({ file: ':memory:', models: () => tenancyModels }),
      ],
      { rootDir: import.meta.dirname },
    );
    try {
      const opened = await runtime.services.get(databaseToken).get();
      assert.deepEqual(opened.models, tenancyModels);
      // The plugin asked it, and no push made the table.
      await assert.rejects(runtime.services.get(tenancyToken).resolve(request(), anonymous), {
        code: 'query_failed',
      });
    } finally {
      await runtime.close();
      dataSource = await createTestDataSource(tenancyModels, { database: matrixTestDatabase() });
    }
  });
});
