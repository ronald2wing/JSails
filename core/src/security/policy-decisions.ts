/**
 * Policy decisions: the one reader of a policy's rules.
 *
 * {@link decideGate} answers about the actor alone, in a fixed order: the
 * actor is one core built; a public rule admits; an anonymous actor does not
 * pass any other; the credential's kind is one the surface accepts; its
 * scopes cover `<policy>:<action>`; the policy's `requires` hold; the tenant
 * is active and the actor belongs to it; and the rule answers exactly `true`.
 * {@link decideRecord} answers about one row, after the gate: the scope in
 * memory, then the record rule. {@link decideField} answers about one field.
 *
 * A public rule admits whoever asks as a member of the public, so the gate
 * proves nothing about a signed-in caller. The decisions after it therefore
 * hold the actor to the same conditions (credential, scopes, `requires`,
 * tenant) for the action, and decide an actor that does not meet them as
 * anonymous: a token without the scope reads what anyone may, and never its
 * user's own rows or fields.
 *
 * Every decision is `allow`, `deny` with a reason, or `fault`: a rule that
 * threw, rejected or answered with something that is no scope. A fault is
 * never an allow; its error (`policy.rule_failed`, with the cause) is for the
 * operator, and the caller is told only that access could not be decided.
 * Nothing here throws, or leaves a rejection behind, apart from being handed
 * something that is no policy.
 */

import { isPublicAccess } from '../api/access-ref.js';
import type { CredentialKind } from './credentials.js';
import { PolicyErrors, policySlot, type PolicyStage } from './policy-errors.js';
import {
  isUnscoped,
  policyRules,
  type AnyPolicy,
  type Policy,
  type PolicyAction,
  type RecordAction,
} from './policy.js';
import { exactly, ruleAllows, type PolicyContext, type PolicyTenant } from './policy-rules.js';
import { anonymousActor, isActor, type Actor, type UserPrincipal } from './principal.js';
import { evaluateRowScope, isRowScope, type RowScope } from './row-scope.js';

/**
 * Why a gate denied: nobody is signed in; the credential is of a kind the
 * surface does not accept, or its scopes do not cover the action; the email
 * is unverified; there was no second factor; the authentication is too old;
 * the tenant does not admit the actor; or the rule did not allow.
 *
 * @public
 */
export type GateDenial =
  | 'unauthenticated'
  | 'credential'
  | 'token_scope'
  | 'unverified'
  | 'mfa'
  | 'step_up'
  | 'tenant'
  | 'rule';

/**
 * Why a record was denied: it is not in the actor's scope (which is answered
 * as if it did not exist), or its rule did not allow.
 *
 * @public
 */
export type RecordDenial = 'scope' | 'record';

/**
 * A decision: allowed; denied, with the reason; or not decided, with the
 * operator's error.
 *
 * @public
 */
export type PolicyDecision<Reason extends string> =
  | { readonly outcome: 'allow' }
  | { readonly outcome: 'deny'; readonly reason: Reason }
  | { readonly outcome: 'fault'; readonly error: Error };

/**
 * The rows a policy lets an actor reach, or the failure to compute them.
 *
 * @public
 */
export type ScopeDecision<R> =
  | { readonly outcome: 'scope'; readonly scope: RowScope<R> }
  | { readonly outcome: 'unscoped'; readonly reason: string }
  | { readonly outcome: 'none' }
  | { readonly outcome: 'fault'; readonly error: Error };

/**
 * Options of a decision: the same for the gate and for every decision after
 * it about the same unit of work.
 *
 * @public
 */
export interface DecisionOptions {
  /** The credential kinds accepted here; absent, the caller already checked them. */
  readonly credentials?: readonly CredentialKind[];
  /** The current time in epoch milliseconds, for `freshWithinMs`. */
  readonly now?: number;
}

const ALLOW = Object.freeze({ outcome: 'allow' });

function deny<Reason extends string>(reason: Reason): PolicyDecision<Reason> {
  return Object.freeze({ outcome: 'deny', reason });
}

type Fault = Extract<PolicyDecision<never>, { readonly outcome: 'fault' }>;

function ruleFailed(policy: AnyPolicy, action: string, stage: PolicyStage, cause?: unknown): Fault {
  const error = new PolicyErrors.Error(
    'rule_failed',
    { policy: policy.name, action: policySlot(action), stage },
    cause === undefined ? {} : { cause },
  );
  return Object.freeze({ outcome: 'fault', error });
}

function unknownAction(policy: AnyPolicy, action: string): Fault {
  const error = new PolicyErrors.Error('unknown_action', {
    policy: policy.name,
    action: policySlot(action),
  });
  return Object.freeze({ outcome: 'fault', error });
}

/**
 * Whether the actor of `ctx` may attempt `action` of `policy` at all. A public
 * rule admits without asking anything about the actor.
 *
 * @public
 */
