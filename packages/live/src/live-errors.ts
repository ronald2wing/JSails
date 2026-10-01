/**
 * The live layer's error codes, in two registries: the transport's
 * (`live_transport.*`) and the change feed's and its delivery
 * (`live_feed.*`).
 *
 * Every message is fixed text plus a context slot that holds only a short
 * error code (an errno, or a registry code), never a message, a credential, a
 * key or anything else that arrived at runtime.
 */

import { defineErrors, errnoCode, type ErrorRegistry } from 'jsails/errors';

const LIVE_TRANSPORT_ERRORS = {
  authentication_fault: {
    kind: 'unavailable',
    message: "the app's authenticator failed for a live connection ({reason})",
    context: { reason: 'identifier' },
    suggestion:
      'the connection was refused or dropped, as a request with the same credential would be answered 503; restore what the authenticator reads (the session store or its database)',
  },
} as const;

/**
 * The live transport's codes, `live_transport.*`: an authenticator that
 * failed, rather than refused the credential, for a handshake or a
 * revalidation. `reason` is the failure's own error code, else `unknown`.
 *
 * @public
 */
export const LiveTransportErrors: ErrorRegistry<'live_transport', typeof LIVE_TRANSPORT_ERRORS> =
  defineErrors('live_transport', LIVE_TRANSPORT_ERRORS);

const LIVE_FEED_ERRORS = {
  unavailable: {
    kind: 'unavailable',
    message: 'the live change feed could not be reached ({reason})',
    context: { reason: 'identifier' },
    suggestion:
      'subscribers reload once the feed answers again; check the Valkey server the app connects to',
  },
  closed: {
    kind: 'internal',
    message: 'the live change feed is closed',
  },
  dropped: {
    kind: 'unavailable',
    message: 'live changes were dropped ({reason}) and the subscribers they concern reload instead',
    context: { reason: ['publish_failed', 'overflow', 'closed'] },
  },
  delivery_failed: {
    kind: 'unavailable',
    message: 'reading rows for live subscribers failed ({reason}) and will be tried again',
    context: { reason: 'identifier' },
  },
  send_failed: {
    kind: 'internal',
    message:
      'a live message could not be sent to a subscriber ({reason}), whose subscription ended',
    context: { reason: 'identifier' },
  },
  capture_failed: {
    kind: 'internal',
    message: 'recording committed changes for live subscribers failed ({reason})',
    context: { reason: 'identifier' },
  },
} as const;

/**
 * The change feed's codes, `live_feed.*`: the feed's backend cannot be reached,
 * changes were dropped, a delivery to subscribers failed, or a subscriber's
 * sink refused a message. `reason` is the failure's own error code, else
 * `unknown`.
 *
 * @public
 */
export const LiveFeedErrors: ErrorRegistry<'live_feed', typeof LIVE_FEED_ERRORS> = defineErrors(
  'live_feed',
  LIVE_FEED_ERRORS,
);

/** An error code fit for a context slot: an errno or a registry code, never free text. */
const ERROR_CODE = /^[A-Za-z0-9_][A-Za-z0-9_.]{0,63}$/;

/** The error code of `error`, for a context slot; `unknown` when it has none fit for one. */
export function reasonOf(error: unknown): string {
  const code = errnoCode(error);
  return code !== undefined && ERROR_CODE.test(code) ? code : 'unknown';
}
