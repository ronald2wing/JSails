/**
 * Policy: one definition of who may do what to which rows.
 *
 * ```ts
 * export const posts = definePolicy<Post, 'publish'>({
 *   name: 'posts',
 *   requires: { verified: true },
 *   gate: {
 *     list: publicAccess('the blog is public'),
 *     view: publicAccess('the blog is public'),
 *     create: role('author'),
 *     update: role('author'),
 *     delete: role('author'),
 *     publish: role('editor'),
 *   },
 *   scope: (actor) =>
 *     isUser(actor)
 *       ? rowScope.or(rowScope.eq('status', 'live'), rowScope.eq('authorId', actor.id))
 *       : rowScope.eq('status', 'live'),
 *   record: { update: owner('authorId'), delete: owner('authorId') },
 *   examples: { allow: [...], deny: [...] },
 * });
 * ```
 *
 * - `gate` answers about the actor alone, before anything is loaded, for
 *   every action. A rule admits only by answering exactly `true`
 *   (`policy-rules.ts`), after the policy's `requires` and tenant hold. A
 *   public rule admits anyone; a signed-in actor for whom they do not hold is
 *   then decided as anonymous by everything below.
 * - `scope` is required: the rows the actor may reach, as a
 *   {@link RowScope} a database and the process both decide
 *   (`row-scope.ts`), `unscoped(reason)`, or `'none'`.
 * - `record` adds a rule about one row already in scope. It needs examples,
 *   an allowed and a denied one per action, because nothing else shows what a
 *   function decides.
 * - `fields` names the rule an actor must pass to read or write a field.
 *
 * {@link definePolicy} checks the definition once and returns a frozen policy
 * whose rules only the decision module (`policy-decisions.ts`) reads. `name`
 * prefixes the scopes of API tokens (`posts:update`, `posts:*`), so an app
 * has one policy of each name.
 *
 * Browser-safe: no Node or HTTP runtime dependency.
 */

import { isPublicAccess, oneLineReason, type PublicAccess } from '../api/access-ref.js';
import type { Awaitable } from '../contracts/awaitable.js';
import { isPlainObject } from '../json/shape.js';
import { invalidPolicy, type PolicyProblem } from './policy-errors.js';
import {
  describeRule,
  isGateRule,
  type GateRule,
  type PolicyContext,
  type RuleDescription,
} from './policy-rules.js';
import { isActor, type Actor } from './principal.js';
import { rowScope, type RowScope, type RowScopeField } from './row-scope.js';

/**
 * The actions every policy gates.
 *
 * @public
 */
export type PolicyAction = 'list' | 'view' | 'create' | 'update' | 'delete';

/**
 * The actions a record rule decides: those about one row that exists.
 *
 * @public
 */
export type RecordAction<A extends string = never> = 'view' | 'update' | 'delete' | A;

/**
 * Every row, with the reason that is safe.
 *
 * @public
 */
export interface Unscoped {
  readonly unscoped: string;
}

/**
 * The rows an actor may reach: a scope, every row with a reason, or none.
 *
 * @public
 */
export type ScopeResult<R> = RowScope<R> | Unscoped | 'none';

/**
 * Computes the rows `actor` may reach. It is synchronous: what it needs is on
 * the actor and the context. A promise is no scope: the decision faults.
 *
 * @public
 */
export type ScopeRule<R> = (actor: Actor, ctx: PolicyContext) => ScopeResult<R>;

/**
 * Decides one row in the actor's scope: allows by answering exactly `true`.
 *
 * @public
 */
export type RecordRule<R> = (actor: Actor, record: R, ctx: PolicyContext) => Awaitable<boolean>;

declare const ownedRow: unique symbol;

/**
 * Rows whose column holds the actor's id: a scope and a record rule in one.
 *
 * @public
 */
export interface OwnerRule<R> {
  readonly owner: string;
  readonly [ownedRow]?: (row: R) => void;
}

/**
 * The columns of `R` that can hold an actor's id.
 *
 * @public
 */
export type OwnerField<R> = {
  [K in RowScopeField<R>]: string extends R[K] ? K : never;
}[RowScopeField<R>];

