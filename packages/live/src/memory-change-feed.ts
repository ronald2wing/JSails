/**
 * The change feed of a single instance: a batch goes to this process's
 * subscribers, synchronously, and nowhere else. It never has a gap.
 */

import type { LiveChangeFeed, LiveChange } from 'jsails/live';

import { LiveFeedErrors } from './live-errors.js';

/**
 * A change feed within this process.
 *
 * @public
 */
export function createMemoryChangeFeed(): LiveChangeFeed {
  const subscribers = new Set<{ readonly onBatch: (batch: readonly LiveChange[]) => void }>();
  let closed = false;
  return {
    publish(batch) {
      if (closed) return Promise.reject(new LiveFeedErrors.Error('closed'));
      for (const subscriber of [...subscribers]) subscriber.onBatch(batch);
      return Promise.resolve();
    },
    subscribe(onBatch) {
      const subscriber = { onBatch };
      subscribers.add(subscriber);
      return () => {
        subscribers.delete(subscriber);
      };
    },
    close() {
      closed = true;
      subscribers.clear();
      return Promise.resolve();
    },
  };
}
