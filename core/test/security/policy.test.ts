/**
 * Policies: the gate admits only when its rule answers exactly true and every
 * precondition holds (a property over generated actors, policies and rule
 * outcomes); which rule is asked about which actor; records decided by scope
 * and rule, with faults reported and never an allow; fields; an actor a public
 * rule admits without the preconditions decided as anonymous; examples; what
 * definitions are refused; and a policy as a route's access in an assembled
 * app, where a duplicate name fails assembly.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { CredentialKind } from '../../src/security/credentials.js';
import { accessCheck, isPublicAccess, publicAccess } from '../../src/api/access-ref.js';
import { createRootTrace } from '../../src/context/trace-context.js';
import {
  decideField,
  decideGate,
  decideRecord,
  decideScope,
  type PolicyDecision,
} from '../../src/security/policy-decisions.js';
import { PolicyErrors } from '../../src/security/policy-errors.js';
import { checkPolicyExamples } from '../../src/security/policy-examples.js';
import {
  allOf,
  anyOf,
  role,
  signedBy,
  systemOnly,
  tenantRole,
  type GateRule,
  type PolicyContext,
  type PolicyTenant,
  type UserRule,
} from '../../src/security/policy-rules.js';
import { policyAccess } from '../../src/security/policy-access.js';
import {
  definePolicy,
  isPolicy,
  owner,
  unscoped,
  type AnyPolicy,
  type Policy,
  type PolicyDefinition,
  type PolicyRequires,
} from '../../src/security/policy.js';
import {
  anonymousActor,
  signedActor,
  systemActor,
  type Actor,
  type UserPrincipal,
} from '../../src/security/principal.js';
import { rowScope } from '../../src/security/row-scope.js';
import { createApp } from '../../src/server/app.js';
import { createHttpRoutes } from '../../src/server/http-routes.js';
import { createSurfaceRegistry, SurfaceErrors } from '../../src/security/surfaces.js';
import {
  createTestAuthenticator,
  createTestUser,
  TEST_SESSION_COOKIE,
} from '../../src/testing/fixtures.js';
import { forEachSeed, type SeededRandom } from '../../src/testing/seeded-random.js';
import { TEST_ORIGIN } from '../fixtures/app.js';

interface Post {
  id: number;
  authorId: string | null;
  status: 'draft' | 'live';
}

const NOW = 1_000_000;
const ANYONE: UserRule = () => true;

function context(actor: Actor, tenant?: PolicyTenant | null): PolicyContext {
  return { actor, trace: createRootTrace(), ...(tenant === undefined ? {} : { tenant }) };
}

function gateOf(rule: GateRule): PolicyDefinition<Post, 'publish'>['gate'] {
  return { list: rule, view: rule, create: rule, update: rule, delete: rule, publish: rule };
}

function policyOf(
  rule: GateRule,
  overrides: Partial<PolicyDefinition<Post, 'publish'>> = {},
): Policy<Post, 'publish'> {
  return definePolicy<Post, 'publish'>({
    name: 'posts',
    gate: gateOf(rule),
    scope: () => unscoped('a test policy'),
    ...overrides,
  } as PolicyDefinition<Post, 'publish'>);
}

/** `decision` as one word: `allow`, `fault`, or the reason it denied. */
function word(decision: PolicyDecision<string>): string {
  return decision.outcome === 'deny' ? decision.reason : decision.outcome;
}

async function gate(rule: GateRule, actor: Actor, tenant?: PolicyTenant): Promise<string> {
  return word(await decideGate(policyOf(rule), 'view', context(actor, tenant)));
}

/** What a rule does, and whether it is the one outcome that allows. */
const OUTCOMES: readonly { readonly what: string; readonly run: () => unknown }[] = [
  { what: 'true', run: () => true },
  { what: 'a promise of true', run: () => Promise.resolve(true) },
  { what: 'false', run: () => false },
  { what: 'undefined', run: () => undefined },
  { what: 'null', run: () => null },
  { what: '1', run: () => 1 },
  { what: 'a string', run: () => 'true' },
  { what: 'an object', run: () => ({}) },
  { what: 'an array', run: () => [true] },
  { what: 'a boxed true', run: () => Object(true) as unknown },
  { what: 'a function', run: () => () => true },
  { what: 'a symbol', run: () => Symbol('true') },
  { what: 'a bigint', run: () => 1n },
  { what: 'NaN', run: () => NaN },
  { what: 'a promise of 1', run: () => Promise.resolve(1) },
  { what: 'a promise of a string', run: () => Promise.resolve('yes') },
  {
    what: 'a thenable of 1',
    run: () => ({ then: (settle: (value: unknown) => void) => settle(1) }),
  },
  {
    what: 'a throw',
    run: () => {
      throw new Error('rule down');
    },
  },
  { what: 'a rejection', run: () => Promise.reject(new Error('rule down')) },
  {
    what: 'a throw of true',
    run: () => {
      throw true;
    },
  },
];
const ALLOWING = new Set(['true', 'a promise of true']);
const FAILING = new Set(['a throw', 'a rejection', 'a throw of true']);

function generatedActor(random: SeededRandom): Actor {
  const kind = random.int(0, 8);
  if (kind === 0) return anonymousActor;
  if (kind === 1) return systemActor('job:test');
  if (kind === 2) return signedActor('stripe', 'webhook');
  const tenantId = random.pick([undefined, undefined, 't1', 't2']);
  return createTestUser({
    emailVerified: random.pick([true, false]),
    mfa: random.pick([true, false]),
    authenticatedAt: random.pick([NOW, NOW - 100, NOW - 101, NOW + 5]),
    roles: random.pick([[], ['editor']]),
    credential: {
      kind: random.pick(['cookie', 'token'] as const),
      id: 'c1',
      issuedAt: 0,
      expiresAt: NOW * 10,
      scopes: random.pick([
        '*' as const,
        [],
        ['posts:view'],
        ['posts:*'],
        ['posts:*', 'extra'],
        ['posts:update', 'other:view', 'posts:viewer', 'posts'],
      ]),
      ...(tenantId === undefined ? {} : { tenantId }),
    },
  });
}

