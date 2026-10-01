/**
 * The outbound HTTP a running application hands its plugins: the guarded fetch
 * to any public host, loaded on the first request. It is the host's to give
 * (`RunExtensionsOptions.fetch`) because the runner stays in the browser tier,
 * which the guarded fetch's sockets are not.
 */

import type { GuardedFetch } from '../support/guarded-fetch.server.js';

/** Outbound HTTP to any public host. */
export const openFetch: GuardedFetch = async (url, options) => {
  const { guardedFetch } = await import('../support/guarded-fetch.server.js');
  return guardedFetch(url, options);
};
