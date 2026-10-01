/**
 * Tests for the role helpers: `requireRole` and `adminOnly` are default-deny
 * predicates over a user actor's roles (read from the actor itself or from
 * anything carrying one), and never throw.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { anonymousActor, systemActor } from 'jsails/security';

import type { Auth } from '../src/better-auth.js';
import { adminOnly, requireRole, setUserRole } from '../src/index.js';
import { requestContext, userWithRoles } from './fixtures.js';

describe('role helpers', () => {
  it('requireRole allows only a user holding one of the named roles and never throws', () => {
    const gate = requireRole('admin', 'editor');
    assert.equal(gate(userWithRoles(['admin'])), true);
    assert.equal(gate(userWithRoles(['viewer', 'editor'])), true);
    assert.equal(gate(userWithRoles(['viewer'])), false);
    assert.equal(gate(userWithRoles([])), false);
    for (const nobody of [anonymousActor, systemActor('job:x'), null, undefined]) {
      assert.equal(gate(nobody), false);
    }
    assert.equal(gate({ actor: { kind: 'user' } } as never), false);
  });

  it('adminOnly allows only the admin role', () => {
    assert.equal(adminOnly(userWithRoles(['admin'])), true);
    assert.equal(adminOnly(userWithRoles(['viewer'])), false);
    assert.equal(adminOnly(anonymousActor), false);
  });
});

describe('role helpers with a request context', () => {
  it('read the roles from context.actor, as the documented page example passes it', () => {
    assert.equal(adminOnly(requestContext(userWithRoles(['admin']))), true);
    assert.equal(adminOnly(requestContext()), false);
    assert.equal(requireRole('editor')(requestContext(userWithRoles(['viewer']))), false);
  });
});

describe('setUserRole', () => {
  function fakeUsers() {
    const roles = new Map<string, string | null>([['u1', null]]);
    const auth = {
      $context: Promise.resolve({
        internalAdapter: {
          findUserByEmail: async (email: string) =>
            email === 'ada@example.com' ? { user: { id: 'u1' } } : null,
          updateUser: async (id: string, data: { role: string | null }) => {
            roles.set(id, data.role);
          },
        },
      }),
    } as unknown as Auth;
    return { auth, roles };
  }

  it('assigns and clears a role by normalized email', async () => {
    const { auth, roles } = fakeUsers();
    assert.equal(await setUserRole(auth, ' Ada@Example.com ', 'admin'), true);
    assert.equal(roles.get('u1'), 'admin');
    assert.equal(await setUserRole(auth, 'ada@example.com', null), true);
    assert.equal(roles.get('u1'), null);
  });

  it('reports an unknown email and rejects an empty role', async () => {
    const { auth } = fakeUsers();
    assert.equal(await setUserRole(auth, 'nobody@example.com', 'admin'), false);
    await assert.rejects(setUserRole(auth, 'ada@example.com', ' '), TypeError);
  });
});