export async function decideGate<A extends string>(
  policy: Policy<never, A>,
  action: PolicyAction | NoInfer<A>,
  ctx: PolicyContext,
  options: DecisionOptions = {},
): Promise<PolicyDecision<GateDenial>> {
  const rule = policyRules(policy).gate[action];
  if (rule === undefined) return unknownAction(policy, action);
  const actor: unknown = ctx.actor;
  if (!isActor(actor)) return ruleFailed(policy, action, 'actor');
  if (isPublicAccess(rule)) return ALLOW;
  let stage: PolicyStage = 'tenant';
  try {
    const unmet = await unmetCondition(policy, action, actor, ctx, options);
    if (unmet !== undefined) return deny(unmet);
    stage = 'gate';
    return (await ruleAllows(rule, actor, ctx)) ? ALLOW : deny('rule');
  } catch (error) {
    return ruleFailed(policy, action, stage, error);
  }
}

/**
 * The first condition of `policy` for `action` that `actor` does not meet, if
 * any; a throw is the tenant's, whose membership could not be read.
 */
async function unmetCondition(
  policy: AnyPolicy,
  action: string,
  actor: Actor,
  ctx: PolicyContext,
  options: DecisionOptions,
): Promise<GateDenial | undefined> {
  if (actor.kind === 'anonymous') return 'unauthenticated';
  const missing = actor.kind === 'user' ? missingProof(policy, action, actor, options) : undefined;
  if (missing !== undefined) return missing;
  return (await tenantAdmits(policy, actor, ctx.tenant ?? undefined)) ? undefined : 'tenant';
}

interface DecidedAs {
  readonly outcome: 'as';
  readonly ctx: PolicyContext;
}

/**
 * The context the decisions after the gate read: `ctx` for an actor that
 * meets the conditions for `action`, and otherwise an anonymous one.
 */
async function decidedAs(
  policy: AnyPolicy,
  action: string,
  ctx: PolicyContext,
  options: DecisionOptions,
): Promise<DecidedAs | Fault> {
  const actor: unknown = ctx.actor;
  if (!isActor(actor)) return ruleFailed(policy, action, 'actor');
  if (actor.kind === 'anonymous') return { outcome: 'as', ctx };
  try {
    const unmet = await unmetCondition(policy, action, actor, ctx, options);
    return { outcome: 'as', ctx: unmet === undefined ? ctx : publicContext(ctx) };
  } catch (error) {
    return ruleFailed(policy, action, 'tenant', error);
  }
}

/**
 * `ctx` for a member of the public. It is built afresh, not copied: a rule
 * reads the actor from the context as well, and the tenant's membership is
 * the actor's.
 */
export function publicContext(ctx: PolicyContext): PolicyContext {
  const { trace, tenant } = ctx;
  return Object.freeze({
    actor: anonymousActor,
    trace,
    ...(tenant === undefined || tenant === null
      ? {}
      : {
          tenant: Object.freeze({ id: tenant.id, status: tenant.status, membership: () => null }),
        }),
  });
}

/** What `actor` has not proven of what the policy and `action` ask, if anything. */
function missingProof(
  policy: AnyPolicy,
  action: string,
  actor: UserPrincipal,
  options: DecisionOptions,
): GateDenial | undefined {
  const { credential } = actor;
  if (options.credentials !== undefined && !options.credentials.includes(credential.kind)) {
    return 'credential';
  }
  const { verified, mfa, freshWithinMs, scopes: required = [] } = policy.requires;
  const granted = credential.scopes;
  if (granted !== '*') {
    const covered =
      granted.includes(`${policy.name}:${action}`) || granted.includes(`${policy.name}:*`);
    if (!covered || !required.every((scope) => granted.includes(scope))) return 'token_scope';
  }
  if (verified === true && !actor.emailVerified) return 'unverified';
  if (mfa === true && !actor.mfa) return 'mfa';
  if (freshWithinMs !== undefined) {
    const age = (options.now ?? Date.now()) - actor.authenticatedAt;
    // Not `age > freshWithinMs`: an age that is not a number is not fresh.
    if (!(age <= freshWithinMs)) return 'step_up';
  }
  return undefined;
}

/** Whether `tenant`, or having none, lets `actor` through. */
export async function tenantAdmits(
  policy: AnyPolicy,
  actor: Exclude<Actor, { readonly kind: 'anonymous' }>,
  tenant: PolicyTenant | undefined,
): Promise<boolean> {
  if (tenant !== undefined && tenant.status !== 'active') return false;
  if (actor.kind === 'service') return true;
  const bound = actor.credential.tenantId;
  if (bound !== undefined && bound !== tenant?.id) return false;
  if (policy.tenant === 'none') return true;
  if (tenant === undefined) return policy.tenant !== 'member';
  const membership = await tenant.membership();
  return membership !== null && typeof membership === 'object';
}

