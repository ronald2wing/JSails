/**
 * Tests for the API-token service: it admits only a user signed in by the
 * session cookie (never a token, never anonymous) and validates names and
 * lifetimes. The plugin options resolver is covered too; resolving a
 * presented token is the authenticator's (`authenticator.test.ts`).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ApiTokenError,
  createApiTokenService,
  resolveApiTokensOptions,
} from '../src/api-token-service.js';
import type { ApiTokenStore } from '../src/api-token-store.js';
import { anonymousActor } from 'jsails/security';

import { cookieUser, createInMemoryTokenStore, requestContext, tokenUser } from './fixtures.js';

describe('resolveApiTokensOptions', () => {
  it('defaults to disabled, the authorization header, and 30 days', () => {
    assert.deepEqual(resolveApiTokensOptions(), {
      enabled: false,
      headerName: 'authorization',
      expiresInDays: 30,
    });
  });

  it('rejects a header name with control characters and an out-of-range lifetime', () => {
    assert.throws(() => resolveApiTokensOptions({ headerName: 'x\ny' }), {
      name: 'TypeError',
    });
    assert.throws(() => resolveApiTokensOptions({ expiresInDays: 0 }), { name: 'TypeError' });
    assert.throws(() => resolveApiTokensOptions({ expiresInDays: 3651 }), { name: 'TypeError' });
  });
});

describe('createApiTokenService', () => {
  function createService(store: ApiTokenStore) {
    return createApiTokenService({ store, expiresInDays: 30 });
  }

  it('creates, lists, and revokes a token for a cookie-authenticated user', async () => {
    const store = createInMemoryTokenStore();
    const service = createService(store);

    const created = await service.createApiToken(requestContext(cookieUser()), {
      name: '  ci  ',
    });
    assert.equal(created.name, 'ci');
    assert.equal(typeof created.token, 'string');

    const listed = await service.listApiTokens(requestContext(cookieUser()));
    assert.equal(listed.length, 1);
    assert.ok(!Object.prototype.hasOwnProperty.call(listed[0], 'token'));

    assert.equal(await service.revokeApiToken(requestContext(cookieUser()), created.id), true);
    assert.equal(await service.revokeApiToken(requestContext(cookieUser()), created.id), false);
  });

  it('refuses anonymous and a token-authenticated user: a token never manages tokens', async () => {
    const store = createInMemoryTokenStore();
    const service = createService(store);
    for (const actor of [anonymousActor, tokenUser()]) {
      await assert.rejects(
        service.createApiToken(requestContext(actor), { name: 'ci' }),
        (error: unknown) =>
          error instanceof ApiTokenError && error.code === 'unauthorized' && error.status === 401,
      );
      await assert.rejects(service.listApiTokens(requestContext(actor)), ApiTokenError);
      await assert.rejects(service.revokeApiToken(requestContext(actor), 'tok-1'), ApiTokenError);
    }
    assert.equal(store.rows.size, 0);
  });

  it('validates names and lifetimes', async () => {
    const service = createService(createInMemoryTokenStore());
    const user = cookieUser();

    for (const name of ['', '   ', 'a'.repeat(201), 'bad\nname']) {
      await assert.rejects(
        service.createApiToken(requestContext(user), { name }),
        (error: unknown) => error instanceof ApiTokenError && error.status === 400,
      );
    }

    for (const expiresInDays of [0, -1, 3651, 1.5]) {
      await assert.rejects(
        service.createApiToken(requestContext(user), { name: 'ci', expiresInDays }),
        (error: unknown) => error instanceof ApiTokenError && error.status === 400,
      );
    }
  });
});
