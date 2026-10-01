/**
 * Tests for the appender, the bounded queue between a process's writes and the
 * change feed: changes coalesce while they wait, one batch is published at a
 * time, a failed publish is retried and never holds up or loses what comes
 * after it, and what is dropped (retries used up, a full queue, a shutdown)
 * reaches subscribers as a reload instead. Nothing it runs inherits the
 * context of the write that started it.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { currentTenantId, runWithTenant } from 'jsails/database';
import { invalidation, type LiveChange } from 'jsails/live';
import { deferred, waitFor } from 'jsails/testing';

import { createChangeAppender, type ChangeAppenderOptions } from '../src/appender.js';
import { LiveFeedErrors } from '../src/live-errors.js';
import { WAIT_MS } from './fixtures.js';

const upsert = (key: number, collection = 'posts'): LiveChange => ({
  collection,
  op: 'upsert',
  key: [key],
});
const remove = (key: number): LiveChange => ({ collection: 'posts', op: 'delete', key: [key] });

interface Harness {
  readonly appender: ReturnType<typeof createChangeAppender>;
  readonly published: (readonly LiveChange[])[];
  readonly desyncs: string[][];
  readonly errors: Error[];
  /** Runs in place of a publish; the default records the batch. */
  publish: (batch: readonly LiveChange[]) => Promise<void>;
}

function harness(options: Partial<ChangeAppenderOptions> = {}): Harness {
  const published: (readonly LiveChange[])[] = [];
  const desyncs: string[][] = [];
  const errors: Error[] = [];
  const state = {
    published,
    desyncs,
    errors,
    publish: (batch: readonly LiveChange[]): Promise<void> => {
      published.push(batch);
      return Promise.resolve();
    },
  };
  const appender = createChangeAppender({
    feed: { publish: (batch) => state.publish(batch) },
    onDesync: (collections) => desyncs.push([...collections]),
    onError: (error) => errors.push(error),
    retryMs: 1,
    maxRetryMs: 5,
    ...options,
  });
  return Object.assign(state, { appender });
}

const refused = (): Promise<void> => Promise.reject(new Error('refused'));

function reasons(errors: readonly Error[]): unknown[] {
  return errors.map((error) => {
    assert.ok(LiveFeedErrors.is(error, 'dropped'));
    return error.context.reason;
  });
}