/**
 * What an actor must have proven before a rule is asked: a verified email, a
 * second factor, an authentication at most `freshWithinMs` old, and scopes
 * its credential grants besides the action's own. A service actor has none
 * of these and is not asked for them.
 *
 * @public
 */
export interface PolicyRequires {
  readonly verified?: boolean;
  readonly mfa?: boolean;
  readonly freshWithinMs?: number;
  readonly scopes?: readonly string[];
}

/**
 * The rules of named fields; a field without one is open to whoever the gate
 * admits.
 *
 * @public
 */
export type FieldRules<R> = { readonly [K in keyof R & string]?: GateRule | PublicAccess };

/**
 * The columns of a row an example states. Those it leaves out are absent,
 * and an absent column is in no scope that names it.
 *
 * @public
 */
export type ExampleRecord<R> = {
  readonly [K in keyof R as R[K] extends (...args: never[]) => unknown ? never : K]?: R[K];
};

/**
 * The active tenant an example is decided in, and the role of the example's
 * actor there; without one the actor is no member of it.
 *
 * @public
 */
export interface ExampleTenant {
  readonly id: string;
  readonly role?: string;
}

/**
 * An actor, an action and a row, with the answer stated by the list it is in.
 * A policy whose rules read `ctx.tenant` states the tenant too.
 *
 * @public
 */
export interface PolicyExample<R, A extends string = never> {
  readonly actor: Actor;
  readonly action: RecordAction<A>;
  readonly record: ExampleRecord<R>;
  readonly tenant?: ExampleTenant;
}

/**
 * What a policy's record rules allow and deny.
 *
 * @public
 */
export interface PolicyExamples<R, A extends string = never> {
  readonly allow: readonly PolicyExample<R, A>[];
  readonly deny: readonly PolicyExample<R, A>[];
}

interface PolicyBase<R, A extends string> {
  /** Unique in the app: lower-case letters, digits, `.`, `_` and `-`. */
  readonly name: string;
  readonly requires?: PolicyRequires;
  /**
   * What is asked of the decision's tenant, `ctx.tenant`: `'member'` needs one
   * the actor is a member of; `'none'` asks for no membership. Absent,
   * membership is needed when there is a tenant. Nothing in the framework
   * provides that tenant yet (`PolicyTenant`).
   */
  readonly tenant?: 'member' | 'none';
  readonly gate: { readonly [K in PolicyAction | A]: GateRule | PublicAccess };
  readonly scope: ScopeRule<R> | OwnerRule<R>;
  readonly fields?: { readonly read?: FieldRules<R>; readonly write?: FieldRules<R> };
}

/**
 * What {@link definePolicy} takes. `record` and `examples` come together.
 *
 * @public
 */
export type PolicyDefinition<R, A extends string = never> = PolicyBase<R, A> &
  (
    | { readonly record?: undefined; readonly examples?: undefined }
    | {
        readonly record: { readonly [K in RecordAction<A>]?: RecordRule<R> | OwnerRule<R> };
        readonly examples: PolicyExamples<R, A>;
      }
  );

declare const policyBrand: unique symbol;

/**
 * A policy about rows `R` with the custom actions `A`: what it asks, as data.
 * Its rules are read only by the decisions (`decideGate`, `decideRecord`).
 *
 * @public
 */
export interface Policy<R = never, A extends string = never> {
  readonly [policyBrand]: (row: R) => A;
  readonly name: string;
  readonly requires: PolicyRequires;
  readonly tenant?: 'member' | 'none';
  /** What each action's gate asks. */
  readonly gate: { readonly [K in PolicyAction | A]: RuleDescription };
  /** The actions with a record rule. */
  readonly record: readonly RecordAction<A>[];
  /** The fields with a rule of their own. */
  readonly fields: { readonly read: readonly string[]; readonly write: readonly string[] };
}

/**
 * Any policy, whatever its rows and actions.
 *
 * @public
 */
export type AnyPolicy = Policy<never, string>;

