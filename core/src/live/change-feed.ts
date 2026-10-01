/**
 * The change feed contract: how committed changes travel from the process
 * that made them to every process with subscribers.
 *
 * A feed has no cursor. A consumer is told what changed from the moment it
 * subscribes, and told that it may have missed something (`onGap`); either
 * way it reads current state, so there is nothing to resume from.
 */

import type { LiveChange } from './change-record.js';

/**
 * Ends a feed subscription; calling it again does nothing.
 *
 * @public
 */
export type LiveFeedUnsubscribe = () => void;

/**
 * Carries batches of committed changes between processes.
 *
 * @public
 */
export interface LiveChangeFeed {
  /**
   * Hand `batch` to every subscriber of the feed, this process's included.
   * Resolves once the feed holds it and rejects when it does not; the caller
   * decides whether to try again.
   */
  publish(batch: readonly LiveChange[]): Promise<void>;
  /**
   * Receive every batch published from now on. `onGap` is called when batches
   * may have been missed: whatever the subscriber derived from the feed is to
   * be read again. Both are called synchronously and must not throw.
   */
  subscribe(
    onBatch: (batch: readonly LiveChange[]) => void,
    onGap: () => void,
  ): LiveFeedUnsubscribe;
  /** Stop delivering and release what the feed holds. Idempotent. */
  close(): Promise<void>;
}