describe('decideGate', () => {
  it('allows only on exactly true, for every other outcome of a rule', async () => {
    const user = createTestUser();
    for (const { what, run } of OUTCOMES) {
      const rule = run as UserRule;
      const expected = ALLOWING.has(what) ? 'allow' : FAILING.has(what) ? 'fault' : 'rule';
      assert.equal(await gate(rule, user), expected, what);
      assert.equal(await gate(anyOf(rule), user), expected, `anyOf ${what}`);
      assert.equal(await gate(allOf(ANYONE, rule), user), expected, `allOf ${what}`);
      assert.equal(await gate(rule, anonymousActor), 'unauthenticated', what);
    }
  });

  it('allows iff the rule answered exactly true and every precondition holds', async (t) => {
    await forEachSeed(t, async (random) => {
      for (let round = 0; round < 250; round += 1) {
        const actor = generatedActor(random);
        const outcome = random.pick(OUTCOMES);
        const requires: PolicyRequires = {
          ...(random.int(0, 2) === 0 ? {} : { verified: random.pick([true, false]) }),
          ...(random.int(0, 2) === 0 ? {} : { mfa: random.pick([true, false]) }),
          ...(random.int(0, 2) === 0 ? {} : { freshWithinMs: 100 }),
          ...(random.int(0, 3) === 0 ? { scopes: ['extra'] } : {}),
        };
        const mode = random.pick([undefined, 'member', 'none'] as const);
        const member = random.pick([true, false]);
        const tenant = random.pick<PolicyTenant | null>([
          null,
          { id: 't1', status: 'active', membership: () => (member ? { role: 'owner' } : null) },
          { id: 't1', status: 'suspended', membership: () => ({ role: 'owner' }) },
        ]);
        const credentials = random.pick([undefined, ['cookie'], ['token'], []] as const);
        const asked: Actor[] = [];
        const service = random.int(0, 4) === 0;
        const rule: GateRule = service
          ? systemOnly()
          : (who: UserPrincipal) => {
              asked.push(who);
              return outcome.run() as boolean;
            };
        const policy = policyOf(rule, {
          requires,
          ...(mode === undefined ? {} : { tenant: mode }),
        });
        const decision = await decideGate(policy, 'view', context(actor, tenant), {
          now: NOW,
          ...(credentials === undefined ? {} : { credentials }),
        });

        const user = actor.kind === 'user' ? actor : undefined;
        const granted = user?.credential.scopes;
        const proven =
          user === undefined ||
          ((credentials === undefined ||
            (credentials as readonly string[]).includes(user.credential.kind)) &&
            (granted === '*' ||
              (granted?.some((scope) => scope === 'posts:view' || scope === 'posts:*') === true &&
                (requires.scopes === undefined || granted.includes('extra')))) &&
            (requires.verified !== true || user.emailVerified) &&
            (requires.mfa !== true || user.mfa) &&
            (requires.freshWithinMs === undefined || user.authenticatedAt >= NOW - 100));
        const bound = user?.credential.tenantId;
        const admitted =
          tenant?.status !== 'suspended' &&
          (user === undefined ||
            ((bound === undefined || bound === tenant?.id) &&
              (mode === 'none' || (tenant === null ? mode !== 'member' : member))));
        const answered = service
          ? actor.kind === 'service' && actor.via === 'system'
          : user !== undefined && ALLOWING.has(outcome.what);
        const expected = actor.kind !== 'anonymous' && proven && admitted && answered;
        assert.equal(
          decision.outcome === 'allow',
          expected,
          JSON.stringify({ actor, requires, mode, tenant, credentials, what: outcome.what }),
        );
        for (const who of asked) assert.equal(who.kind, 'user');
        // A rule is not asked before the preconditions hold.
        if (!proven || !admitted) assert.equal(asked.length, 0);
      }
    });
  });

  it('names why it denied', async () => {
    const token = (scopes: readonly string[]): UserPrincipal =>
      createTestUser({
        credential: { kind: 'token', id: 'k', issuedAt: 0, expiresAt: NOW, scopes },
      });
    type Kinds = readonly CredentialKind[];
    type Case = readonly [string, PolicyRequires, Actor, Kinds?];
    const cases: readonly Case[] = [
      ['unauthenticated', {}, anonymousActor],
      ['credential', {}, token(['posts:*']), ['cookie']],
      ['token_scope', {}, token(['posts:update'])],
      ['token_scope', { scopes: ['billing'] }, token(['posts:view'])],
      ['unverified', { verified: true }, createTestUser()],
      ['mfa', { mfa: true }, createTestUser({ emailVerified: true })],
      ['step_up', { freshWithinMs: 10 }, createTestUser({ authenticatedAt: NOW - 11 })],
      ['allow', { freshWithinMs: 10 }, createTestUser({ authenticatedAt: NOW - 10 })],
    ];
    for (const [expected, requires, actor, credentials] of cases) {
      const subject = expected === 'unverified' ? createTestUser({ emailVerified: false }) : actor;
      const decision = await decideGate(policyOf(ANYONE, { requires }), 'view', context(subject), {
        now: NOW,
        ...(credentials === undefined ? {} : { credentials }),
      });
      assert.equal(word(decision), expected);
    }
  });

  it('asks each rule only about the actors it names', async () => {
    const user = createTestUser({ roles: ['editor'] });
    const system = systemActor('job:sweep');
    const stripe = signedActor('stripe', 'webhook');
    const cases: readonly (readonly [string, GateRule, readonly Actor[]])[] = [
      ['a function', ANYONE, [user]],
      ['role', role('editor'), [user]],
      ['another role', role('admin'), []],
      ['systemOnly', systemOnly(), [system]],
      ['signedBy', signedBy({ id: 'stripe' }), [stripe]],
      ['another verifier', signedBy({ id: 'github' }), []],
      ['anyOf', anyOf(role('editor'), systemOnly()), [user, system]],
      ['allOf', allOf(role('editor'), systemOnly()), []],
    ];
    for (const [what, rule, admitted] of cases) {
      for (const actor of [anonymousActor, user, system, stripe]) {
        const decision = await gate(rule, actor);
        assert.equal(decision === 'allow', admitted.includes(actor), `${what} ${actor.kind}`);
      }
    }
  });

  it('admits an anonymous actor through publicAccess alone, whatever the policy requires', async () => {
    const policy = policyOf(ANYONE, {
      requires: { mfa: true },
      gate: { ...gateOf(ANYONE), view: publicAccess('anyone may read') },
    });
    const ctx = context(anonymousActor, {
      id: 't1',
      status: 'active',
      membership: () => null,
    });
    assert.equal(word(await decideGate(policy, 'view', ctx)), 'allow');
    assert.equal(word(await decideGate(policy, 'update', ctx)), 'unauthenticated');
    assert.deepEqual(policy.gate.view, { kind: 'public', reason: 'anyone may read' });
  });

  it('decides a tenant role by the membership of the ambient tenant', async () => {
    const tenant = (membership: PolicyTenant['membership']): PolicyTenant => ({
      id: 't1',
      status: 'active',
      membership,
    });
    const rule = tenantRole('owner');
    const user = createTestUser();
    assert.equal(
      await gate(
        rule,
        user,
        tenant(() => ({ role: 'owner' })),
      ),
      'allow',
    );
    assert.equal(
      await gate(
        rule,
        user,
        tenant(() => ({ role: 'member' })),
      ),
      'rule',
    );
    assert.equal(
      await gate(
        rule,
        user,
        tenant(() => null),
      ),
      'tenant',
    );
    assert.equal(await gate(rule, user), 'rule');
    assert.equal(
      await gate(
        rule,
        user,
        tenant(() => undefined as never),
      ),
      'tenant',
    );
  });

  it('faults on an actor core did not build, an unknown action and a failing membership', async () => {
    const forged = { ...createTestUser() } as Actor;
    const open = policyOf(ANYONE, { gate: { ...gateOf(ANYONE), list: publicAccess('open') } });
    for (const action of ['view', 'list'] as const) {
      const decision = await decideGate(open, action, context(forged));
      assert.equal(decision.outcome, 'fault');
    }
    for (const action of ['constructor', '__proto__', 'toString', 'archive']) {
      const decision = await decideGate(
        policyOf(ANYONE),
        action as 'view',
        context(createTestUser()),
      );
      assert.equal(
        decision.outcome === 'fault' && PolicyErrors.is(decision.error, 'unknown_action'),
        true,
      );
    }
    const cause = new Error('secret detail');
    const decision = await decideGate(
      policyOf(ANYONE),
      'view',
      context(createTestUser(), {
        id: 't1',
        status: 'active',
        membership: () => Promise.reject(cause),
      }),
    );
    assert.ok(decision.outcome === 'fault' && PolicyErrors.is(decision.error, 'rule_failed'));
    assert.deepEqual(decision.error.context, { policy: 'posts', action: 'view', stage: 'tenant' });
    assert.equal(decision.error.cause, cause);
    assert.ok(!decision.error.message.includes('secret'));
    assert.equal(PolicyErrors.codes.rule_failed.kind, 'unavailable');
    assert.ok(!('audience' in PolicyErrors.codes.rule_failed), 'operator audience by default');
  });
});

