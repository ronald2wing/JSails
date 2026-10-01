/**
 * Type fixtures for the actor on every context: the compiler is the test
 * (a `@ts-expect-error` that stops erroring fails the build), so nothing here
 * runs. A request's actor narrows to a user with typed roles and claims, the
 * anonymous actor has no id to read, a command acts as a service principal,
 * and a rule written for a user cannot be handed a service actor or an
 * unnarrowed one.
 */

import type { CommandInvocation } from '../../src/cli/descriptor.js';
import type { BaseContext } from '../../src/contracts/base-context.js';
import type { RequestContext } from '../../src/contracts/http.js';
import type { JsonValue } from '../../src/json/shape.js';
import {
  isUser,
  type Actor,
  type Anonymous,
  type ServicePrincipal,
  type UserPrincipal,
} from '../../src/security/principal.js';

/** Compiles only when `value` is exactly assignable to `T`. */
function expectType<T>(value: T): T {
  return value;
}

/** A rule written for a signed-in person. */
type UserRule = (actor: UserPrincipal) => boolean;

export function requestActor(context: RequestContext): void {
  expectType<BaseContext>(context);
  expectType<Actor>(context.actor);
  // @ts-expect-error An unnarrowed actor may be anonymous or the system: it has no roles.
  expectType<unknown>(context.actor.roles);
  if (context.actor.kind === 'user') {
    expectType<readonly string[]>(context.actor.roles);
    expectType<string>(context.actor.id);
    expectType<Readonly<Record<string, JsonValue>>>(context.actor.claims);
    expectType<'cookie' | 'token'>(context.actor.credential.kind);
  }
  if (isUser(context.actor)) expectType<UserPrincipal>(context.actor);
}

export function anonymousHasNoId(actor: Anonymous): void {
  // @ts-expect-error Anonymous is nobody: there is no id to mistake for a user's.
  expectType<unknown>(actor.id);
  expectType<'anonymous'>(actor.kind);
}

export function userRules(rule: UserRule, context: RequestContext, run: CommandInvocation): void {
  expectType<ServicePrincipal>(run.actor);
  // @ts-expect-error A command acts as the system, never as a user.
  rule(run.actor);
  // @ts-expect-error A request's actor must be narrowed to a user first.
  rule(context.actor);
  if (context.actor.kind === 'user') rule(context.actor);
}
