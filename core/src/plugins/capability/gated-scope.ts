/**
 * The ambient scope a gated plugin's code runs in: the application scope is
 * its gated services, and the request frame is out of reach. Ambient resolution then
 * resolves no more than the plugin's context does, and
 * `currentRequestFrame()` hands it neither the site's services nor the actor
 * its context withholds. The rest of the execution context (the trace, the
 * tenant, the locale) is the caller's.
 *
 * Server-only (`node:async_hooks`): whoever may run in a browser bundle
 * imports it where a gated plugin runs.
 */

import { withContext } from '../../context/execution-context.js';
import type { ServiceRegistry } from '../../extensions/services.js';
import { currentAppScope, runInAppScope } from '../../context/app-scope.js';
import type { RunIn } from '../../api/response-bodies.js';
import { currentRequestFrame, frameKey } from '../../server/current-frame.js';

/** Run `fn` as code of a gated plugin reaching `services`, or in no application scope. */
export function runInGatedScope<T>(services: ServiceRegistry | undefined, fn: () => T): T {
  const scope = services === undefined ? undefined : Object.freeze({ services });
  return withContext(frameKey, undefined, () => runInAppScope(scope, fn));
}

/** Runs a function in the application scope and request frame this call was made in. */
export function captureScope(): RunIn {
  const scope = currentAppScope();
  const frame = currentRequestFrame();
  return (fn) => withContext(frameKey, frame, () => runInAppScope(scope, fn));
}