describe('decideRecord', () => {
  const author = createTestUser({ id: 'a' });
  const mine: Post = { id: 1, authorId: 'a', status: 'draft' };
  const theirs: Post = { id: 2, authorId: 'b', status: 'live' };
  const examples = {
    allow: [{ actor: author, action: 'update', record: mine }],
    deny: [{ actor: author, action: 'update', record: theirs }],
  } as const;

  it('decides by the scope alone where there is no record rule', async () => {
    const policy = policyOf(ANYONE, { scope: owner('authorId') });
    for (const action of ['view', 'update', 'delete', 'create', 'publish'] as const) {
      assert.equal(word(await decideRecord(policy, action, mine, context(author))), 'allow');
      assert.equal(word(await decideRecord(policy, action, theirs, context(author))), 'scope');
      for (const actor of [anonymousActor, systemActor('job:x')]) {
        assert.equal(word(await decideRecord(policy, action, mine, context(actor))), 'scope');
      }
    }
  });

  it('denies a missing record without asking its rule', async () => {
    const policy = policyOf(ANYONE, {
      record: {
        update: () => {
          throw new Error('never asked');
        },
      },
      examples,
    });
    for (const record of [null, undefined]) {
      assert.equal(word(await decideRecord(policy, 'update', record, context(author))), 'scope');
    }
  });

  it('allows only on exactly true of a record rule, after the scope', async () => {
    for (const { what, run } of OUTCOMES) {
      let asked = 0;
      const policy = policyOf(ANYONE, {
        scope: () => rowScope.eq('authorId', 'a'),
        record: {
          update: () => {
            asked += 1;
            return run() as boolean;
          },
        },
        examples,
      });
      const decided = word(await decideRecord(policy, 'update', mine, context(author)));
      assert.equal(
        decided,
        ALLOWING.has(what) ? 'allow' : FAILING.has(what) ? 'fault' : 'record',
        what,
      );
      assert.equal(word(await decideRecord(policy, 'update', theirs, context(author))), 'scope');
      assert.equal(asked, 1);
    }
  });

  it('takes an owner rule for a row the scope shows to others', async () => {
    const policy = policyOf(ANYONE, { record: { update: owner('authorId') }, examples });
    assert.equal(word(await decideRecord(policy, 'update', mine, context(author))), 'allow');
    assert.equal(word(await decideRecord(policy, 'update', theirs, context(author))), 'record');
    assert.equal(word(await decideRecord(policy, 'view', theirs, context(author))), 'allow');
    const orphan: Post = { id: 3, authorId: null, status: 'live' };
    assert.equal(word(await decideRecord(policy, 'update', orphan, context(author))), 'record');
    assert.equal(
      word(await decideRecord(policy, 'update', mine, context(systemActor('job:x')))),
      'record',
    );
  });

  it('faults on a scope that throws or answers with no scope, and on a list', async () => {
    const answers: readonly (() => unknown)[] = [
      () => {
        throw new Error('scope down');
      },
      () => undefined,
      () => true,
      () => 'all',
      () => Promise.resolve('none'),
      () => ({ unscoped: 'forged' }),
      () => ({ op: 'isNull', field: 'id' }),
    ];
    for (const answer of answers) {
      const policy = policyOf(ANYONE, { scope: answer as never });
      const decision = await decideRecord(policy, 'view', mine, context(author));
      assert.ok(decision.outcome === 'fault' && PolicyErrors.is(decision.error, 'rule_failed'));
      assert.equal(decision.error.context.stage, 'scope');
      assert.equal((await decideScope(policy, 'list', context(author))).outcome, 'fault');
    }
    for (const action of ['list', 'archive', 'constructor']) {
      const decision = await decideRecord(
        policyOf(ANYONE),
        action as 'view',
        mine,
        context(author),
      );
      assert.equal(decision.outcome, 'fault');
    }
  });

  it('faults on an async scope that rejects, with the rejection as the cause', async () => {
    const cause = new Error('db down');
    const policy = policyOf(ANYONE, { scope: (() => Promise.reject(cause)) as never });
    for (const decision of [
      await decideScope(policy, 'list', context(author)),
      await decideRecord(policy, 'view', mine, context(author)),
    ]) {
      assert.ok(decision.outcome === 'fault' && PolicyErrors.is(decision.error, 'rule_failed'));
      assert.equal(decision.error.cause, cause);
      assert.ok(!decision.error.message.includes('db down'));
    }
  });

  it('reads a scope as rows, every row with its reason, or none', async () => {
    const scope = rowScope.eq<Post, 'id'>('id', 1);
    const read = (result: unknown) =>
      decideScope(policyOf(ANYONE, { scope: () => result as 'none' }), 'list', context(author));
    assert.deepEqual(await read(scope), { outcome: 'scope', scope });
    assert.deepEqual(await read(unscoped('all public')), {
      outcome: 'unscoped',
      reason: 'all public',
    });
    assert.deepEqual(await read('none'), { outcome: 'none' });
    for (const action of ['archive', 'constructor']) {
      const decision = await decideScope(policyOf(ANYONE), action as 'view', context(author));
      assert.ok(decision.outcome === 'fault' && PolicyErrors.is(decision.error, 'unknown_action'));
    }
  });

  it('runs the stated examples', async () => {
    const policy = policyOf(ANYONE, { record: { update: owner('authorId') }, examples });
    assert.deepEqual(await checkPolicyExamples(policy), []);
    const wrong = policyOf(ANYONE, {
      scope: owner('authorId'),
      record: {
        update: (_actor, post) => {
          if (post.id === 9) throw new Error('rule down');
          return post.status === 'live';
        },
      },
      examples: {
        allow: [{ actor: author, action: 'update', record: mine }],
        deny: [
          { actor: author, action: 'update', record: { ...theirs, authorId: 'a' } },
          { actor: author, action: 'update', record: { ...mine, id: 9 } },
          { actor: author, action: 'update', record: { status: 'live' } },
        ],
      },
    });
    assert.deepEqual(await checkPolicyExamples(wrong), [
      { list: 'allow', index: 0, decided: 'record' },
      { list: 'deny', index: 0, decided: 'allow' },
      { list: 'deny', index: 1, decided: 'fault' },
    ]);
  });

  it('runs an example in the tenant it states', async () => {
    const tenant = { id: 't1', role: 'owner' };
    const policyWith = (
      overrides: Readonly<Record<string, unknown>>,
      mode: 'member' | 'none' | 'default' = 'member',
    ): Policy<Post, 'publish'> =>
      policyOf(ANYONE, {
        ...(mode === 'default' ? {} : { tenant: mode }),
        scope: (_actor: Actor, ctx: PolicyContext) =>
          ctx.tenant?.id === 't1' ? unscoped('the rows of the tenant') : 'none',
        record: { update: owner('authorId') },
        examples: {
          allow: [{ actor: author, action: 'update', record: mine, tenant }],
          deny: [{ actor: author, action: 'update', record: theirs, tenant }],
        },
        ...overrides,
      });
    assert.deepEqual(await checkPolicyExamples(policyWith({})), []);
    // A broken rule shows in the denied example, not only in a missing tenant.
    const broken = policyWith({ record: { update: () => true } });
    assert.deepEqual(await checkPolicyExamples(broken), [
      { list: 'deny', index: 0, decided: 'allow' },
    ]);
    const byRole = policyWith({
      record: {
        update: async (_actor: Actor, post: Post, ctx: PolicyContext) =>
          (await ctx.tenant?.membership())?.role === 'owner' && post.authorId === 'a',
      },
    });
    assert.deepEqual(await checkPolicyExamples(byRole), []);
    assert.deepEqual(
      await checkPolicyExamples(policyWith({ examples })),
      [
        { list: 'allow', index: 0, decided: 'tenant' },
        { list: 'deny', index: 0, decided: 'tenant' },
      ],
      'an example without the tenant the policy needs is no example',
    );
    const elsewhere = createTestUser({
      id: 'a',
      credential: {
        kind: 'token',
        id: 'k',
        issuedAt: 0,
        expiresAt: NOW,
        scopes: '*',
        tenantId: 't2',
      },
    });
    const outside = {
      allow: [{ actor: author, action: 'update', record: mine, tenant: { id: 't1' } }],
      deny: [{ actor: elsewhere, action: 'update', record: mine, tenant }],
    };
    assert.deepEqual(
      await checkPolicyExamples(policyWith({ examples: outside }, 'default')),
      [
        { list: 'allow', index: 0, decided: 'tenant' },
        { list: 'deny', index: 0, decided: 'tenant' },
      ],
      'nor is one whose actor does not belong in the tenant',
    );
    assert.deepEqual(await checkPolicyExamples(policyWith({ examples: outside }, 'none')), [
      { list: 'deny', index: 0, decided: 'tenant' },
    ]);
    const open = policyWith({
      gate: { ...gateOf(ANYONE), update: publicAccess('anyone may') },
      record: { update: (actor: Actor) => actor.kind === 'anonymous' },
      examples: {
        allow: [{ actor: author, action: 'update', record: mine, tenant: { id: 't1' } }],
        deny: [{ actor: author, action: 'update', record: mine, tenant }],
      },
    });
    assert.deepEqual(await checkPolicyExamples(open), [], 'a public action is decided publicly');
  });
});