/**
 * The rows the actor of `ctx`, already admitted by the gate of `action`, may
 * reach: those of an anonymous actor when it does not meet the policy's
 * conditions for `action`.
 *
 * @public
 */
export async function decideScope<R, A extends string>(
  policy: Policy<R, A>,
  action: PolicyAction | NoInfer<A>,
  ctx: PolicyContext,
  options: DecisionOptions = {},
): Promise<ScopeDecision<R>> {
  if (!(action in policyRules(policy).gate)) return unknownAction(policy, action);
  const decided = await decidedAs(policy, action, ctx, options);
  return decided.outcome === 'fault' ? decided : scopeFor<R>(policy, action, decided.ctx);
}

/** What the scope rule of `policy` answers for the actor of `ctx`. */
async function scopeFor<R>(
  policy: AnyPolicy,
  action: string,
  ctx: PolicyContext,
): Promise<ScopeDecision<R>> {
  try {
    const result: unknown = policyRules(policy).scope(ctx.actor, ctx);
    if (result === 'none') return Object.freeze({ outcome: 'none' });
    if (isUnscoped(result)) {
      return Object.freeze({ outcome: 'unscoped', reason: result.unscoped });
    }
    if (isRowScope(result)) {
      return Object.freeze({ outcome: 'scope', scope: result });
    }
    // An async rule is no scope rule, but its rejection is why it failed, and
    // left alone it would end the process.
    await result;
  } catch (error) {
    return ruleFailed(policy, action, 'scope', error);
  }
  return ruleFailed(policy, action, 'scope');
}

/**
 * Whether the actor of `ctx`, already admitted by the gate, may do `action`
 * to `record`: the row is in its scope (a `null` or `undefined` record is in
 * none), and the action's record rule, if there is one, answers exactly
 * `true`. Both are asked about an anonymous actor when the one of `ctx` does
 * not meet the policy's conditions for `action`. A list re-checks its rows
 * with `view`; a `create` checks the scope of the new row.
 *
 * @public
 */
export async function decideRecord<R, A extends string>(
  policy: Policy<R, A>,
  action: RecordAction<NoInfer<A>> | 'create',
  record: R | null | undefined,
  ctx: PolicyContext,
  options: DecisionOptions = {},
): Promise<PolicyDecision<RecordDenial>> {
  // A list has no row to decide: it re-checks each of its rows with `view`.
  if (!(action in policyRules(policy).gate) || (action as string) === 'list') {
    return unknownAction(policy, action);
  }
  const decided = await decidedAs(policy, action, ctx, options);
  return decided.outcome === 'fault' ? decided : recordFor(policy, action, record, decided.ctx);
}

/**
 * What the scope and the record rule of `policy` answer for the actor of
 * `ctx`, whose conditions are the caller's to check.
 */
export async function recordFor(
  policy: AnyPolicy,
  action: string,
  record: unknown,
  ctx: PolicyContext,
): Promise<PolicyDecision<RecordDenial>> {
  const scope = await scopeFor<unknown>(policy, action, ctx);
  if (scope.outcome === 'fault') return scope;
  if (scope.outcome === 'none' || typeof record !== 'object' || record === null) {
    return deny('scope');
  }
  let stage: PolicyStage = 'scope';
  try {
    if (scope.outcome === 'scope' && !evaluateRowScope(scope.scope, record)) return deny('scope');
    stage = 'record';
    const rule = policyRules(policy).record[action];
    if (rule === undefined) return ALLOW;
    return (await exactly(rule(ctx.actor, record, ctx))) ? ALLOW : deny('record');
  } catch (error) {
    return ruleFailed(policy, action, stage, error);
  }
}

/**
 * Whether the actor of `ctx`, already admitted by the gate of `action`, may
 * read or write `field` in doing it: a field without a rule is open, one with
 * a rule needs exactly `true`, asked about an anonymous actor when the one of
 * `ctx` does not meet the policy's conditions for `action`.
 *
 * @public
 */
export async function decideField<A extends string>(
  policy: Policy<never, A>,
  action: PolicyAction | NoInfer<A>,
  mode: 'read' | 'write',
  field: string,
  ctx: PolicyContext,
  options: DecisionOptions = {},
): Promise<PolicyDecision<'field'>> {
  const rules = policyRules(policy);
  if (!(action in rules.gate)) return unknownAction(policy, action);
  const rule = rules.fields[mode][field];
  if (rule === undefined || isPublicAccess(rule)) return ALLOW;
  const decided = await decidedAs(policy, action, ctx, options);
  if (decided.outcome === 'fault') return decided;
  try {
    return (await ruleAllows(rule, decided.ctx.actor, decided.ctx)) ? ALLOW : deny('field');
  } catch (error) {
    return ruleFailed(policy, action, 'field', error);
  }
}
