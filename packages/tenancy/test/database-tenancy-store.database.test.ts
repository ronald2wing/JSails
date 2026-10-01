/**
 * The database tenancy store on the run's driver (SQLite in the default
 * suite, MariaDB and PostgreSQL in the database legs): the whole store
 * contract, and what only a database store promises: it joins the ambient
 * transaction as a savepoint and rolls back with a test's, holds its after
 * commit callbacks until the outermost commit, keeps its statements in the
 * transaction whatever async scope calls them, and refuses bad options.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';

import { transaction, withTestTransaction } from '@jsails/database';
import {
  createTestDataSource,
  forEachDriver,
  matrixTestDatabase,
  type TestDataSource,
} from '@jsails/database/testing';

import { createDatabaseTenancyStore } from '../src/database-tenancy-store.js';
import { Tenant, TenantAudit, tenancyModels } from '../src/tenancy-models.js';
import type { TenancyStore, TenancyTx } from '../src/tenancy-store.js';
import { at, createTenant, STORE_CONTRACT_CASES } from './store-contract-cases.js';
import { rejectedCode, thrownCode } from './thrown-code.js';

void forEachDriver('database tenancy store', ({ driver }) => {
  let dataSource: TestDataSource;
  let store: TenancyStore;

  before(async () => {
    dataSource = await createTestDataSource(tenancyModels, { database: matrixTestDatabase() });
    store = createDatabaseTenancyStore({ dataSource });
  });
  afterEach(async () => {
    await Tenant.all().deleteAll();
    await TenantAudit.all().deleteAll();
  });
  after(() => dataSource.close());

  describe('contract', () => {
    for (const contractCase of STORE_CONTRACT_CASES) {
      const skip =
        contractCase.interleaves === true && driver === 'sqlite'
          ? 'SQLite runs one write transaction at a time'
          : false;
      it(contractCase.name, { skip }, () => contractCase.run(store));
    }
  });

  it('is a savepoint of the ambient transaction', async () => {
    const events: string[] = [];
    await transaction(dataSource, async () => {
      await createTenant(store, 'kept', 'alice');
      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.insertTenant({
            slug: 'dropped',
            name: 'Dropped',
            plan: null,
            ownerUserId: 'bob',
            settings: '{}',
            createdAt: at(0),
          });
        }),
        { code: 'owner_required' },
      );
      await store.transaction(async (tx) => {
        tx.afterCommit(() => events.push('after commit'));
      });
      assert.equal((await store.tenantBySlug('kept'))?.slug, 'kept');
      events.push('body');
    });
    assert.deepEqual(events, ['body', 'after commit']);
    assert.equal(await store.tenantBySlug('dropped'), null);
    assert.equal((await store.tenantBySlug('kept'))?.slug, 'kept');
  });

  it('rolls back with a test transaction', async () => {
    await withTestTransaction(dataSource, async () => {
      const tenant = await createTenant(store, 'acme', 'alice');
      assert.equal(await store.countMembers(tenant.id), 1);
    });
    assert.equal(await store.tenantBySlug('acme'), null);
  });

  it('keeps its statements in the transaction whatever scope calls them', async () => {
    let deliver: (tx: TenancyTx) => void = () => undefined;
    const given = new Promise<TenancyTx>((resolve) => {
      deliver = resolve;
    });
    // Awaiting `given` here, outside the transaction, continues out of its scope.
    const outside = given.then((tx) =>
      tx.appendAudit({
        tenantId: 1,
        at: at(0),
        actor: { kind: 'system' },
        action: 'tenant.created',
        target: null,
        reason: null,
        traceId: null,
      }),
    );
    await assert.rejects(
      store.transaction(async (tx) => {
        deliver(tx);
        await outside;
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.equal(await TenantAudit.all().count(), 0);
  });

  it('reports an after-commit callback that throws and runs the others', async () => {
    const reported: unknown[] = [];
    const reporting = createDatabaseTenancyStore({
      dataSource: () => dataSource,
      onAfterCommitError: (error) => reported.push(error),
    });
    const failure = new Error('listener');
    const ran: string[] = [];
    await reporting.transaction(async (tx) => {
      tx.afterCommit(() => {
        throw failure;
      });
      tx.afterCommit(() => ran.push('second'));
    });
    assert.deepEqual(reported, [failure]);
    assert.deepEqual(ran, ['second']);
  });

  it('refuses malformed options', () => {
    for (const options of [null, {}, { dataSource: 1 }, { dataSource, onAfterCommitError: 1 }]) {
      assert.equal(
        thrownCode(() => createDatabaseTenancyStore(options as never)),
        'invalid_store_options',
      );
    }
  });

  it('refuses a body that is not a function', async () => {
    assert.equal(await rejectedCode(store.transaction(null as never)), 'invalid_store_input');
  });
});