describe('an actor a public rule admits', () => {
  const user = createTestUser({ id: 'a', roles: ['admin'] });
  const draft: Post = { id: 1, authorId: 'a', status: 'draft' };
  const live: Post = { id: 2, authorId: 'b', status: 'live' };
  const open = publicAccess('the blog is public');
  const active: PolicyTenant = {
    id: 't1',
    status: 'active',
    membership: () => ({ role: 'owner' }),
  };
  const credential = (
    over: Partial<UserPrincipal['credential']>,
  ): Partial<Parameters<typeof createTestUser>[0]> => ({
    credential: {
      kind: 'token',
      id: 'k',
      issuedAt: 0,
      expiresAt: NOW * 10,
      scopes: '*',
      ...over,
    },
  });
  const blog = (overrides: Partial<PolicyDefinition<Post, 'publish'>> = {}) =>
    policyOf(ANYONE, {
      gate: { ...gateOf(ANYONE), list: open, view: open },
      scope: (actor, ctx) =>
        // Both actors a rule can read are the one that is decided.
        actor.kind === 'user' && ctx.actor.kind === 'user'
          ? rowScope.or(rowScope.eq('status', 'live'), rowScope.eq('authorId', actor.id))
          : rowScope.eq('status', 'live'),
      fields: { read: { authorId: role('admin') } },
      ...overrides,
    });

  type Options = Parameters<typeof decideGate>[3];
  /** The public action, the private row, the public row and the guarded field. */
  async function decided(
    policy: Policy<Post, 'publish'>,
    ctx: PolicyContext,
    options: Options = {},
  ): Promise<Record<string, string>> {
    const scope = await decideScope(policy, 'list', ctx, options);
    assert.equal(scope.outcome, 'scope');
    return {
      gate: word(await decideGate(policy, 'view', ctx, options)),
      rows: JSON.stringify(scope).includes('authorId') ? 'own' : 'public',
      draft: word(await decideRecord(policy, 'view', draft, ctx, options)),
      live: word(await decideRecord(policy, 'view', live, ctx, options)),
      field: word(await decideField(policy, 'view', 'read', 'authorId', ctx, options)),
    };
  }
  const OWN = { gate: 'allow', rows: 'own', draft: 'allow', live: 'allow', field: 'allow' };
  const PUBLIC = { gate: 'allow', rows: 'public', draft: 'scope', live: 'allow', field: 'field' };

  it('is itself only when it meets every precondition, and anonymous otherwise', async () => {
    const requires: PolicyRequires = { verified: true, mfa: true, freshWithinMs: 10 };
    const proven = { emailVerified: true, mfa: true, authenticatedAt: NOW };
    const make = (over: Partial<Parameters<typeof createTestUser>[0]>): UserPrincipal =>
      createTestUser({ id: 'a', roles: ['admin'], ...proven, ...over });
    const cases: readonly (readonly [string, typeof OWN, Actor, PolicyTenant?, Options?])[] = [
      ['everything holds', OWN, make({})],
      ['a scope that covers it', OWN, make(credential({ scopes: ['posts:*'] }))],
      ['another policy', PUBLIC, make(credential({ scopes: ['comments:read'] }))],
      ['no verified email', PUBLIC, make({ emailVerified: false })],
      ['no second factor', PUBLIC, make({ mfa: false })],
      ['an old authentication', PUBLIC, make({ authenticatedAt: NOW - 11 })],
      [
        'another credential kind',
        PUBLIC,
        make(credential({})),
        undefined,
        { credentials: ['cookie'] },
      ],
      ['a member of the tenant', OWN, make({}), active],
      ['no member of the tenant', PUBLIC, make({}), { ...active, membership: () => null }],
      ['a suspended tenant', PUBLIC, make({}), { ...active, status: 'suspended' }],
      ['its tenant', OWN, make(credential({ tenantId: 't1' })), active],
      ['a credential of another tenant', PUBLIC, make(credential({ tenantId: 't2' })), active],
      ['a credential of a tenant, outside it', PUBLIC, make(credential({ tenantId: 't1' }))],
      ['anonymous', PUBLIC, anonymousActor, active],
    ];
    for (const [what, expected, actor, tenant, options] of cases) {
      assert.deepEqual(
        await decided(blog({ requires }), context(actor, tenant), { now: NOW, ...options }),
        expected,
        what,
      );
    }
  });

  it('is asked for the scope of the action that is decided', async () => {
    const lister = createTestUser({
      id: 'a',
      roles: ['admin'],
      ...credential({ scopes: ['posts:list'] }),
    });
    const ctx = context(lister);
    assert.deepEqual(await decided(blog(), ctx), { ...PUBLIC, rows: 'own' });
    assert.equal(word(await decideField(blog(), 'list', 'read', 'authorId', ctx)), 'allow');
    assert.equal(
      word(await decideField(blog(), 'archive' as 'view', 'read', 'id', ctx)),
      'fault',
      'an action the policy does not declare',
    );
  });

  it('shows a rule no membership of the actor it is not decided as', async () => {
    const seen: unknown[] = [];
    const policy = blog({
      scope: () => unscoped('a test policy'),
      record: {
        view: async (actor, _post, ctx) => {
          seen.push(actor.kind, ctx.actor.kind, ctx.tenant?.id, await ctx.tenant?.membership());
          return true;
        },
      },
      examples: {
        allow: [{ actor: user, action: 'view', record: live }],
        deny: [{ actor: user, action: 'view', record: live }],
      },
    });
    const actor = createTestUser({ ...credential({ scopes: [] }) });
    assert.equal(word(await decideRecord(policy, 'view', live, context(actor, active))), 'allow');
    assert.deepEqual(seen, ['anonymous', 'anonymous', 't1', null]);
  });

  it('holds a service to an active tenant', async () => {
    const policy = blog({
      scope: (actor) => (actor.kind === 'service' ? unscoped('a sweep') : 'none'),
    });
    const ask = async (status: string) =>
      word(
        await decideRecord(
          policy,
          'view',
          draft,
          context(systemActor('job:x'), { ...active, status }),
        ),
      );
    assert.equal(await ask('active'), 'allow');
    assert.equal(await ask('suspended'), 'scope');
  });

  it('faults when its membership cannot be read, and on an actor core did not build', async () => {
    const cause = new Error('db down');
    const failing = context(user, { ...active, membership: () => Promise.reject(cause) });
    const forged = context({ ...user });
    for (const [ctx, stage] of [
      [failing, 'tenant'],
      [forged, 'actor'],
    ] as const) {
      for (const decision of [
        await decideScope(blog(), 'list', ctx),
        await decideRecord(blog(), 'view', live, ctx),
        await decideField(blog(), 'view', 'read', 'authorId', ctx),
      ]) {
        assert.ok(decision.outcome === 'fault' && PolicyErrors.is(decision.error, 'rule_failed'));
        assert.equal(decision.error.context.stage, stage);
        if (stage === 'tenant') assert.equal(decision.error.cause, cause);
      }
    }
  });

  it('is never decided with more than the gate of a non-public rule admits', async (t) => {
    const policies = {
      public: blog({ requires: { verified: true, scopes: ['extra'] } }),
      guarded: blog({ requires: { verified: true, scopes: ['extra'] }, gate: gateOf(ANYONE) }),
    };
    await forEachSeed(t, async (random) => {
      for (let round = 0; round < 250; round += 1) {
        const tenant = random.pick<PolicyTenant | null>([
          null,
          active,
          { ...active, membership: () => null },
          { ...active, status: 'suspended' },
        ]);
        const actor = generatedActor(random);
        const ctx = context(actor, tenant);
        const options = { now: NOW };
        // Whatever the rule admits with the gate open to everyone, it admits
        // as itself exactly the actors a gate with no rule of its own would.
        const admitted = word(await decideGate(policies.guarded, 'view', ctx, options)) === 'allow';
        const mine: Post = { id: 1, authorId: 'u1', status: 'draft' };
        const own = word(await decideRecord(policies.public, 'view', mine, ctx, options));
        assert.equal(own, admitted ? 'allow' : 'scope', JSON.stringify({ actor, tenant }));
        assert.equal(word(await decideGate(policies.public, 'view', ctx, options)), 'allow');
        assert.equal(
          word(await decideRecord(policies.public, 'view', live, ctx, options)),
          'allow',
          'the public rows stay public',
        );
      }
    });
  });
});

