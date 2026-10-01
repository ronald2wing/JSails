/**
 * The single loader of route modules.
 *
 * Every API, page (not-found pages included), layout and error-boundary module the server or
 * the renderer loads goes through {@link loadRouteModule}: it calls the
 * loader the build manifest gave the module (`RouteModuleRef.load`, a
 * literal `import()` the build wrote), validates its exports once with the
 * caller's validator, and memoizes the validated result on the module kind
 * and the loader itself. Nothing here resolves or imports a path. A failed
 * load is not kept, so it is retried and Node's own module cache decides
 * what the retry returns.
 *
 * Node caches every imported module for the life of the process (the dev
 * runtime restarts its server child on a change instead of re-importing), so
 * memoizing the validated result keeps that meaning and spares each request
 * the loader round trip and export checks. Keying on the loader, not on the
 * source id, keeps two applications in one process (tests) apart. Production
 * assembly preloads every route's modules through here, so the first request
 * after listening imports nothing; development loads them on first use.
 */

import { defineErrors, type ErrorRegistry } from '../errors/registry.js';
import type { RouteModuleRef } from './routes.js';

/**
 * The kinds of route module the loader loads.
 *
 * @public
 */
export type RouteModuleKind = 'api' | 'page' | 'layout' | 'error';

const ROUTE_MODULE_ERRORS = {
  invalid_module: {
    kind: 'internal',
    message: 'a {kind} module reference has no loader',
    context: { kind: ['api', 'page', 'layout', 'error'] },
    suggestion: 'rebuild the app so its manifest lists the module',
  },
  import_failed: {
    kind: 'internal',
    message: 'a {kind} module failed to import',
    context: { kind: ['api', 'page', 'layout', 'error'] },
    suggestion: 'the cause names the module and what failed while it evaluated',
  },
  invalid_exports: {
    kind: 'internal',
    message: 'a {kind} module did not evaluate to a module namespace',
    context: { kind: ['api', 'page', 'layout', 'error'] },
  },
} as const;

/**
 * The route module loader's codes, `route_module.*`: a reference without a
 * loader, a module whose evaluation failed (the cause carries the failure),
 * and a loader that resolved to something other than a module namespace.
 *
 * @public
 */
export const RouteModuleErrors: ErrorRegistry<'route_module', typeof ROUTE_MODULE_ERRORS> =
  defineErrors('route_module', ROUTE_MODULE_ERRORS);

const loaded = new WeakMap<RouteModuleRef['load'], Map<RouteModuleKind, Promise<unknown>>>();

/**
 * Load the `kind` module `ref` names and validate its exports with
 * `validate`, once per kind and loader.
 *
 * @throws `route_module.invalid_module` for a reference without a loader,
 *   `route_module.import_failed` (with the failure as its cause) when the
 *   module does not evaluate, or what `validate` throws.
 */
export function loadRouteModule<T>(
  kind: RouteModuleKind,
  ref: RouteModuleRef,
  validate: (exports: Record<string, unknown>) => T,
): Promise<T> {
  const load = (ref as Partial<RouteModuleRef> | null)?.load;
  if (typeof load !== 'function') {
    return Promise.reject(new RouteModuleErrors.Error('invalid_module', { kind }));
  }
  let byKind = loaded.get(load);
  if (byKind === undefined) {
    byKind = new Map();
    loaded.set(load, byKind);
  }
  const cached = byKind.get(kind);
  if (cached !== undefined) return cached as Promise<T>;
  const pending = importValidated(kind, load, validate);
  byKind.set(kind, pending);
  pending.catch(() => {
    // A failed load is retried on the next call; its caller sees the failure.
    byKind.delete(kind);
  });
  return pending;
}

async function importValidated<T>(
  kind: RouteModuleKind,
  load: RouteModuleRef['load'],
  validate: (exports: Record<string, unknown>) => T,
): Promise<T> {
  let imported: unknown;
  try {
    imported = await load();
  } catch (error) {
    throw new RouteModuleErrors.Error('import_failed', { kind }, { cause: error });
  }
  if (typeof imported !== 'object' || imported === null) {
    throw new RouteModuleErrors.Error('invalid_exports', { kind });
  }
  return validate(imported as Record<string, unknown>);
}
