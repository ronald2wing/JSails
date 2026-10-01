/**
 * The examples a policy states for its record rules, run against them.
 *
 * An example is about an actor the gate admitted, so what the policy
 * `requires` of one is not asked. Its tenant is: it decides what the rules
 * see, and a denied example that only its tenant denies would say nothing
 * about them.
 */

import { isPublicAccess } from '../api/access-ref.js';
import { createRootTrace } from '../context/trace-context.js';
import { publicContext, recordFor, tenantAdmits } from './policy-decisions.js';
import { policyRules, type AnyPolicy, type PolicyExample } from './policy.js';
import type { PolicyContext, PolicyTenant } from './policy-rules.js';

/**
 * An example whose stated answer is not the policy's: the list it is in, its
 * index there, and what was decided. `scope` and `record` say which part
 * denied it; `tenant` says the gate would turn the actor away in the
 * example's tenant (or without one), so the rules are never asked.
 *
 * @public
 */
export interface PolicyExampleFailure {
  readonly list: 'allow' | 'deny';
  readonly index: number;
  readonly decided: 'allow' | 'tenant' | 'scope' | 'record' | 'fault';
}

/**
 * Run `policy`'s examples through its tenant, scope and record rules; an
 * empty list means every one is decided as stated. A rule that fails is never
 * a denial, and neither is a tenant the actor does not belong in.
 *
 * @public
 */
export async function checkPolicyExamples(
  policy: AnyPolicy,
): Promise<readonly PolicyExampleFailure[]> {
  const { examples } = policyRules(policy);
  const failures: PolicyExampleFailure[] = [];
  for (const list of ['allow', 'deny'] as const) {
    for (const [index, example] of examples[list].entries()) {
      const decided = await decidedExample(policy, example);
      const denied = decided === 'scope' || decided === 'record';
      if (list === 'allow' ? decided !== 'allow' : !denied) failures.push({ list, index, decided });
    }
  }
  return failures;
}

async function decidedExample(
  policy: AnyPolicy,
  example: PolicyExample<unknown, string>,
): Promise<PolicyExampleFailure['decided']> {
  const { actor, action, record } = example;
  const tenant = exampleTenant(example);
  let ctx: PolicyContext = {
    actor,
    trace: createRootTrace(),
    ...(tenant === undefined ? {} : { tenant }),
  };
  if (actor.kind !== 'anonymous' && !(await tenantAdmits(policy, actor, tenant))) {
    // A public action is decided as it is for anyone.
    if (!isPublicAccess(policyRules(policy).gate[action])) return 'tenant';
    ctx = publicContext(ctx);
  }
  const decision = await recordFor(policy, action, record, ctx);
  return decision.outcome === 'deny' ? decision.reason : decision.outcome;
}

function exampleTenant({ tenant }: PolicyExample<unknown, string>): PolicyTenant | undefined {
  if (tenant === undefined) return undefined;
  const { id, role } = tenant;
  return Object.freeze({
    id,
    status: 'active',
    membership: () => (role === undefined ? null : Object.freeze({ role })),
  });
}