describe('decideField', () => {
  it('opens a field without a rule and asks exactly true of one with', async () => {
    const user = createTestUser({ roles: ['hr'] });
    const ask = async (policy: AnyPolicy, mode: 'read' | 'write', field: string, actor: Actor) =>
      word(await decideField(policy, 'view', mode, field, context(actor)));
    for (const { what, run } of OUTCOMES) {
      const policy = policyOf(ANYONE, { fields: { read: { status: run as UserRule } } });
      const expected = ALLOWING.has(what) ? 'allow' : FAILING.has(what) ? 'fault' : 'field';
      assert.equal(await ask(policy, 'read', 'status', user), expected, what);
      assert.equal(await ask(policy, 'write', 'status', user), 'allow');
      assert.equal(await ask(policy, 'read', 'constructor', user), 'allow');
      assert.equal(await ask(policy, 'read', 'status', anonymousActor), 'field');
    }
    const policy = policyOf(ANYONE, {
      fields: { read: { status: publicAccess('anyone') }, write: { status: role('hr') } },
    });
    assert.equal(await ask(policy, 'read', 'status', anonymousActor), 'allow');
    assert.equal(await ask(policy, 'write', 'status', user), 'allow');
    assert.deepEqual(policy.fields, { read: ['status'], write: ['status'] });
  });
});

