/**
 * The actor model (`security/principal.ts`): the validating, deeply frozen
 * user builder, the system actor, the one anonymous actor, and the
 * predicates that read them.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ActorErrors,
  anonymousActor,
  hasRole,
  isActor,
  isUser,
  systemActor,
  userPrincipal,
  type UserPrincipalInit,
} from '../../src/security/principal.js';

const INIT: UserPrincipalInit = {
  id: 'u1',
  roles: ['admin', 'admin', 'editor'],
  emailVerified: true,
  amr: ['password', 'totp'],
  authenticatedAt: 1_700_000_000_000,
  authzVersion: '3',
  credential: {
    kind: 'cookie',
    id: 'session-1',
    issuedAt: 1_700_000_000_000,
    expiresAt: 1_800_000_000_000,
    scopes: ['read'],
    tenantId: 't1',
  },
  claims: { name: 'Ada', profile: { locale: 'en' } },
};

/** The `problem` of the `actor.invalid_principal` that building `init` throws. */
function problemOf(init: unknown): unknown {
  try {
    userPrincipal(init as UserPrincipalInit);
  } catch (error) {
    assert.ok(error instanceof ActorErrors.Error);
    assert.equal(error.code, 'actor.invalid_principal');
    return (error.context as { problem?: unknown }).problem;
  }
  assert.fail('expected actor.invalid_principal');
}

describe('userPrincipal', () => {
  it('builds a user with its roles deduplicated and mfa read from amr', () => {
    const user = userPrincipal(INIT);
    assert.equal(user.kind, 'user');
    assert.equal(user.id, 'u1');
    assert.deepEqual(user.roles, ['admin', 'editor']);
    assert.equal(user.mfa, true);
    assert.deepEqual(user.amr, ['password', 'totp']);
    assert.equal(user.credential.tenantId, 't1');
    assert.deepEqual(user.claims, { name: 'Ada', profile: { locale: 'en' } });
  });

  it('defaults roles, amr and claims to empty, and mfa to false without a second factor', () => {
    const { roles: _roles, amr: _amr, claims: _claims, ...bare } = INIT;
    const user = userPrincipal(bare);
    assert.deepEqual(user.roles, []);
    assert.deepEqual(user.amr, []);
    assert.deepEqual(user.claims, {});
    assert.equal(user.mfa, false);
    assert.equal(userPrincipal({ ...INIT, amr: ['totp'], mfa: false }).mfa, false);
  });

  it('freezes the actor all the way down and copies what it was given', () => {
    const roles = ['admin'];
    const claims = { profile: { locale: 'en' } };
    const user = userPrincipal({ ...INIT, roles, claims });
    for (const value of [user, user.roles, user.amr, user.credential, user.claims]) {
      assert.ok(Object.isFrozen(value));
    }
    assert.ok(Object.isFrozen(user.claims.profile));
    roles.push('owner');
    claims.profile.locale = 'fr';
    assert.deepEqual(user.roles, ['admin']);
    assert.deepEqual(user.claims, { profile: { locale: 'en' } });
  });

  it('names the malformed field and never echoes its value', () => {
    const cases: readonly (readonly [unknown, string])[] = [
      [null, 'invalid_id'],
      [{ ...INIT, id: '' }, 'invalid_id'],
      [{ ...INIT, id: 7 }, 'invalid_id'],
      [{ ...INIT, roles: ['admin', ''] }, 'invalid_roles'],
      [{ ...INIT, roles: 'admin' }, 'invalid_roles'],
      [{ ...INIT, amr: ['sms'] }, 'invalid_amr'],
      [{ ...INIT, amr: ['oauth:GitHub'] }, 'invalid_amr'],
      [{ ...INIT, emailVerified: 'yes' }, 'invalid_flag'],
      [{ ...INIT, mfa: 1 }, 'invalid_flag'],
      [{ ...INIT, authenticatedAt: -1 }, 'invalid_time'],
      [{ ...INIT, authenticatedAt: Number.NaN }, 'invalid_time'],
      [{ ...INIT, authzVersion: 3 }, 'invalid_version'],
      [{ ...INIT, credential: { ...INIT.credential, kind: 'session' } }, 'invalid_credential'],
      [{ ...INIT, credential: { ...INIT.credential, id: '' } }, 'invalid_credential'],
      [{ ...INIT, credential: { ...INIT.credential, scopes: 'all' } }, 'invalid_credential'],
      [{ ...INIT, credential: { ...INIT.credential, tenantId: '' } }, 'invalid_credential'],
      [{ ...INIT, credential: 'secret-token' }, 'invalid_credential'],
      [{ ...INIT, claims: ['a'] }, 'invalid_claims'],
      [{ ...INIT, claims: { run: () => 'secret' } }, 'invalid_claims'],
    ];
    for (const [init, problem] of cases) {
      assert.equal(problemOf(init), problem, JSON.stringify(init));
    }
    try {
      userPrincipal({ ...INIT, credential: 'secret-token' } as never);
    } catch (error) {
      assert.doesNotMatch((error as Error).message, /secret-token/);
    }
  });

  it('takes JSON data alone as claims, at any depth', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.a = cyclic;
    cyclic.b = [cyclic];
    class Profile {
      locale = 'en';
    }
    const refused: readonly unknown[] = [
      new Date(0),
      new Map([['a', 1]]),
      new Set(['acme']),
      /x/,
      1n,
      undefined,
      Symbol('x'),
      Number.NaN,
      Number.POSITIVE_INFINITY,
      new Uint8Array(2),
      new Profile(),
      new Array<number>(2),
      cyclic,
    ];
    for (const value of refused) {
      for (const claims of [{ value }, { nested: { list: [value] } }]) {
        assert.equal(problemOf({ ...INIT, claims }), 'invalid_claims', typeof value);
      }
    }
    const shared = { id: 'acme' };
    assert.deepEqual(userPrincipal({ ...INIT, claims: { a: shared, b: shared } }).claims, {
      a: shared,
      b: shared,
    });
    const claims = JSON.parse(
      '{"text":"a","flag":true,"none":null,"list":[1,{"x":-0.5}],"__proto__":{"admin":true}}',
    ) as UserPrincipalInit['claims'];
    const user = userPrincipal({ ...INIT, claims });
    assert.deepEqual(JSON.parse(JSON.stringify(user.claims)), claims);
    assert.equal(Object.getPrototypeOf(user.claims), Object.prototype);
  });

  it('gives request code nothing in the actor it could change', () => {
    const user = userPrincipal({ ...INIT, claims: { tenants: ['acme', { id: 'x' }] } });
    const pending: unknown[] = [user];
    while (pending.length > 0) {
      const value = pending.pop();
      if (value === null || typeof value !== 'object') continue;
      assert.ok(Object.isFrozen(value));
      assert.ok(Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype);
      pending.push(...Object.values(value));
    }
  });

  it('accepts an OAuth provider method and every scope form', () => {
    assert.deepEqual(userPrincipal({ ...INIT, amr: ['oauth:github'] }).amr, ['oauth:github']);
    const all = userPrincipal({ ...INIT, credential: { ...INIT.credential, scopes: '*' } });
    assert.equal(all.credential.scopes, '*');
  });
});

