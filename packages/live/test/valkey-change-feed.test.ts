/**
 * Tests for the shared change feed against the fake Valkey: a batch is one
 * trimmed stream append, one tailer per instance reads bounded pages on a
 * connection of its own and hands every batch on in stream order, and whenever
 * entries may have been missed (trimmed past, a recreated stream, a failed
 * read, a reconnect, an unreadable entry) it raises a gap and goes on.
 */

import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';

import { currentTenantId, runWithTenant } from 'jsails/database';
import { invalidation, type LiveChangeFeed, type LiveChange } from 'jsails/live';
import { waitFor } from 'jsails/testing';

import { LiveFeedErrors } from '../src/live-errors.js';
import { createValkeyChangeFeed, type ValkeyChangeFeedOptions } from '../src/valkey-change-feed.js';
import { createFakeValkey, FAKE_APP_PREFIX, type FakeValkey } from './fake-valkey.js';
import { WAIT_MS } from './fixtures.js';

const KEY = `${FAKE_APP_PREFIX}:live:changes`;

const upsert = (key: number): LiveChange => ({ collection: 'posts', op: 'upsert', key: [key] });

interface Follower {
  readonly feed: LiveChangeFeed;
  readonly batches: (readonly LiveChange[])[];
  readonly errors: Error[];
  gaps: number;
}

/** A feed over `fake`, closed when the test ends. */
async function open(
  t: TestContext,
  fake: FakeValkey,
  options: Partial<ValkeyChangeFeedOptions> = {},
): Promise<{ readonly feed: LiveChangeFeed; readonly errors: Error[] }> {
  const connections = fake.connections();
  const errors: Error[] = [];
  t.after(() => connections.close());
  const feed = await createValkeyChangeFeed({
    connections,
    onError: (error) => errors.push(error),
    blockMs: 60_000,
    ...options,
  });
  t.after(() => feed.close());
  return { feed, errors };
}

/** A subscribed feed whose tailer waits for entries. */
async function follow(
  t: TestContext,
  fake: FakeValkey,
  options: Partial<ValkeyChangeFeedOptions> = {},
): Promise<Follower> {
  const { feed, errors } = await open(t, fake, options);
  const follower: Follower = { feed, errors, batches: [], gaps: 0 };
  const before = fake.blocked;
  feed.subscribe(
    (batch) => follower.batches.push(batch),
    () => {
      follower.gaps += 1;
    },
  );
  await until(() => fake.blocked > before, 'the tailer');
  return follower;
}

function until(condition: () => boolean, label: string): Promise<void> {
  return waitFor(condition, { timeoutMs: WAIT_MS, label });
}