describe('definePolicy', () => {
  const author = createTestUser({ id: 'a' });
  const valid = { name: 'posts', gate: gateOf(ANYONE), scope: () => 'none' };
  const example = { actor: author, action: 'update', record: {} };
  const refused: readonly (readonly [string, string, unknown])[] = [
    ['unknown_field', 'no object', null],
    ['unknown_field', 'a misspelt field', { ...valid, require: { mfa: true } }],
    ['invalid_name', 'no name', { ...valid, name: undefined }],
    ['invalid_name', 'a wildcard name', { ...valid, name: 'posts:*' }],
    ['invalid_name', 'an upper-case name', { ...valid, name: 'Posts' }],
    ['invalid_requires', 'a misspelt requirement', { ...valid, requires: { MFA: true } }],
    ['invalid_requires', 'a truthy requirement', { ...valid, requires: { mfa: 1 } }],
    ['invalid_requires', 'a freshness of NaN', { ...valid, requires: { freshWithinMs: NaN } }],
    ['invalid_requires', 'a wildcard scope', { ...valid, requires: { scopes: ['*'] } }],
    ['invalid_tenant', 'an unknown tenant mode', { ...valid, tenant: 'any' }],
    ['invalid_gate', 'a missing gate', { ...valid, gate: { view: ANYONE } }],
    ['invalid_gate', 'a boolean gate', { ...valid, gate: { ...gateOf(ANYONE), view: true } }],
    [
      'invalid_gate',
      'a forged public rule',
      { ...valid, gate: { ...gateOf(ANYONE), view: { kind: 'public', reason: 'x' } } },
    ],
    [
      'invalid_gate',
      'a malformed action',
      { ...valid, gate: { ...gateOf(ANYONE), 'a:b': ANYONE } },
    ],
    ['invalid_scope', 'no scope', { ...valid, scope: undefined }],
    ['invalid_scope', 'a forged owner', { ...valid, scope: { owner: 'authorId' } }],
    ['invalid_record', 'a list rule', { ...valid, record: { list: ANYONE } }],
    ['invalid_record', 'a create rule', { ...valid, record: { create: ANYONE } }],
    ['invalid_record', 'a rule of no action', { ...valid, record: { archive: ANYONE } }],
    ['invalid_record', 'a rule that is no function', { ...valid, record: { update: true } }],
    ['invalid_fields', 'an unknown field mode', { ...valid, fields: { see: {} } }],
    ['invalid_fields', 'a boolean field rule', { ...valid, fields: { read: { status: false } } }],
    [
      'missing_examples',
      'a record rule without examples',
      { ...valid, record: { update: ANYONE } },
    ],
    [
      'missing_examples',
      'a record rule without a denial',
      { ...valid, record: { update: ANYONE }, examples: { allow: [example], deny: [] } },
    ],
    [
      'invalid_examples',
      'an example of a hand-built actor',
      {
        ...valid,
        record: { update: ANYONE },
        examples: { allow: [{ ...example, actor: { kind: 'anonymous' } }], deny: [example] },
      },
    ],
    ...(
      [
        ['a misspelt example field', { ...example, tenantId: 't1' }],
        ['a tenant without an id', { ...example, tenant: { role: 'owner' } }],
        ['a tenant of an empty role', { ...example, tenant: { id: 't1', role: '' } }],
        ['a tenant with a misspelt field', { ...example, tenant: { id: 't1', roles: 'owner' } }],
      ] as const
    ).map(
      ([what, entry]) =>
        [
          'invalid_examples',
          what,
          {
            ...valid,
            record: { update: ANYONE },
            examples: { allow: [entry], deny: [example] },
          },
        ] as const,
    ),
    [
      'invalid_examples',
      'an example of an action without a rule',
      {
        ...valid,
        record: { update: ANYONE },
        examples: { allow: [{ ...example, action: 'view' }], deny: [example] },
      },
    ],
  ];
  for (const [problem, what, definition] of refused) {
    it(`refuses ${what}: ${problem}`, () => {
      assert.throws(
        () => definePolicy(definition as PolicyDefinition<Post>),
        (error: unknown) =>
          PolicyErrors.is(error, 'invalid_definition') && error.context.problem === problem,
      );
    });
  }

  it('refuses a malformed rule, owner or reason', () => {
    const helpers = {
      role,
      tenantRole,
      signedBy,
      anyOf,
      allOf,
      owner,
      unscoped,
    } as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const make of [
      () => helpers.role?.(''),
      () => helpers.tenantRole?.(1),
      () => helpers.signedBy?.({ id: '' }),
      () => helpers.anyOf?.(),
      () => helpers.allOf?.(publicAccess('anyone')),
      () => helpers.anyOf?.(true),
      () => helpers.owner?.('a.b'),
      () => helpers.unscoped?.(''),
      () => helpers.unscoped?.('two\nlines'),
    ]) {
      assert.throws(make, /invalid/);
    }
  });

  it('returns frozen data with no rule on it, branded', async () => {
    const policy = policyOf(anyOf(role('editor'), allOf(systemOnly(), signedBy({ id: 'x' }))));
    assert.ok(isPolicy(policy));
    assert.ok(Object.isFrozen(policy) && Object.isFrozen(policy.gate));
    assert.deepEqual(policy.gate.publish, {
      kind: 'any',
      of: [
        { kind: 'role', role: 'editor' },
        { kind: 'all', of: [{ kind: 'system' }, { kind: 'signature', verifier: 'x' }] },
      ],
    });
    assert.ok(!JSON.stringify(policy).includes('function'));
    const copy = { ...policy } as unknown as AnyPolicy;
    assert.equal(isPolicy(copy), false);
    await assert.rejects(decideGate(copy, 'view', context(createTestUser())), /invalid/);
  });

  it('keeps the rules it was defined with, whatever happens to the definition', async () => {
    const gateRules = { ...gateOf(role('editor')) };
    const policy = definePolicy<Post>({
      name: 'posts',
      gate: gateRules,
      scope: () => 'none',
    });
    gateRules.view = ANYONE;
    assert.equal(word(await decideGate(policy, 'view', context(createTestUser()))), 'rule');
  });
});

