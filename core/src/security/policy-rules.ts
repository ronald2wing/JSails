/**
 * Policy rules: what an action's gate, or a field, asks about the actor.
 *
 * A rule is a function, and then it is asked about signed-in people only, or
 * one of the built rules here. Each kind is only ever asked about the actors
 * it names, so a rule never sees an anonymous actor and `() => true` cannot
 * admit one: `publicAccess(reason)` is the only rule that does, and it is no
 * part of a combination.
 *
 * A rule allows only by answering exactly `true`. Anything else denies, and a
 * throw or a rejection, wherever it is in a combination, is a failed decision
 * (`policy-decisions.ts`), never an answer.
 *
 * Browser-safe: no runtime imports beyond the actor module and the errors.
 */

import { isPublicAccess, type PublicAccess } from '../api/access-ref.js';
import type { Awaitable } from '../contracts/awaitable.js';
import type { BaseContext } from '../contracts/base-context.js';
import { invalidPolicy } from './policy-errors.js';
import type { Actor, ServicePrincipal, UserPrincipal } from './principal.js';

/**
 * The tenant a decision is made in: what the app's tenant resolver found for
 * the host the request was addressed to. No context the framework builds
 * carries one yet, and the tenant `runWithTenant` binds is not one: only code
 * that decides for itself can put a tenant on the context it passes.
 *
 * @public
 */
export interface PolicyTenant {
  readonly id: string;
  /** Only an `active` tenant admits anyone but a public rule's caller. */
  readonly status: string;
  /** The actor's membership, or `null` for a user who is not a member. */
  membership(): Awaitable<{ readonly role: string } | null>;
}

/**
 * What a policy decides from: the context of the unit of work, and the tenant
 * it is in if there is one.
 *
 * @public
 */
export interface PolicyContext extends BaseContext {
  readonly tenant?: PolicyTenant | null;
}

/**
 * A rule about a signed-in person: allows by answering exactly `true`.
 *
 * @public
 */
export type UserRule = (actor: UserPrincipal, ctx: PolicyContext) => Awaitable<boolean>;

/**
 * What a rule asks, as data: a reviewer and the access matrix read it.
 *
 * @public
 */
export type RuleDescription =
  | { readonly kind: 'public'; readonly reason: string }
  | { readonly kind: 'check' | 'system' }
  | { readonly kind: 'role' | 'tenant-role'; readonly role: string }
  | { readonly kind: 'signature'; readonly verifier: string }
  | { readonly kind: 'any' | 'all'; readonly of: readonly RuleDescription[] };

declare const ruleBrand: unique symbol;

/**
 * A rule one of the helpers built ({@link role}, {@link tenantRole},
 * {@link systemOnly}, {@link signedBy}, {@link anyOf}, {@link allOf}).
 *
 * @public
 */
export interface PolicyRule {
  readonly [ruleBrand]: true;
  readonly description: RuleDescription;
}

/**
 * A rule about the actor: a function about a signed-in person, or a built one.
 *
 * @public
 */
export type GateRule = UserRule | PolicyRule;

/** How a built rule answers, for any actor; exactly `true` allows. */
type Answer = (actor: Actor, ctx: PolicyContext) => Awaitable<unknown>;

const answers = new WeakMap<object, Answer>();

function built(description: RuleDescription, answer: Answer): PolicyRule {
  const rule = Object.freeze({ description: Object.freeze(description) }) as PolicyRule;
  answers.set(rule, answer);
  return rule;
}

function forUsers(description: RuleDescription, rule: UserRule): PolicyRule {
  return built(description, (actor, ctx) => actor.kind === 'user' && rule(actor, ctx));
}

function forServices(
  description: RuleDescription,
  rule: (actor: ServicePrincipal) => boolean,
): PolicyRule {
  return built(description, (actor) => actor.kind === 'service' && rule(actor));
}

function checkedName(value: unknown): string {
  return typeof value === 'string' && value !== ''
    ? value
    : invalidPolicy(undefined, 'invalid_rule');
}

