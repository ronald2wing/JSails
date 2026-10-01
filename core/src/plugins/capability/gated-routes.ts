/**
 * The HTTP registrar of a gated plugin.
 *
 * Registration: a route takes `http.routes` and lies at or under the plugin's
 * mount path unless it holds `http.routes.any`; an `admin` surface also takes
 * `admin.pages`; a guard takes `http.guard`, a transform `http.transform`. A
 * fetch-handler mount is never granted: its requests would skip the per-route
 * access and cross-site checks. What the plugin registers outside its mount
 * path still shadows nothing, which the route table checks at assembly.
 *
 * A rate-limit rule is named after its plugin: rules sharing a name share
 * keys, so a rule under another owner's name would let its route charge, lock
 * or reset that owner's counts.
 *
 * Run time: the handler, the access check, the middleware and the transform
 * receive a context derived from the request's, whose services are the gated
 * view, and every one of them, guards included, runs with that view as the
 * ambient application scope and without the request frame
 * (`gated-scope.ts`). So does what they leave for later, which the
 * framework resumes in a context of its own: what they return is awaited in
 * the scope, the body of a response is produced in it, and the listeners of
 * the context's `signal` hear the abort in it. The response a transform is
 * given is the site's, whose body keeps the scope the site produces it in.
 * The actor is anonymous without `auth.session.read`, for a policy's rules
 * too. The request
 * itself is handed on as sent: this is a capability gate, not a sandbox, and a
 * header is not a capability.
 */

import {
  accessCheck,
  accessPolicy,
  legacyAccess,
  policyRef,
  toAccessRef,
  type RouteAccess,
} from '../../api/access-ref.js';
import { isResponse, withBodyProducedIn } from '../../api/response-bodies.js';
import type { Awaitable } from '../../contracts/awaitable.js';
import type { Authorize, RequestContext } from '../../contracts/http.js';
import { isIdentifier } from '../../errors/context-schema.js';
import type { ServiceRegistry } from '../../extensions/services.js';
import { isRecord } from '../../json/shape.js';
import { anonymousActor } from '../../security/principal.js';
import type { HttpRoutes, RouteSpec } from '../../server/http-routes.js';
import { PluginErrors } from '../contract/errors.js';
import { captureScope, runInGatedScope } from './gated-scope.js';
import { notPermitted } from './gated-services.js';
import type { PluginGate } from './plugin-gate.js';

/** `routes` (the owner's registrar) held to the grants of `gate`. */
export function createGatedRoutes(
  gate: PluginGate,
  routes: HttpRoutes,
  services: ServiceRegistry,
): HttpRoutes {
  const { grants } = gate;
  const demand = (permission: string): void => {
    if (!grants.has(permission)) throw notPermitted(gate, permission);
  };
  const scoped = <T>(call: () => T): T => runInGatedScope(services, call);
  /** What `call` answers: awaited in the scope, and its body produced there. */
  const answer = <T extends Response | undefined>(call: () => Awaitable<T>): Promise<T> =>
    scoped(async () => {
      const value = await call();
      return isResponse(value) ? (withBodyProducedIn(value, scoped) as T) : value;
    });
  const readsActor = grants.has('auth.session.read');

  /** A signal that aborts with `source`, its listeners called in the scope. */
  const scopedSignal = (source: AbortSignal): AbortSignal => {
    const controller = new AbortController();
    const follow = (): void => scoped(() => controller.abort(source.reason));
    if (source.aborted) follow();
    else source.addEventListener('abort', follow, { once: true });
    return controller.signal;
  };

  // One gated context per request context, so the middleware, the check and
  // the handler of a request share one object as they do ungated.
  const contexts = new WeakMap<RequestContext, RequestContext>();

  /**
   * The context handed on: the request's own, its services gated, its signal
   * heard in the scope and, unless granted, its actor withheld.
   */
  const gated = <C extends RequestContext>(context: C): C => {
    let derived = contexts.get(context);
    if (derived === undefined) {
      let signal: AbortSignal | undefined;
      // Descriptors, not values: some members are computed on first read.
      derived = Object.defineProperties({} as RequestContext, {
        ...Object.getOwnPropertyDescriptors(context),
        services: { value: services, enumerable: true },
        ...(Object.hasOwn(context, 'signal')
          ? {
              signal: {
                get: () =>
                  context.signal === undefined
                    ? undefined
                    : (signal ??= scopedSignal(context.signal)),
                enumerable: true,
              },
            }
          : {}),
        ...(readsActor ? {} : { actor: { value: anonymousActor, enumerable: true } }),
      });
      contexts.set(context, derived);
    }
    return derived as C;
  };

  const gatedAccess = (access: RouteAccess): RouteAccess => {
    const ref = toAccessRef(access);
    const check = ref === undefined ? undefined : accessCheck(ref);
    if (check === undefined) return access;
    const gatedCheck: Authorize = (context) => scoped(async () => check(gated(context)));
    // A policy stays the one the surface registry knows by name.
    const policy = ref === undefined ? undefined : accessPolicy(ref);
    return policy === undefined ? legacyAccess(gatedCheck) : policyRef(policy, gatedCheck);
  };

  /** `rules` under the plugin's own names; what is no list of rules is the registrar's to refuse. */
  const ownRules = <R>(rules: R): R => {
    if (!Array.isArray(rules)) return rules;
    const listed: readonly unknown[] = rules;
    const copies = listed.map((rule): unknown => {
      if (!isRecord(rule)) return rule;
      // Read once: the name checked here is the name the registrar receives.
      const copy = { ...rule };
      const name = copy['name'];
      if (typeof name === 'string' && !name.startsWith(`${gate.id}.`)) {
        throw new PluginErrors.Error('rate_limit_refused', {
          plugin: gate.id,
          rule: isIdentifier(name) ? name : '_',
        });
      }
      return copy;
    });
    return copies as R;
  };

  return Object.freeze({
    add(spec) {
      demand('http.routes');
      if (spec === null || typeof spec !== 'object') {
        routes.add(spec);
        return;
      }
      // Read once: what is checked here is what the registrar receives.
      const { handler } = spec;
      const own: RouteSpec = { ...spec, handler };
      if (own.surface === 'admin') demand('admin.pages');
      const middleware: unknown = own.middleware;
      const wrapped: RouteSpec = {
        ...own,
        access: gatedAccess(own.access),
        ...(own.rateLimit === undefined ? {} : { rateLimit: ownRules(own.rateLimit) }),
        // The registrar refuses a handler or a middleware list of the wrong
        // shape, so one is passed on as it is.
        ...(typeof handler === 'function'
          ? { handler: (context) => answer(() => handler.call(spec, gated(context))) }
          : {}),
        ...(Array.isArray(middleware) && middleware.every((entry) => typeof entry === 'function')
          ? {
              middleware: (own.middleware ?? []).map(
                (entry) => (context, next) => answer(() => entry(gated(context), next)),
              ),
            }
          : {}),
      };
      routes.add(wrapped);
    },
    mount() {
      throw new PluginErrors.Error('mount_refused', { plugin: gate.id });
    },
    guard(guard) {
      demand('http.guard');
      routes.guard(
        typeof guard === 'function' ? (request, info) => answer(() => guard(request, info)) : guard,
      );
    },
    transform(kinds, transform) {
      demand('http.transform');
      routes.transform(
        kinds,
        typeof transform === 'function'
          ? (response, context) => {
              const given = withBodyProducedIn(response, captureScope(), scoped);
              return answer(() => transform(given, gated(context)));
            }
          : transform,
      );
    },
  } satisfies HttpRoutes);
}