describe('policyAccess', () => {
  const surface = (access: ReturnType<typeof policyAccess>, pattern: string) => ({
    id: `GET ${pattern}`,
    kind: 'api' as const,
    match: { methods: ['GET'] as const, pattern },
    access,
    action: 'read',
    credentials: [],
    owner: 'app',
  });

  it('fails registration of a second policy under one name, and takes one policy twice', () => {
    const policy = policyOf(ANYONE);
    const registry = createSurfaceRegistry();
    registry.add(surface(policyAccess(policy, 'view'), '/posts/:id'));
    registry.add(surface(policyAccess(policy, 'list'), '/posts'));
    const second = policyOf(ANYONE, { gate: { ...gateOf(ANYONE), list: publicAccess('open') } });
    for (const action of ['view', 'list'] as const) {
      assert.throws(
        () => registry.add(surface(policyAccess(second, action), `/other/${action}`)),
        (error: unknown) =>
          SurfaceErrors.is(error, 'duplicate_policy') && error.context.policy === 'posts',
      );
    }
  });

  it('is public only where the rule is, and throws what its gate failed with', async () => {
    const policy = policyOf(
      () => {
        throw new Error('rule down');
      },
      {
        gate: {
          ...gateOf(ANYONE),
          list: publicAccess('open'),
          view: OUTCOMES.find(({ what }) => what === 'a throw')?.run as UserRule,
        },
      },
    );
    assert.equal(isPublicAccess(policyAccess(policy, 'list')), true);
    const ref = policyAccess(policy, 'view');
    assert.equal(isPublicAccess(ref), false);
    await assert.rejects(
      async () => accessCheck(ref)?.(context(createTestUser()) as never),
      (error: unknown) => PolicyErrors.is(error, 'rule_failed'),
    );
    assert.equal(await accessCheck(ref)?.(context(anonymousActor) as never), false);
    assert.throws(
      () => policyAccess(policy, 'archive' as 'view'),
      (error: unknown) => PolicyErrors.is(error, 'unknown_action'),
    );
  });

  it('decides a route of an assembled app, where a duplicate name fails assembly', async () => {
    const reported: unknown[] = [];
    const app = (policies: readonly (readonly [string, AnyPolicy])[]) => {
      const { routes, contributions } = createHttpRoutes({
        owner: 'acme',
        origin: 'code-plugin',
        allow: { mount: true, guard: false, transform: false },
      });
      for (const [path, policy] of policies) {
        routes.add({
          methods: ['GET'],
          path,
          access: policyAccess(policy, 'view'),
          credentials: ['cookie'],
          handler: () => Response.json({ reached: true }),
        });
      }
      return createApp({
        manifest: { entries: [], byRoute: new Map(), notFound: [] },
        contributions: contributions(),
        authenticator: createTestAuthenticator({ user: createTestUser({ roles: ['reader'] }) }),
        onError: (error) => {
          reported.push(error);
        },
      });
    };
    const running = await app([
      ['/acme/read', policyOf(role('reader'))],
      ['/acme/edit', policyOf(role('editor'), { name: 'editors' })],
      [
        '/acme/down',
        policyOf(OUTCOMES.find(({ what }) => what === 'a rejection')?.run as UserRule, {
          name: 'down',
        }),
      ],
    ]);
    const get = async (path: string, signedIn: boolean): Promise<Response> =>
      running.fetch(
        new Request(`${TEST_ORIGIN}${path}`, {
          headers: signedIn ? { cookie: `${TEST_SESSION_COOKIE}=1` } : {},
        }),
      );
    assert.equal((await get('/acme/read', false)).status, 401);
    assert.equal((await get('/acme/read', true)).status, 200);
    assert.equal((await get('/acme/edit', true)).status, 403);
    assert.equal(reported.length, 0);
    const down = await get('/acme/down', true);
    assert.equal(down.status, 503);
    assert.match(down.headers.get('cache-control') ?? '', /no-store/);
    const text = await down.text();
    assert.ok(
      text.includes('access.fault') && !text.includes('policy') && !text.includes('rule down'),
    );
    assert.equal(reported.length, 1);
    assert.ok(PolicyErrors.is(reported[0], 'rule_failed'));

    await assert.rejects(
      app([
        ['/acme/one', policyOf(role('reader'))],
        ['/acme/two', policyOf(role('reader'))],
      ]),
      (error: unknown) => SurfaceErrors.is(error, 'duplicate_policy'),
    );
  });
});