/**
 * A user holding the application role `name`.
 *
 * @throws `policy.invalid_definition` for an empty name.
 * @public
 */
export function role(name: string): PolicyRule {
  const checked = checkedName(name);
  return forUsers({ kind: 'role', role: checked }, (actor) => actor.roles.includes(checked));
}

/**
 * A user who is a member of the decision's tenant (`ctx.tenant`) with the
 * role `name`; without a tenant it allows nobody.
 *
 * @throws `policy.invalid_definition` for an empty name.
 * @public
 */
export function tenantRole(name: string): PolicyRule {
  const checked = checkedName(name);
  return forUsers({ kind: 'tenant-role', role: checked }, async (_actor, ctx) => {
    const membership = await ctx.tenant?.membership();
    return membership?.role === checked;
  });
}

/**
 * The system itself: a job, a command, a sweep.
 *
 * @public
 */
export function systemOnly(): PolicyRule {
  return forServices({ kind: 'system' }, (actor) => actor.via === 'system');
}

/**
 * A caller whose request `verifier` proved by its signature.
 *
 * @throws `policy.invalid_definition` for a verifier without an id.
 * @public
 */
export function signedBy(verifier: { readonly id: string }): PolicyRule {
  const id = checkedName(verifier.id);
  return forServices(
    { kind: 'signature', verifier: id },
    (actor) => actor.via === 'signature' && actor.id === id,
  );
}

/**
 * Allows when any of `rules` does, asked in order until one does.
 *
 * @throws `policy.invalid_definition` for no rules, or a value that is not one.
 * @public
 */
export function anyOf(...rules: readonly [GateRule, ...GateRule[]]): PolicyRule {
  return built({ kind: 'any', of: combined(rules) }, async (actor, ctx) => {
    for (const rule of rules) if (await ruleAllows(rule, actor, ctx)) return true;
    return false;
  });
}

/**
 * Allows when every one of `rules` does, asked in order until one does not.
 *
 * @throws `policy.invalid_definition` for no rules, or a value that is not one.
 * @public
 */
export function allOf(...rules: readonly [GateRule, ...GateRule[]]): PolicyRule {
  return built({ kind: 'all', of: combined(rules) }, async (actor, ctx) => {
    for (const rule of rules) if (!(await ruleAllows(rule, actor, ctx))) return false;
    return true;
  });
}

function combined(rules: readonly GateRule[]): readonly RuleDescription[] {
  if (rules.length === 0 || !rules.every(isGateRule)) {
    return invalidPolicy(undefined, 'invalid_rule');
  }
  return Object.freeze(rules.map(describeRule));
}

/** Whether `value` is a {@link GateRule}: a function, or a rule built here. */
export function isGateRule(value: unknown): value is GateRule {
  return typeof value === 'function' || isBuiltRule(value);
}

function isBuiltRule(value: unknown): value is PolicyRule {
  return typeof value === 'object' && value !== null && answers.has(value);
}

/** What `rule` asks. */
export function describeRule(rule: GateRule | PublicAccess): RuleDescription {
  if (isPublicAccess(rule)) return Object.freeze({ kind: 'public', reason: rule.reason });
  return typeof rule === 'function' ? Object.freeze({ kind: 'check' }) : rule.description;
}

/**
 * Whether `rule` answers exactly `true` for `actor`; a throw or a rejection
 * is the caller's.
 */
export async function ruleAllows(
  rule: GateRule,
  actor: Actor,
  ctx: PolicyContext,
): Promise<boolean> {
  if (typeof rule === 'function') return actor.kind === 'user' && (await exactly(rule(actor, ctx)));
  const answer = answers.get(rule);
  return answer !== undefined && exactly(answer(actor, ctx));
}

/** Whether an answer, awaited, is exactly `true`. */
export async function exactly(answer: unknown): Promise<boolean> {
  return (await answer) === true;
}