/** A policy's rules, as the decisions read them; keyed without a prototype. */
export interface PolicyRules {
  readonly gate: Readonly<Record<string, GateRule | PublicAccess>>;
  readonly scope: ScopeRule<never>;
  readonly record: Readonly<Record<string, RecordRule<unknown>>>;
  readonly fields: Readonly<
    Record<'read' | 'write', Readonly<Record<string, GateRule | PublicAccess>>>
  >;
  readonly examples: PolicyExamples<unknown, string>;
}

const policies = new WeakMap<object, PolicyRules>();

/**
 * Every row is in scope; `reason` says why that is safe.
 *
 * @throws `policy.invalid_definition` for a reason that is empty, longer than
 *   200 characters, or spans lines.
 * @public
 */
export function unscoped(reason: string): Unscoped {
  const valid = oneLineReason(reason);
  if (valid === undefined) return invalidPolicy(undefined, 'invalid_scope');
  const result: Unscoped = Object.freeze({ unscoped: valid });
  unscopedResults.add(result);
  return result;
}

const unscopedResults = new WeakSet<object>();

/** Whether `value` is a result {@link unscoped} built. */
export function isUnscoped(value: unknown): value is Unscoped {
  return typeof value === 'object' && value !== null && unscopedResults.has(value);
}

type OwnedRow = Readonly<Record<string, string>>;

const owners = new WeakMap<object, string>();

/**
 * Rows whose `field` holds the actor's id. As a policy's `scope` it is those
 * rows for a user and none for anyone else; as a record rule it allows the
 * user who owns the row.
 *
 * @throws `row_scope.invalid_scope` for a name that is not a column's.
 * @public
 */
export function owner<R>(field: OwnerField<R>): OwnerRule<R> {
  // Building a scope checks the name the way every scope's is.
  rowScope.isNull<OwnedRow>(field);
  const rule: OwnerRule<R> = Object.freeze({ owner: field });
  owners.set(rule, field);
  return rule;
}

function ownerFieldOf(value: unknown): string | undefined {
  return typeof value === 'object' && value !== null ? owners.get(value) : undefined;
}

function ownerScope(field: string): ScopeRule<never> {
  return (actor) =>
    actor.kind === 'user' ? rowScope.eq<OwnedRow, string>(field, actor.id) : 'none';
}

function ownerRecord(field: string): RecordRule<unknown> {
  return (actor, record) =>
    actor.kind === 'user' && (record as Readonly<Record<string, unknown>>)[field] === actor.id;
}

const NAME = /^[a-z][a-z0-9_-]{0,31}(?:\.[a-z0-9_-]{1,31}){0,2}$/;
const ACTION = /^[a-z][A-Za-z0-9_-]{0,63}$/;
const ACTIONS: readonly PolicyAction[] = ['list', 'view', 'create', 'update', 'delete'];
const RECORD_EXCLUDED: ReadonlySet<string> = new Set(['list', 'create']);

const DEFINITION_FIELDS = new Set([
  'name',
  'requires',
  'tenant',
  'gate',
  'scope',
  'record',
  'fields',
  'examples',
]);

/** Reads one definition, refusing what is malformed in it. */
class DefinitionReader {
  readonly definition: Readonly<Record<string, unknown>>;
  readonly name: string;

  constructor(definition: unknown) {
    this.definition = isPlainObject(definition)
      ? definition
      : invalidPolicy(undefined, 'unknown_field');
    const { name } = this.definition;
    this.name =
      typeof name === 'string' && NAME.test(name) ? name : invalidPolicy(name, 'invalid_name');
    this.onlyFields(this.definition, DEFINITION_FIELDS, 'unknown_field');
  }

  invalid(problem: PolicyProblem): never {
    return invalidPolicy(this.name, problem);
  }

  record(value: unknown, problem: PolicyProblem): Readonly<Record<string, unknown>> {
    return isPlainObject(value) ? value : this.invalid(problem);
  }

  onlyFields(value: object, fields: ReadonlySet<string>, problem: PolicyProblem): void {
    if (!Object.keys(value).every((field) => fields.has(field))) this.invalid(problem);
  }

