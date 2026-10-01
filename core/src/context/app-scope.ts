/**
 * Ambient application scope over the service registry.
 *
 * Code that runs for an application without its context in hand (a mail
 * helper, a translation call) must reach *this* application's services, never
 * a process-wide slot, so the registry rides in the execution context under a
 * key of its own, never propagated: a registry is a live object of this
 * process, and a job restored in a worker gets the worker's registry from the
 * runtime that runs it.
 *
 * The scope is opened once per unit of work (extension setup, a request, a
 * static-export render, a job handler) and holds the application's **live**
 * registry, not a snapshot: `runExtensions` populates the registry while the
 * setup scope is already open, so a copy would miss late `provide` calls. A
 * request and a job attempt set it in the one context they enter
 * ({@link appScopeEntry}); the other units open it with {@link withAppScope}.
 *
 * Nested scopes shadow outer ones (LIFO), which is what lets a job that runs
 * inside a request resolve services against the job's own registry without
 * disturbing the request scope.
 */

import type { ServiceRegistry } from '../extensions/services.js';
import { ContextErrors } from './context-errors.js';
import {
  contextEntry,
  createContextKey,
  getContext,
  withContext,
  type ContextEntry,
} from './execution-context.js';

/**
 * The active application scope: the registry ambient code resolves against.
 *
 * @public
 */
export interface AppScope {
  readonly services: ServiceRegistry;
}

const appScopeKey = createContextKey<AppScope>('jsails.app-scope');

/**
 * The context entry that makes `services` the application scope, for a unit
 * of work that builds its execution context in one step.
 */
export function appScopeEntry(services: ServiceRegistry): ContextEntry<unknown> {
  return contextEntry<unknown>(appScopeKey, Object.freeze({ services }));
}

/**
 * Run `fn` with `services` as the ambient application scope. The scope is active
 * for the synchronous body and every async continuation it awaits, and is
 * restored on return/throw. Nested calls shadow the outer scope.
 *
 * @public
 */
export function withAppScope<T>(services: ServiceRegistry, fn: () => T): T {
  return withContext(appScopeKey, Object.freeze({ services }), fn);
}

/**
 * Run `fn` with `scope` as the ambient application scope, or without one: the
 * scope a piece of work belongs to, when the code that resumes it runs in
 * another.
 */
export function runInAppScope<T>(scope: AppScope | undefined, fn: () => T): T {
  return withContext(appScopeKey, scope, fn);
}

/**
 * The active application scope, or `undefined` when no application work is in
 * progress (a top-level CLI script, pre-app code).
 *
 * @public
 */
export function currentAppScope(): AppScope | undefined {
  return getContext(appScopeKey);
}

/**
 * The services of the application this code runs for.
 *
 * @throws `context.no_app_scope` outside a unit of an application's work.
 *
 * @public
 */
export function currentServices(): ServiceRegistry {
  const scope = currentAppScope();
  if (scope === undefined) throw new ContextErrors.Error('no_app_scope');
  return scope.services;
}
