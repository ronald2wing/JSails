/**
 * The transport-agnostic server-to-client message of a live subscription,
 * shared by the server engine and the client store.
 */

import type { LiveRow } from './change-record.js';

/**
 * One server-to-client message on a live subscription.
 *
 * A `snapshot` replaces every row the subscription holds; the first message
 * of a subscription is one, and the server sends another whenever it cannot
 * say which rows changed. A `change` carries the current row of one id, or
 * `null` when the id is no longer part of the subscription. An `error`
 * carries a value-free code and ends the subscription.
 */
export type LiveServerMessage =
  | {
      readonly type: 'snapshot';
      readonly subscriptionId: string;
      readonly rows: readonly LiveRow[];
    }
  | {
      readonly type: 'change';
      readonly subscriptionId: string;
      readonly collection: string;
      readonly id: string;
      readonly row: LiveRow | null;
    }
  | {
      readonly type: 'error';
      readonly subscriptionId: string;
      readonly code: string;
    };