  requires(): PolicyRequires {
    const value = this.definition.requires;
    if (value === undefined) return Object.freeze({});
    const requires = this.record(value, 'invalid_requires');
    this.onlyFields(requires, REQUIRES_FIELDS, 'invalid_requires');
    const { verified, mfa, freshWithinMs, scopes } = requires;
    if (
      (verified !== undefined && typeof verified !== 'boolean') ||
      (mfa !== undefined && typeof mfa !== 'boolean') ||
      (freshWithinMs !== undefined &&
        !(typeof freshWithinMs === 'number' && Number.isFinite(freshWithinMs) && freshWithinMs > 0))
    ) {
      return this.invalid('invalid_requires');
    }
    if (scopes !== undefined && !isScopeList(scopes)) return this.invalid('invalid_requires');
    return Object.freeze({
      ...(verified === undefined ? {} : { verified }),
      ...(mfa === undefined ? {} : { mfa }),
      ...(freshWithinMs === undefined ? {} : { freshWithinMs }),
      ...(scopes === undefined ? {} : { scopes: Object.freeze([...scopes]) }),
    });
  }

  tenant(): 'member' | 'none' | undefined {
    const { tenant } = this.definition;
    if (tenant === undefined || tenant === 'member' || tenant === 'none') return tenant;
    return this.invalid('invalid_tenant');
  }

  gate(): Record<string, GateRule | PublicAccess> {
    const gate = this.record(this.definition.gate, 'invalid_gate');
    if (!ACTIONS.every((action) => Object.hasOwn(gate, action)))
      return this.invalid('invalid_gate');
    if (!Object.keys(gate).every((action) => ACTION.test(action))) {
      return this.invalid('invalid_gate');
    }
    return this.rules(gate, 'invalid_gate');
  }

  rules(value: object, problem: PolicyProblem): Record<string, GateRule | PublicAccess> {
    const rules = Object.create(null) as Record<string, GateRule | PublicAccess>;
    for (const [key, rule] of Object.entries(value) as [string, unknown][]) {
      if (!isGateRule(rule) && !isPublicAccess(rule)) return this.invalid(problem);
      rules[key] = rule;
    }
    return Object.freeze(rules);
  }

  scope(): ScopeRule<never> {
    const { scope } = this.definition;
    if (typeof scope === 'function') return scope as ScopeRule<never>;
    const field = ownerFieldOf(scope);
    return field === undefined ? this.invalid('invalid_scope') : ownerScope(field);
  }

  recordRules(gate: Readonly<Record<string, unknown>>): Record<string, RecordRule<unknown>> {
    const rules = Object.create(null) as Record<string, RecordRule<unknown>>;
    const value = this.definition.record;
    if (value === undefined) return rules;
    for (const [action, rule] of Object.entries(this.record(value, 'invalid_record'))) {
      if (!(action in gate) || RECORD_EXCLUDED.has(action)) return this.invalid('invalid_record');
      const field = ownerFieldOf(rule);
      if (field !== undefined) rules[action] = ownerRecord(field);
      else if (typeof rule === 'function') rules[action] = rule as RecordRule<unknown>;
      else return this.invalid('invalid_record');
    }
    return Object.freeze(rules);
  }

  fields(): PolicyRules['fields'] {
    const value = this.definition.fields;
    const fields = value === undefined ? {} : this.record(value, 'invalid_fields');
    this.onlyFields(fields, FIELD_MODES, 'invalid_fields');
    const mode = (rules: unknown): Record<string, GateRule | PublicAccess> =>
      this.rules(rules === undefined ? {} : this.record(rules, 'invalid_fields'), 'invalid_fields');
    return Object.freeze({ read: mode(fields.read), write: mode(fields.write) });
  }