describe('systemActor', () => {
  it('is a frozen service principal carrying its reason', () => {
    const actor = systemActor('job:send-invoice');
    assert.deepEqual(actor, {
      kind: 'service',
      id: 'system',
      via: 'system',
      reason: 'job:send-invoice',
    });
    assert.ok(Object.isFrozen(actor));
  });

  it('refuses an empty or overlong reason', () => {
    for (const reason of ['', 'x'.repeat(201), 7]) {
      assert.throws(
        () => systemActor(reason as string),
        (error: unknown) =>
          error instanceof ActorErrors.Error && error.code === 'actor.invalid_reason',
      );
    }
  });
});

describe('the actor predicates', () => {
  const user = userPrincipal(INIT);

  it('reads the kind and the roles, and never sees a user in anyone else', () => {
    assert.equal(isUser(user), true);
    for (const other of [anonymousActor, systemActor('command:x'), null, undefined]) {
      assert.equal(isUser(other), false);
      assert.equal(hasRole(other, 'admin'), false);
    }
    assert.equal(hasRole(user, 'admin'), true);
    assert.equal(hasRole(user, 'owner'), false);
  });

  it('gives the anonymous actor no id', () => {
    assert.deepEqual(Object.keys(anonymousActor), ['kind']);
    assert.ok(Object.isFrozen(anonymousActor));
  });

  it('accepts only the actors the builders make, whatever else has their shape', () => {
    for (const actor of [user, anonymousActor, systemActor('job:x')]) {
      assert.equal(isActor(actor), true);
    }
    for (const value of [
      { ...user },
      Object.freeze({ ...user }),
      structuredClone(user),
      Object.create(user) as unknown,
      { kind: 'anonymous' },
      Object.freeze({ kind: 'anonymous' }),
      Object.freeze({ kind: 'user', id: 'u1', roles: [], credential: { kind: 'token' } }),
      Object.freeze({ kind: 'service', id: 'system', via: 'system', reason: 'x' }),
      Object.freeze({ kind: 'root' }),
      null,
      'user',
    ]) {
      assert.equal(isActor(value), false, JSON.stringify(value));
    }
  });
});
