/**
 * The policy codes, `policy.*`: a definition that cannot be built, a rule
 * that failed instead of deciding, and an action a policy does not declare.
 *
 * All are operator-audience: what a client sees of a failed rule is the
 * access chain's `access.fault` (503).
 */

import { isIdentifier } from '../errors/context-schema.js';
import { defineErrors, type ErrorRegistry } from '../errors/registry.js';

const POLICY_ERRORS = {
  invalid_definition: {
    kind: 'invalid',
    message: 'policy {policy} is invalid: {problem}',
    context: {
      policy: 'identifier',
      problem: [
        'invalid_name',
        'unknown_field',
        'invalid_requires',
        'invalid_tenant',
        'invalid_gate',
        'invalid_scope',
        'invalid_record',
        'invalid_fields',
        'invalid_examples',
        'missing_examples',
        'invalid_rule',
      ],
    },
    suggestion:
      'state a lower-case name, a gate for list, view, create, update and delete, and a scope; every record rule needs an allow and a deny example',
  },
  rule_failed: {
    kind: 'unavailable',
    message: 'a rule of policy {policy} failed for action {action} (its {stage})',
    context: {
      policy: 'identifier',
      action: 'identifier',
      stage: ['actor', 'tenant', 'gate', 'scope', 'record', 'field'],
    },
  },
  unknown_action: {
    kind: 'internal',
    message: 'policy {policy} declares no action {action}',
    context: { policy: 'identifier', action: 'identifier' },
  },
} as const;

/**
 * The policy codes, `policy.*`: a policy that cannot be built, a rule that
 * failed instead of deciding, and an action the policy does not declare.
 *
 * @public
 */
export const PolicyErrors: ErrorRegistry<'policy', typeof POLICY_ERRORS> = defineErrors(
  'policy',
  POLICY_ERRORS,
);

/** What is wrong with a policy definition. */
export type PolicyProblem = (typeof POLICY_ERRORS.invalid_definition.context.problem)[number];

/** Which part of a decision failed. */
export type PolicyStage = (typeof POLICY_ERRORS.rule_failed.context.stage)[number];

/** `name` as an `identifier` slot: one that is not reads as `unnamed`. */
export function policySlot(name: unknown): string {
  return typeof name === 'string' && isIdentifier(name) ? name : 'unnamed';
}

/** Refuse the definition of policy `name`. */
export function invalidPolicy(name: unknown, problem: PolicyProblem): never {
  throw new PolicyErrors.Error('invalid_definition', { policy: policySlot(name), problem });
}
