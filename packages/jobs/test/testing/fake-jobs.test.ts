/** `createFakeJobs`: what it records, what it refuses, and its assertions. */

import assert, { AssertionError } from 'node:assert/strict';
import { describe, test } from 'node:test';

import { z } from 'jsails/zod';

import { defineJob } from '../../src/index.js';
import { createFakeJobs } from '../../src/testing/index.js';

const order = z.object({ orderId: z.number() });
const receipt = defineJob({
  name: 'receipt',
  schema: order,
  queue: 'mail',
  handle: () => undefined,
});
const ship = defineJob({
  name: 'ship',
  schema: order,
  overlap: { key: 'ship' },
  handle: () => undefined,
});
const other = defineJob({ name: 'other', schema: z.null(), handle: () => undefined });

function failsWith(message: RegExp, call: () => void): void {
  assert.throws(call, (error: unknown) => {
    assert.ok(error instanceof AssertionError);
    assert.match(error.message, message);
    return true;
  });
}

describe('dispatches', () => {
  test('are recorded with their queue, payload, tags, key and due time', async () => {
    const jobs = createFakeJobs();
    const runAt = new Date(Date.now() + 60_000);
    const { id } = await jobs.dispatch(receipt.with({ orderId: 7 }), {
      key: 'order-7',
      runAt,
      tags: ['order:7'],
    });
    assert.deepEqual(jobs.dispatched, [
      {
        id,
        name: 'receipt',
        queue: 'mail',
        payload: { orderId: 7 },
        tags: ['order:7'],
        key: 'order-7',
        runAt,
        deduplicated: false,
      },
    ]);
  });

  test('of a taken key are recorded as deduplicated and not counted', async () => {
    const jobs = createFakeJobs();
    const first = await jobs.dispatch(receipt.with({ orderId: 7 }), { key: 'k' });
    const second = await jobs.dispatch(receipt.with({ orderId: 7 }), { key: 'k' });
    assert.deepEqual(second, { id: first.id, deduplicated: true });
    jobs.assertDispatched(receipt, undefined, 1);
  });

  test('are refused as the app refuses them', async () => {
    const jobs = createFakeJobs();
    await assert.rejects(jobs.dispatch(receipt.with({ orderId: 'x' } as never)), {
      code: 'jobs.invalid_payload',
    });
    await assert.rejects(jobs.dispatch(receipt.with({ orderId: 1 }), { delayMs: -1 }), {
      code: 'jobs.invalid_option',
    });
    jobs.assertNothingDispatched();
  });

  test('are limited to the given definitions, which dispatchByName finds', async () => {
    const jobs = createFakeJobs({ definitions: [receipt] });
    await jobs.dispatchByName('receipt', { orderId: 1 });
    jobs.assertDispatched(receipt, (payload) => payload.orderId === 1);
    await assert.rejects(jobs.dispatch(other.with(null)), { code: 'jobs.unknown_job' });
    await assert.rejects(createFakeJobs().dispatchByName('receipt', { orderId: 1 }), {
      code: 'jobs.unknown_job',
    });
  });
});

describe('flows', () => {
  test('a chain records its steps and catch', async () => {
    const jobs = createFakeJobs();
    await jobs.chain([receipt.with({ orderId: 1 }), ship.with({ orderId: 1 })], {
      catch: other.with(null),
    });
    const [chain] = jobs.chains;
    assert.deepEqual(
      chain?.steps.map((step) => [step.name, step.queue]),
      [
        ['receipt', 'mail'],
        ['ship', 'default'],
      ],
    );
    assert.equal(chain?.catch?.name, 'other');
    jobs.assertChained([receipt, ship]);
    failsWith(/expected a chain of ship, receipt, found 1/, () =>
      jobs.assertChained([ship, receipt]),
    );
    assert.deepEqual(jobs.dispatched, []);
  });

  test('a batch records its items and callbacks, once per id', async () => {
    const jobs = createFakeJobs();
    const { id } = await jobs.batch([receipt.with({ orderId: 1 }), ship.with({ orderId: 2 })], {
      id: 'orders',
      finally: other.with(null),
    });
    await jobs.batch([receipt.with({ orderId: 1 }), ship.with({ orderId: 2 })], { id: 'orders' });
    assert.equal(jobs.batches.length, 1);
    assert.equal(jobs.batches[0]?.finally?.name, 'other');
    assert.equal(jobs.batches[0]?.then, undefined);
    jobs.assertBatched([ship, receipt]);
    failsWith(/expected a batch of receipt, found 1/, () => jobs.assertBatched([receipt]));
    const status = await jobs.batchStatus(id);
    assert.equal(status?.pending, 2);
    assert.equal(await jobs.batchStatus('absent'), undefined);
    assert.deepEqual(await jobs.batchFailures(id), []);
  });
});

describe('assertions', () => {
  test('name the job and how often it was found', async () => {
    const jobs = createFakeJobs();
    failsWith(/expected receipt to be dispatched, found 0/, () => jobs.assertDispatched(receipt));
    await jobs.dispatch(receipt.with({ orderId: 1 }));
    jobs.assertNotDispatched(ship);
    jobs.assertNotDispatched(receipt, (payload) => payload.orderId === 2);
    failsWith(/receipt to be dispatched 2 time\(s\), found 1/, () =>
      jobs.assertDispatched(receipt, undefined, 2),
    );
    failsWith(/with a matching payload, found 0/, () =>
      jobs.assertDispatched(receipt, (payload) => payload.orderId === 2),
    );
    failsWith(/expected receipt not to be dispatched, found 1/, () =>
      jobs.assertNotDispatched(receipt),
    );
    failsWith(/expected nothing to be dispatched, found receipt/, () =>
      jobs.assertNothingDispatched(),
    );
  });

  test('clear forgets the records and the keys', async () => {
    const jobs = createFakeJobs();
    await jobs.dispatch(receipt.with({ orderId: 1 }), { key: 'k' });
    await jobs.chain([receipt.with({ orderId: 1 })]);
    jobs.clear();
    jobs.assertNothingDispatched();
    assert.equal(
      (await jobs.dispatch(receipt.with({ orderId: 1 }), { key: 'k' })).deduplicated,
      false,
    );
  });
});