describe('createChangeAppender', () => {
  it('publishes the changes of one turn as one batch, coalesced by key', async () => {
    const { appender, published } = harness();
    await Promise.all([
      appender.ingest([upsert(1), upsert(2)]),
      appender.ingest([remove(1), upsert(1, 'comments')]),
    ]);
    assert.deepEqual(published, [[remove(1), upsert(2), upsert(1, 'comments')]]);
  });

  it('an invalidate absorbs the keys of its collection', async () => {
    const { appender, published } = harness();
    await appender.ingest([upsert(1), upsert(1, 'comments'), invalidation('posts'), upsert(2)]);
    assert.deepEqual(published, [[invalidation('posts'), upsert(1, 'comments')]]);
  });

  it('settles an ingest when its own batch is published, and not before', async () => {
    const state = harness();
    const gate = deferred();
    const { publish } = state;
    state.publish = async (batch) => {
      await gate.promise;
      await publish(batch);
    };
    let settled = false;
    const ingested = state.appender.ingest([upsert(1)]).then(() => {
      settled = true;
    });
    // The publish has started and is held: whole turns pass without a settle.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    gate.resolve();
    await ingested;
    assert.deepEqual(state.published, [[upsert(1)]]);
  });

  it('loses nothing to a publish that fails once, and later ingests proceed', async () => {
    const state = harness();
    const { publish } = state;
    let failures = 1;
    state.publish = (batch) => {
      failures -= 1;
      return failures >= 0 ? refused() : publish(batch);
    };
    const first = state.appender.ingest([upsert(1)]);
    const second = new Promise<void>((resolve) => setImmediate(resolve)).then(() =>
      state.appender.ingest([upsert(2)]),
    );
    // The retry's timer is unref'd, so something else has to keep the test alive.
    await waitFor(() => state.published.length === 2, { timeoutMs: WAIT_MS, label: 'both' });
    await Promise.all([first, second]);
    assert.deepEqual(state.published, [[upsert(1)], [upsert(2)]]);
    assert.deepEqual([state.desyncs, state.errors], [[], []]);
  });

  it('publishes one batch at a time', async () => {
    const state = harness();
    let active = 0;
    let peak = 0;
    state.publish = async (batch) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      state.published.push(batch);
    };
    const ingests: Promise<void>[] = [];
    for (let index = 0; index < 5; index += 1) {
      ingests.push(state.appender.ingest([upsert(index)]));
      await new Promise((resolve) => setImmediate(resolve));
    }
    await Promise.all(ingests);
    assert.equal(peak, 1);
    assert.deepEqual(
      state.published.flat(),
      [0, 1, 2, 3, 4].map((key) => upsert(key)),
    );
  });

  it('splits a large round into bounded batches', async () => {
    const { appender, published } = harness();
    await appender.ingest(Array.from({ length: 1200 }, (_, index) => upsert(index)));
    assert.deepEqual(
      published.map((batch) => batch.length),
      [500, 500, 200],
    );
  });

  it('drops a batch whose attempts are used up, and sends its collections once it can', async () => {
    const state = harness({ attempts: 2 });
    const { publish } = state;
    state.publish = refused;
    const ingested = state.appender.ingest([upsert(1), upsert(1, 'comments')]);
    await waitFor(() => state.desyncs.length === 1, { timeoutMs: WAIT_MS, label: 'the drop' });
    await ingested;
    assert.deepEqual(state.desyncs, [['posts', 'comments']]);
    assert.deepEqual(reasons(state.errors), ['publish_failed']);

    state.publish = publish;
    await waitFor(() => state.published.length === 1, { timeoutMs: WAIT_MS, label: 'recovery' });
    assert.deepEqual(state.published, [[invalidation('posts'), invalidation('comments')]]);
    // Nothing new arrived during the outage, so it was announced once.
    assert.equal(state.desyncs.length, 1);

    await state.appender.ingest([upsert(2)]);
    assert.deepEqual(state.published[1], [upsert(2)]);
  });

  it('announces what arrives during an outage, again', async () => {
    const state = harness({ attempts: 1 });
    state.publish = refused;
    const first = state.appender.ingest([upsert(1)]);
    await waitFor(() => state.desyncs.length === 1, { timeoutMs: WAIT_MS, label: 'first' });
    await first;
    const second = state.appender.ingest([upsert(2)]);
    await waitFor(() => state.desyncs.length === 2, { timeoutMs: WAIT_MS, label: 'second' });
    await second;
    assert.deepEqual(state.desyncs, [['posts'], ['posts']]);
    await state.appender.close();
  });

  it('drops the queue when it is full, and raises a desync', async () => {
    const state = harness({ maxPending: 3 });
    const { publish } = state;
    const gate = deferred();
    state.publish = async (batch) => {
      await gate.promise;
      await publish(batch);
    };
    const first = state.appender.ingest([upsert(0)]);
    await new Promise((resolve) => setImmediate(resolve));
    await state.appender.ingest([upsert(1), upsert(2), upsert(3), upsert(1, 'comments')]);
    assert.deepEqual(state.desyncs, [['posts', 'comments']]);
    assert.deepEqual(reasons(state.errors), ['overflow']);

    gate.resolve();
    await first;
    await waitFor(() => state.published.length === 2, { timeoutMs: WAIT_MS, label: 'the rest' });
    assert.deepEqual(state.published, [
      [upsert(0)],
      [invalidation('posts'), invalidation('comments')],
    ]);
  });

  it('counts coalesced keys once against the bound', async () => {
    const { appender, desyncs, published } = harness({ maxPending: 2 });
    await appender.ingest([upsert(1), upsert(2), upsert(1), upsert(2), remove(1)]);
    assert.deepEqual(desyncs, []);
    assert.deepEqual(published, [[remove(1), upsert(2)]]);
  });

  it('gives what waits one last attempt at close, without waiting out a backoff', async () => {
    const state = harness({ attempts: 5, retryMs: 3_600_000, maxRetryMs: 3_600_000 });
    let attempts = 0;
    state.publish = () => {
      attempts += 1;
      return refused();
    };
    const ingested = state.appender.ingest([upsert(1)]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(attempts, 1);
    await state.appender.close();
    await ingested;
    assert.equal(attempts, 2);
    assert.deepEqual(reasons(state.errors), ['closed']);
    await state.appender.ingest([upsert(2)]);
    assert.equal(attempts, 2, 'nothing is taken after close');
    await state.appender.close();
  });

  it("runs outside the writer's context, retries included", async () => {
    const tenants: unknown[] = [];
    const state = harness();
    let failures = 1;
    state.publish = () => {
      tenants.push(currentTenantId());
      failures -= 1;
      return failures >= 0 ? refused() : Promise.resolve();
    };
    const ingested = runWithTenant('tenant-a', () => state.appender.ingest([upsert(1)]));
    await waitFor(() => tenants.length === 2, { timeoutMs: WAIT_MS, label: 'the retry' });
    await ingested;
    assert.deepEqual(tenants, [undefined, undefined]);
  });

  it('refuses bounds that are no positive integers', () => {
    for (const options of [{ maxPending: 0 }, { attempts: 1.5 }, { retryMs: -1 }]) {
      assert.throws(() => harness(options), TypeError);
    }
  });
});
