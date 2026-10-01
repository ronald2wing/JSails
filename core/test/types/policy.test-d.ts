/**
 * Type fixtures for policies and row scopes: the compiler is the test (a
 * `@ts-expect-error` that stops erroring fails the build), so nothing here
 * runs. A policy states a scope and a gate for every action, the custom ones
 * included; a gate function is about a signed-in person; a record rule gets a
 * record, never `undefined`, and comes with examples; a scope compares a
 * row's own scalar columns with values of their type.
 */

import { publicAccess } from '../../src/api/access-ref.js';
import {
  decideField,
  decideGate,
  decideRecord,
  decideScope,
} from '../../src/security/policy-decisions.js';
import {
  anyOf,
  role,
  systemOnly,
  type GateRule,
  type PolicyContext,
} from '../../src/security/policy-rules.js';
import { policyAccess } from '../../src/security/policy-access.js';
import {
  definePolicy,
  owner,
  unscoped,
  type AnyPolicy,
  type PolicyExamples,
} from '../../src/security/policy.js';
import type { Anonymous, UserPrincipal } from '../../src/security/principal.js';
import { rowScope, type RowScope } from '../../src/security/row-scope.js';

/** Compiles only when `value` is exactly assignable to `T`. */
function expectType<T>(value: T): T {
  return value;
}

class Post {
  declare id: number;
  declare authorId: string;
  declare editorId: string | null;
  declare status: 'draft' | 'live';
  declare pinned: boolean;
  declare publishedAt: Date | null;
  declare meta: { readonly theme: string };
  save(): void {
    throw new Error('never run');
  }
}

const gate = {
  list: publicAccess('a public list'),
  view: role('reader'),
  create: (actor: UserPrincipal) => actor.emailVerified,
  update: anyOf(role('author'), systemOnly()),
  delete: role('author'),
};

export const everyRow = definePolicy<Post>({
  name: 'posts',
  gate,
  scope: () => unscoped('every post is public'),
});

export const owned = definePolicy<Post, 'publish'>({
  name: 'owned',
  gate: { ...gate, publish: role('editor') },
  scope: (actor) =>
    actor.kind === 'user'
      ? rowScope.or(
          rowScope.eq('authorId', actor.id),
          rowScope.not(rowScope.in('status', ['draft'])),
        )
      : 'none',
});

// @ts-expect-error A policy without a scope does not compile.
definePolicy<Post>({ name: 'posts', gate });

definePolicy<Post>({
  name: 'posts',
  // @ts-expect-error Every action has a gate.
  gate: { list: role('reader'), view: role('reader') },
  scope: owner('authorId'),
});

definePolicy<Post, 'publish'>({
  name: 'posts',
  // @ts-expect-error A custom action has a gate too.
  gate,
  scope: owner('authorId'),
});

definePolicy<Post>({
  name: 'posts',
  gate: {
    ...gate,
    // @ts-expect-error A rule about an anonymous actor is no rule: only publicAccess admits one.
    view: (actor: Anonymous) => actor.kind === 'anonymous',
  },
  scope: owner('authorId'),
});

// A constant rule compiles, as a rule about a signed-in person: it is never asked about anyone else.
expectType<GateRule>(() => true);
// @ts-expect-error A rule answers a boolean.
expectType<GateRule>(() => 'yes');
// @ts-expect-error A public access is no part of a combination.
anyOf(publicAccess('anyone'));

declare const examples: PolicyExamples<Post>;

definePolicy<Post>({
  name: 'posts',
  gate,
  scope: owner('authorId'),
  record: {
    update: (_actor, record) => {
      // The record is a row, never undefined: no check is needed to read it.
      expectType<Post>(record);
      return record.status === 'draft';
    },
    delete: owner('authorId'),
  },
  examples,
});

// @ts-expect-error A record rule needs examples.
definePolicy<Post>({
  name: 'posts',
  gate,
  scope: owner('authorId'),
  record: { update: (_actor: unknown, record: Post) => record.pinned },
});

definePolicy<Post>({
  name: 'posts',
  gate,
  scope: owner('authorId'),
  // @ts-expect-error A list has no record to decide.
  record: { list: () => true },
  examples,
});

owner<Post>('editorId');
// @ts-expect-error An owner column holds a string id.
owner<Post>('id');

const scope: RowScope<Post> = rowScope.and(
  rowScope.eq('pinned', true),
  rowScope.gt('publishedAt', new Date(0)),
  rowScope.isNull('editorId'),
);
expectType<RowScope<Post>>(scope);
// @ts-expect-error Not a column of the row.
expectType<RowScope<Post>>(rowScope.eq('missing', 1));
// @ts-expect-error The value is of the column's type.
expectType<RowScope<Post>>(rowScope.eq('id', 'one'));
// @ts-expect-error A null test is isNull; null is not a value.
expectType<RowScope<Post>>(rowScope.eq('editorId', null));
// @ts-expect-error An object column is not comparable.
expectType<RowScope<Post>>(rowScope.isNull('meta'));
// @ts-expect-error A method is not a column.
expectType<RowScope<Post>>(rowScope.isNull('save'));
// @ts-expect-error Booleans have no order.
expectType<RowScope<Post>>(rowScope.lt('pinned', true));
// @ts-expect-error and() of nothing would be every row.
expectType<RowScope<Post>>(rowScope.and());

export async function decisions(ctx: PolicyContext, post: Post): Promise<void> {
  await decideGate(owned, 'publish', ctx);
  // @ts-expect-error Not an action of the policy.
  await decideGate(owned, 'archive', ctx);
  // @ts-expect-error A policy without custom actions has none.
  policyAccess(everyRow, 'publish');
  await decideRecord(owned, 'publish', post, ctx);
  // @ts-expect-error A list is re-checked row by row with `view`.
  await decideRecord(owned, 'list', post, ctx);
  // @ts-expect-error The record is the policy's row.
  await decideRecord(owned, 'view', { id: 1 }, ctx);
  await decideScope(owned, 'publish', ctx);
  // @ts-expect-error A scope is the action's: which conditions hold depends on it.
  await decideScope(owned, ctx);
  await decideField(owned, 'update', 'write', 'status', ctx);
  // @ts-expect-error A field is read or written by an action of the policy.
  await decideField(owned, 'archive', 'write', 'status', ctx);
  const any: AnyPolicy[] = [everyRow, owned];
  expectType<readonly AnyPolicy[]>(any);
}
