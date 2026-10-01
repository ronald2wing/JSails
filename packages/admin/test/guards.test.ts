/**
 * Tests for the admin guards: form-body parsing drops prototype keys and an
 * untouched file input, and the actor gate authorizes a cookie-authenticated
 * user once per request, failing closed (anonymous, a token, a refusal) and
 * reporting a throwing authorize through `onError`.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { RequestContext } from 'jsails';
import { anonymousActor, systemActor, type Actor } from 'jsails/security';
import { createTestRequestContext, createTestUser } from 'jsails/testing';

import { defineAdminPanel, type AdminErrorContext } from '../src/index.js';
import { authorizedAdminActor, readFormBodyAndFiles } from '../src/guards.js';
import { SESSION } from './fixtures.js';

/** A request context acting for `actor`. */
function contextFor(actor: Actor): RequestContext {
  return createTestRequestContext({ actor });
}
describe('admin guards', () => {
  it('parses a form body and drops dangerous prototype keys', async () => {
    const request = new Request('http://localhost/x', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ a: '1', __proto__: 'evil' }).toString(),
    });
    const body = await readFormBodyAndFiles(request);
    assert.deepEqual(body.values, { a: '1' });
  });

  it('drops the empty part an untouched file input submits but keeps a real upload', async () => {
    const form = new FormData();
    form.set('note', 'kept');
    form.set('photo', new File([], ''));
    form.set('doc', new File([new Uint8Array([1, 2])], 'a.bin'));
    const parsed = await readFormBodyAndFiles(
      new Request('http://localhost/x', { method: 'POST', body: form }),
    );
    assert.equal(parsed.values['note'], 'kept');
    // The untouched input is never a file part, whatever string the parser keeps.
    assert.deepEqual([...parsed.files.keys()], ['doc']);
  });

  it('authorizes a cookie-authenticated user, failing closed', async () => {
    const allow = defineAdminPanel({ authorize: () => true });
    assert.equal(await authorizedAdminActor(allow, contextFor(SESSION)), SESSION);

    const deny = defineAdminPanel({ authorize: () => false });
    assert.equal(await authorizedAdminActor(deny, contextFor(SESSION)), null);

    const truthy = defineAdminPanel({ authorize: () => 'yes' as never });
    assert.equal(await authorizedAdminActor(truthy, contextFor(SESSION)), null);
  });

  it('authorizes once per request for the access check and the handler', async () => {
    const seen: Actor[] = [];
    const panel = defineAdminPanel({
      authorize: (actor) => {
        seen.push(actor);
        return true;
      },
    });
    const context = contextFor(SESSION);
    assert.equal(
      await authorizedAdminActor(panel, context),
      await authorizedAdminActor(panel, context),
    );
    assert.deepEqual(seen, [SESSION]);
    await authorizedAdminActor(panel, contextFor(SESSION));
    assert.equal(seen.length, 2);
  });

  it('refuses anonymous, the system, and a token-authenticated user before authorize runs', async () => {
    let authorized = 0;
    const panel = defineAdminPanel({
      authorize: () => {
        authorized += 1;
        return true;
      },
    });
    const token = createTestUser({
      credential: { kind: 'token', id: 'tok-1', issuedAt: 0, expiresAt: 2e12, scopes: '*' },
      roles: ['admin'],
    });
    for (const actor of [anonymousActor, systemActor('job:x'), token]) {
      assert.equal(await authorizedAdminActor(panel, contextFor(actor)), null, actor.kind);
    }
    assert.equal(authorized, 0);
  });

  it('reports a throwing authorize through onError', async () => {
    const reports: AdminErrorContext[] = [];
    const broken = defineAdminPanel({
      authorize: () => {
        throw new Error('policy store down');
      },
      onError: (_error, context) => {
        reports.push(context);
      },
    });
    assert.equal(await authorizedAdminActor(broken, contextFor(SESSION)), null);
    assert.deepEqual(reports, [{ surface: 'authorize' }]);
  });
});