  examples(record: Readonly<Record<string, unknown>>): PolicyExamples<unknown, string> {
    const actions = Object.keys(record);
    const value = this.definition.examples;
    if (value === undefined) {
      return actions.length === 0 ? NO_EXAMPLES : this.invalid('missing_examples');
    }
    const examples = this.record(value, 'invalid_examples');
    this.onlyFields(examples, EXAMPLE_LISTS, 'invalid_examples');
    const list = (entries: unknown): readonly PolicyExample<unknown, string>[] => {
      if (!Array.isArray(entries)) return this.invalid('invalid_examples');
      return Object.freeze(
        entries.map((entry: unknown) => {
          const example = this.record(entry, 'invalid_examples');
          this.onlyFields(example, EXAMPLE_FIELDS, 'invalid_examples');
          const { actor, action, record: row } = example;
          if (!isActor(actor) || typeof action !== 'string' || !(action in record)) {
            return this.invalid('invalid_examples');
          }
          if (typeof row !== 'object' || row === null) return this.invalid('invalid_examples');
          const tenant = this.exampleTenant(example.tenant);
          return Object.freeze({
            actor,
            action,
            record: row,
            ...(tenant === undefined ? {} : { tenant }),
          });
        }),
      );
    };
    const allow = list(examples.allow);
    const deny = list(examples.deny);
    const covers = (entries: readonly PolicyExample<unknown, string>[]): boolean =>
      actions.every((action) => entries.some((entry) => entry.action === action));
    if (!covers(allow) || !covers(deny)) return this.invalid('missing_examples');
    return Object.freeze({ allow, deny });
  }

  exampleTenant(value: unknown): ExampleTenant | undefined {
    if (value === undefined) return undefined;
    const tenant = this.record(value, 'invalid_examples');
    this.onlyFields(tenant, EXAMPLE_TENANT_FIELDS, 'invalid_examples');
    const { id, role } = tenant;
    if (typeof id !== 'string' || id === '') return this.invalid('invalid_examples');
    if (role === undefined) return Object.freeze({ id });
    if (typeof role !== 'string' || role === '') return this.invalid('invalid_examples');
    return Object.freeze({ id, role });
  }
}

const REQUIRES_FIELDS = new Set(['verified', 'mfa', 'freshWithinMs', 'scopes']);
const FIELD_MODES = new Set(['read', 'write']);
const EXAMPLE_LISTS = new Set(['allow', 'deny']);
const EXAMPLE_FIELDS = new Set(['actor', 'action', 'record', 'tenant']);
const EXAMPLE_TENANT_FIELDS = new Set(['id', 'role']);
const NO_EXAMPLES: PolicyExamples<unknown, string> = Object.freeze({
  allow: Object.freeze([]),
  deny: Object.freeze([]),
});

function isScopeList(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every((scope) => typeof scope === 'string' && scope !== '' && scope !== '*')
  );
}

/**
 * A policy from its definition, checked and frozen.
 *
 * @throws `policy.invalid_definition` naming the policy and what is malformed
 *   in it.
 * @public
 */
export function definePolicy<R, A extends string = never>(
  definition: PolicyDefinition<R, A>,
): Policy<R, A> {
  const reader = new DefinitionReader(definition);
  const requires = reader.requires();
  const tenant = reader.tenant();
  const gate = reader.gate();
  const scope = reader.scope();
  const record = reader.recordRules(gate);
  const fields = reader.fields();
  const examples = reader.examples(record);
  const policy = Object.freeze({
    name: reader.name,
    requires,
    ...(tenant === undefined ? {} : { tenant }),
    gate: Object.freeze(
      Object.fromEntries(Object.entries(gate).map(([key, rule]) => [key, describeRule(rule)])),
    ),
    record: Object.freeze(Object.keys(record)),
    fields: Object.freeze({
      read: Object.freeze(Object.keys(fields.read)),
      write: Object.freeze(Object.keys(fields.write)),
    }),
  }) as unknown as Policy<R, A>;
  policies.set(policy, Object.freeze({ gate, scope, record, fields, examples }));
  return policy;
}

/**
 * Whether `value` is a policy {@link definePolicy} built.
 *
 * @public
 */
export function isPolicy(value: unknown): value is AnyPolicy {
  return typeof value === 'object' && value !== null && policies.has(value);
}

/**
 * The rules of `policy`.
 *
 * @throws `policy.invalid_definition` for an object {@link definePolicy} did
 *   not build.
 */
export function policyRules(policy: object): PolicyRules {
  return policies.get(policy) ?? invalidPolicy(undefined, 'unknown_field');
}