describe('createValkeyChangeFeed', () => {
  it('delivers a batch to every instance, the publishing one included, in order', async (t) => {
    const fake = createFakeValkey();
    const a = await follow(t, fake);
    const b = await follow(t, fake);
    await a.feed.publish([upsert(1), invalidation('comments')]);
    await b.feed.publish([upsert(2)]);
    for (const { batches } of [a, b]) {
      await until(() => batches.length === 2, 'both batches');
      assert.deepEqual(batches, [[upsert(1), invalidation('comments')], [upsert(2)]]);
    }
    assert.deepEqual([a.gaps, b.gaps], [0, 0]);
  });

  it('is one trimmed append per batch', async (t) => {
    const fake = createFakeValkey();
    const { feed } = await open(t, fake, { maxBatches: 100, prefix: 'other' });
    for (let index = 0; index < 120; index += 1) await feed.publish([upsert(index), upsert(0)]);
    assert.equal(fake.ids('other:changes').length, 100);
    assert.equal(fake.ids('other:changes')[0], '21-0');
    assert.equal(fake.reads.length, 0, 'a feed nobody follows does not tail');
  });

  it('starts at the end of the stream, as it was when the feed opened', async (t) => {
    const fake = createFakeValkey();
    fake.add(KEY, JSON.stringify([upsert(1)]));
    const { feed } = await open(t, fake);
    fake.add(KEY, JSON.stringify([upsert(2)]));
    const batches: (readonly LiveChange[])[] = [];
    feed.subscribe(
      (batch) => batches.push(batch),
      () => assert.fail('no gap'),
    );
    await until(() => batches.length === 1, 'the batch after the opening');
    assert.deepEqual(batches, [[upsert(2)]]);
  });

  it('reads a backlog in bounded pages', async (t) => {
    const fake = createFakeValkey();
    const follower = await follow(t, fake);
    const resume = fake.pauseReads();
    for (let index = 0; index < 250; index += 1) await follower.feed.publish([upsert(index)]);
    resume();
    await until(() => follower.batches.length === 250, 'the backlog');
    assert.deepEqual(
      follower.batches.flat(),
      Array.from({ length: 250 }, (_, index) => upsert(index)),
    );
    assert.equal(follower.gaps, 0);
    assert.ok(fake.reads.every(({ count }) => count === 100));
  });

  it('raises a gap when the stream was trimmed past the tailer', async (t) => {
    const fake = createFakeValkey();
    const follower = await follow(t, fake, { maxBatches: 100 });
    const resume = fake.pauseReads();
    for (let index = 0; index < 150; index += 1) await follower.feed.publish([upsert(index)]);
    resume();
    await until(() => follower.gaps === 1, 'the gap');
    assert.deepEqual(follower.batches, []);
    await until(() => fake.blocked === 1, 'the tailer at the end');
    await follower.feed.publish([upsert(999)]);
    await until(() => follower.batches.length === 1, 'the batch after the gap');
    assert.deepEqual(follower.batches, [[upsert(999)]]);
    assert.equal(follower.gaps, 1);
  });

  it('raises a gap when the stream was recreated while it waited', async (t) => {
    const fake = createFakeValkey();
    const follower = await follow(t, fake, { blockMs: 5 });
    await follower.feed.publish([upsert(1)]);
    await until(() => follower.batches.length === 1, 'the batch');
    fake.flush(KEY);
    await until(() => follower.gaps === 1, 'the gap');
    await follower.feed.publish([upsert(2)]);
    await until(() => follower.batches.length === 2, 'the batch after the gap');
  });

  it('raises a gap when the stream was recreated under traffic, and when trimmed past later', async (t) => {
    const fake = createFakeValkey();
    const follower = await follow(t, fake, { maxBatches: 100 });
    // Kept up with, so the trimming takes nothing it had not read.
    for (let index = 0; index < 300; index += 1) await follower.feed.publish([upsert(index)]);
    await until(() => follower.batches.length === 300, 'the batches before');
    assert.equal(follower.gaps, 0);
    // Written again before a read could come back empty: the new entry's id
    // sorts after the tailer's position, as an `XADD *` id does.
    fake.flush(KEY);
    await follower.feed.publish([upsert(300)]);
    await until(() => follower.gaps === 1, 'the gap of the recreation');
    await until(() => fake.blocked === 1, 'the tailer at the end');
    const resume = fake.pauseReads();
    for (let index = 301; index < 601; index += 1) await follower.feed.publish([upsert(index)]);
    resume();
    await until(() => follower.gaps === 2, 'the gap of the trim');
    assert.equal(follower.batches.length, 300);
    await until(() => fake.blocked === 1, 'the tailer at the end');
    await follower.feed.publish([upsert(999)]);
    await until(() => follower.batches.length === 301, 'the batch after the gaps');
    assert.deepEqual(follower.batches.at(-1), [upsert(999)]);
  });

  it('raises a gap when its connection reconnects', async (t) => {
    const fake = createFakeValkey();
    const follower = await follow(t, fake);
    fake.reconnect();
    assert.equal(follower.gaps, 1);
    await follower.feed.publish([upsert(1)]);
    await until(() => follower.batches.length === 1, 'the batch');
  });

  it('reports a failed read once and raises a gap when the feed answers again', async (t) => {
    const fake = createFakeValkey();
    const follower = await follow(t, fake);
    fake.failNext('xread', Object.assign(new Error('secret detail'), { code: 'ECONNRESET' }));
    await follower.feed.publish([upsert(1)]);
    await until(() => follower.gaps === 1, 'the gap');
    assert.equal(follower.errors.length, 1);
    const [error] = follower.errors;
    assert.ok(LiveFeedErrors.is(error, 'unavailable'));
    assert.deepEqual(error.context, { reason: 'ECONNRESET' });
    assert.doesNotMatch(`${error.message} ${String(error.cause)}`, /secret/);
    await until(() => fake.blocked === 1, 'the tailer');
    await follower.feed.publish([upsert(2)]);
    await until(
      () => follower.batches.at(-1)?.[0] !== undefined && follower.batches.length === 2,
      'b',
    );
    assert.deepEqual(follower.batches, [[upsert(1)], [upsert(2)]]);
  });

  it('raises a gap for an entry it cannot read, and delivers the ones beside it', async (t) => {
    const fake = createFakeValkey();
    const follower = await follow(t, fake);
    for (const payload of ['not json', '{}', '[{"collection":"posts","op":"upsert"}]']) {
      const { gaps } = follower;
      fake.add(KEY, payload);
      await until(() => follower.gaps === gaps + 1, 'the gap');
      await until(() => fake.blocked === 1, 'the tailer');
    }
    await follower.feed.publish([upsert(1)]);
    await until(() => follower.batches.length === 1, 'the batch');
  });

  it('replaces a blocking connection that stopped answering', async (t) => {
    const fake = createFakeValkey();
    const follower = await follow(t, fake, { blockMs: 20 });
    const resume = fake.pauseReads();
    // The held blocking read ends with nothing although an entry is there.
    await follower.feed.publish([upsert(1)]);
    await until(() => follower.batches.length === 1, 'the batch');
    resume();
    assert.deepEqual(follower.batches, [[upsert(1)]]);
    assert.equal(follower.gaps, 0);
  });

  it('rejects a publish the server refuses, value-free', async (t) => {
    const fake = createFakeValkey();
    const { feed } = await open(t, fake);
    fake.failNext('xadd', new Error('OOM secret-payload'));
    await assert.rejects(feed.publish([upsert(1)]), (error) => {
      assert.ok(LiveFeedErrors.is(error, 'unavailable'));
      assert.doesNotMatch(`${error.message} ${String(error.cause)}`, /secret/);
      return true;
    });
    await feed.publish([upsert(2)]);
    assert.equal(fake.ids(KEY).length, 1);
  });

  it('fails to open against a server that cannot be reached', async (t) => {
    const fake = createFakeValkey();
    const connections = fake.connections();
    t.after(() => connections.close());
    fake.refuseConnect = new Error('refused redis://user:secret@host');
    await assert.rejects(createValkeyChangeFeed({ connections, onError: () => {} }), (error) => {
      assert.ok(LiveFeedErrors.is(error, 'unavailable'));
      assert.doesNotMatch(`${error.message} ${String(error.cause)}`, /secret/);
      return true;
    });
  });

  it('stops at close and refuses later batches', async (t) => {
    const fake = createFakeValkey();
    const follower = await follow(t, fake);
    await follower.feed.close();
    await follower.feed.close();
    assert.equal(fake.blocked, 0);
    await assert.rejects(follower.feed.publish([upsert(1)]), (error) =>
      LiveFeedErrors.is(error, 'closed'),
    );
    assert.deepEqual([follower.errors, follower.gaps], [[], 0]);
  });

  it("tails outside the subscriber's context", async (t) => {
    const fake = createFakeValkey();
    const { feed } = await open(t, fake);
    const tenants: unknown[] = [];
    runWithTenant('tenant-a', () =>
      feed.subscribe(
        () => tenants.push(currentTenantId()),
        () => tenants.push(currentTenantId()),
      ),
    );
    await until(() => fake.blocked === 1, 'the tailer');
    await runWithTenant('tenant-b', () => feed.publish([upsert(1)]));
    await until(() => tenants.length === 1, 'the batch');
    runWithTenant('tenant-b', () => fake.reconnect());
    assert.deepEqual(tenants, [undefined, undefined]);
  });

  it('refuses options it cannot honour', async (t) => {
    const connections = createFakeValkey().connections();
    t.after(() => connections.close());
    for (const options of [{ maxBatches: 99 }, { maxBatches: 1.5 }, { blockMs: 0 }]) {
      await assert.rejects(
        createValkeyChangeFeed({ connections, onError: () => {}, ...options }),
        TypeError,
      );
    }
  });
});
