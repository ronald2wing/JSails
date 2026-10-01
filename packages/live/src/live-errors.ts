/**
 * The live transport's error codes, `live_transport.*`, in one registry.
 *
 * Every message is fixed text plus a context slot that holds only a short
 * error code (an errno, or a registry code), never a message, a credential or
 * anything else that arrived at runtime.
 */

import { defineErrors, type ErrorRegistry } from 'jsails/errors';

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
