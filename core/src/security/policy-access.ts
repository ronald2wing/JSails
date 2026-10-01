/**
 * A policy's action as a route's access: {@link policyAccess}.
 *
 * The reference's check is the policy's gate, so the access chain answers it
 * as it answers every check: a denial is 401 for nobody and 403 for somebody,
 * and a rule that failed is `access.fault` (503, no-store) with
 * `policy.rule_failed` reported. An action whose rule admits everyone gives a
 * public reference with that rule's reason. The surface registry reads the
 * policy behind a reference, and refuses a second policy of the same name.
 */

import { isPublicAccess, policyRef, type AccessRef } from '../api/access-ref.js';
import { decideGate } from './policy-decisions.js';
import { PolicyErrors, policySlot } from './policy-errors.js';
import { policyRules, type Policy, type PolicyAction } from './policy.js';

/**
 * The access of a route that does `action` of `policy`.
 *
 * @throws `policy.unknown_action` for an action the policy does not declare.
 * @public
 */
export function policyAccess<A extends string>(
  policy: Policy<never, A>,
  action: PolicyAction | NoInfer<A>,
): AccessRef {
  const rule = policyRules(policy).gate[action];
  if (rule === undefined) {
    throw new PolicyErrors.Error('unknown_action', {
      policy: policy.name,
      action: policySlot(action),
    });
  }
  if (isPublicAccess(rule)) return policyRef(policy, rule);
  return policyRef(policy, async (context) => {
    const decision = await decideGate(policy, action, context);
    if (decision.outcome === 'fault') throw decision.error;
    return decision.outcome === 'allow';
  });
}
