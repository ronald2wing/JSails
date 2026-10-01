/**
 * The shared change feed against a real Valkey, on the cases only a server can
 * answer: the trimming and counters a gap is detected by, blocking reads, and
 * a recreated stream. Runs when `JSAILS_TEST_VALKEY` is `"1"` and `VALKEY_URL`
 * is set (`npm run verify:integrations`, its live stage). Every test uses a
 * key prefix of its own and deletes its stream afterwards.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it, type TestContext } from 'node:test';

import { invalidation, type LiveChangeFeed, type LiveChange } from 'jsails/live';
import { createValkeyConnections, type ValkeyConnections } from 'jsails/plugin-sdk';
import { waitFor } from 'jsails/testing';

import { createValkeyChangeFeed } from '../src/valkey-change-feed.js';
import { WAIT_MS } from './fixtures.js';

const url = process.env['VALKEY_URL'];
const skip =
  process.env['JSAILS_TEST_VALKEY'] === '1' && url !== undefined && url !== ''
    ? false
    : 'set JSAILS_TEST_VALKEY=1 and VALKEY_URL';

const upsert = (key: number): LiveChange => ({ collection: 'posts', op: 'upsert', key: [key] });

interface Deployment {
  readonly prefix: string;
  readonly connections: ValkeyConnections;
  open(options?: {
    readonly maxBatches?: number;
    readonly blockMs?: number;
  }): Promise<LiveChangeFeed>;
}

/** A stream of its own, deleted when the test ends. */
function deployment(t: TestContext): Deployment {
  const prefix = `jsails-live-test:${randomUUID()}`;
  const connections = createValkeyConnections(url ?? '', { appPrefix: prefix, name: 'live-test' });
  const feeds: LiveChangeFeed[] = [];
  t.after(async () => {
    for (const feed of feeds) await feed.close();
    const client = await connections.shared('command');
    await client.del(`${prefix}:changes`);
    await connections.close();
  });
  return {
    prefix,
    connections,
    async open(options = {}) {
      const feed = await createValkeyChangeFeed({
        connections,
        prefix,
        blockMs: 200,
        onError: (error) => {
          throw error;
        },
        ...options,
      });
      feeds.push(feed);
      return feed;
    },
  };
}

function until(condition: () => boolean, label: string): Promise<void> {
  return waitFor(condition, { timeoutMs: WAIT_MS, label });
}

describe('createValkeyChangeFeed against a server', { skip }, () => {
  it('fans every batch out to every instance in order', async (t) => {
    const { open } = deployment(t);
    const feeds = [await open(), await open()];
    const received = feeds.map((feed) => {
      const batches: (readonly LiveChange[])[] = [];
      feed.subscribe(
        (batch) => batches.push(batch),
        () => assert.fail('no gap'),
      );
      return batches;
    });
    const sent = [[upsert(1), invalidation('comments')], [upsert(2)], [upsert(3)]];
    for (const [index, batch] of sent.entries()) await feeds[index % 2]?.publish(batch);
    for (const batches of received) {
      await until(() => batches.length === sent.length, 'every batch');
      assert.deepEqual(batches, sent);
    }
  });

  it('keeps an idle tailer at its position', async (t) => {
    const { open } = deployment(t);
    const feed = await open({ blockMs: 20 });
    const batches: (readonly LiveChange[])[] = [];
    let gaps = 0;
    feed.subscribe(
      (batch) => batches.push(batch),
      () => (gaps += 1),
    );
    await feed.publish([upsert(1)]);
    await until(() => batches.length === 1, 'the first batch');
    // Several empty reads, each checked against the stream's last id.
    await new Promise((resolve) => setTimeout(resolve, 200));
    await feed.publish([upsert(2)]);
    await until(() => batches.length === 2, 'the second batch');
    assert.equal(gaps, 0);
  });

  it('raises a gap when the stream was trimmed past the tailer', async (t) => {
    const { open } = deployment(t);
    const behind = await open({ maxBatches: 100 });
    const writer = await open({ maxBatches: 100 });
    // Not subscribed yet, so its position stays at the opening while the
    // stream is trimmed far past it.
    for (let index = 0; index < 1000; index += 1) await writer.publish([upsert(index)]);
    const batches: (readonly LiveChange[])[] = [];
    let gaps = 0;
    behind.subscribe(
      (batch) => batches.push(batch),
      () => (gaps += 1),
    );
    await until(() => gaps === 1, 'the gap');
    assert.deepEqual(batches, []);
    await writer.publish([upsert(-1)]);
    await until(() => batches.length === 1, 'the batch after the gap');
    assert.deepEqual(batches, [[upsert(-1)]]);
  });

  it('raises a gap when the stream was recreated', async (t) => {
    const { open, prefix, connections } = deployment(t);
    const feed = await open({ blockMs: 50 });
    const batches: (readonly LiveChange[])[] = [];
    let gaps = 0;
    feed.subscribe(
      (batch) => batches.push(batch),
      () => (gaps += 1),
    );
    await feed.publish([upsert(1)]);
    await until(() => batches.length === 1, 'the batch');
    const client = await connections.shared('command');
    await client.del(`${prefix}:changes`);
    await until(() => gaps >= 1, 'the gap');
    await feed.publish([upsert(2)]);
    await until(() => batches.length === 2, 'the batch after the gap');
  });

  it('raises a gap when the stream was recreated and written at once', async (t) => {
    const { open, prefix, connections } = deployment(t);
    // No read comes back empty, so only the page itself can tell.
    const feed = await open({ blockMs: 60_000 });
    const batches: (readonly LiveChange[])[] = [];
    let gaps = 0;
    feed.subscribe(
      (batch) => batches.push(batch),
      () => (gaps += 1),
    );
    await feed.publish([upsert(1)]);
    await until(() => batches.length === 1, 'the batch');
    const client = await connections.shared('command');
    await client.del(`${prefix}:changes`);
    await feed.publish([upsert(2)]);
    await until(() => gaps === 1, 'the gap');
    await feed.publish([upsert(3)]);
    await until(() => batches.length === 2, 'the batch after the gap');
    assert.deepEqual(batches, [[upsert(1)], [upsert(3)]]);
  });

  it('closes while its read is blocked', async (t) => {
    const { open } = deployment(t);
    const feed = await open({ blockMs: 3_600_000 });
    const batches: (readonly LiveChange[])[] = [];
    feed.subscribe(
      (batch) => batches.push(batch),
      () => undefined,
    );
    await feed.publish([upsert(1)]);
    await until(() => batches.length === 1, 'the batch');
    await feed.close();
  });
});
