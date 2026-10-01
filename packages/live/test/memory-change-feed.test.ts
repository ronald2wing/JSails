/**
 * Tests for the in-process change feed: every subscriber receives a batch
 * before `publish` returns, and a closed feed takes nothing more.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { invalidation, type LiveChange } from 'jsails/live';

import { LiveFeedErrors } from '../src/live-errors.js';
import { createMemoryChangeFeed } from '../src/memory-change-feed.js';

const noGap = (): void => {
  throw new Error('a memory feed has no gap');
};

describe('createMemoryChangeFeed', () => {
  it('hands a batch to every subscriber, synchronously', async () => {
    const feed = createMemoryChangeFeed();
    const first: (readonly LiveChange[])[] = [];
    const second: (readonly LiveChange[])[] = [];
    feed.subscribe((batch) => first.push(batch), noGap);
    const leave = feed.subscribe((batch) => second.push(batch), noGap);
    const batch = [invalidation('posts')];
    const published = feed.publish(batch);
    assert.deepEqual([first, second], [[batch], [batch]]);
    await published;
    leave();
    await feed.publish(batch);
    assert.deepEqual([first.length, second.length], [2, 1]);
  });

  it('refuses a batch once closed', async () => {
    const feed = createMemoryChangeFeed();
    let delivered = 0;
    feed.subscribe(() => (delivered += 1), noGap);
    await feed.close();
    await assert.rejects(feed.publish([invalidation('posts')]), (error) =>
      LiveFeedErrors.is(error, 'closed'),
    );
    assert.equal(delivered, 0);
  });
});
