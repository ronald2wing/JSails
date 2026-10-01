/**
 * The authenticator contract (`security/authenticator.ts`) on its own: what
 * the carrier holds, when the authenticator is not called at all, and how
 * `authenticateRequest` holds an answer to the surface (a kind the surface
 * does not accept is a rejection, a service actor or a malformed answer a
 * fault, a throw a fault), and the plugin that provides one.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { authenticatorPlugin } from '../../src/security/authenticator-plugin.js';
import {
  AuthenticatorErrors,
  authenticatorToken,
  defineAuthenticator,
  isAuthenticator,
  type AuthenticationResult,
  type CredentialCarrier,
} from '../../src/security/authenticator.js';
import { authenticateRequest, readCarrier } from '../../src/security/authenticate-request.js';
import type { CredentialKind } from '../../src/security/credentials.js';
import { anonymousActor, systemActor } from '../../src/security/principal.js';
import { createTestAuthenticator, createTestUser } from '../../src/testing/fixtures.js';
import { testPlugin } from '../../src/testing/plugin-harness.js';

const BOTH: readonly CredentialKind[] = ['cookie', 'token'];

function request(headers: Record<string, string>): Request {
  return new Request('http://localhost/x', { headers });
}

/** An authenticator of the `sid` cookie and `authorization` answering `answer`, recording its calls. */
function recording(answer: (carrier: CredentialCarrier) => unknown) {
  const calls: { carrier: CredentialCarrier; accept: readonly CredentialKind[] }[] = [];
  const authenticator = defineAuthenticator({
    cookieNames: ['sid'],
    headerNames: ['Authorization'],
    authenticate: (carrier, accept) => {
      calls.push({ carrier, accept });
      return answer(carrier) as AuthenticationResult;
    },
  });
  return { authenticator, calls };
}

describe('readCarrier', () => {
  const { authenticator } = recording(() => ({ actor: anonymousActor }));

  it('holds only the declared names that are present and non-empty, raw', () => {
    const carrier = readCarrier(
      request({
        cookie: 'theme=dark; sid=a%20b; other=1',
        authorization: 'Bearer t',
        'x-api-key': 'k',
      }),
      authenticator,
    );
    assert.deepEqual([...(carrier?.cookies ?? [])], [['sid', 'a%20b']]);
    assert.deepEqual([...(carrier?.headers ?? [])], [['authorization', 'Bearer t']]);
    assert.ok(Object.isFrozen(carrier));
  });

  it('is undefined for a request carrying none of them', () => {
    const cases: readonly Record<string, string>[] = [
      {},
      { cookie: 'theme=dark' },
      { cookie: 'sid=' },
      { authorization: ' ' },
    ];
    for (const headers of cases) {
      assert.equal(
        readCarrier(request(headers), authenticator),
        undefined,
        JSON.stringify(headers),
      );
    }
  });
});

describe('authenticateRequest', () => {
  it('calls nothing without an authenticator, an accepted kind, or a carried credential', async () => {
    const { authenticator, calls } = recording(() => ({ actor: createTestUser() }));
    const cookie = request({ cookie: 'sid=1' });
    for (const [subject, accept, req] of [
      [undefined, BOTH, cookie],
      [authenticator, [], cookie],
      [authenticator, BOTH, request({ cookie: 'theme=dark' })],
      // A browser attaches the cookie everywhere: on a token-only surface it is no credential.
      [authenticator, ['token'], cookie],
    ] as const) {
      const outcome = await authenticateRequest(subject, req, accept);
      assert.deepEqual(outcome, { kind: 'actor', actor: anonymousActor });
    }
    assert.equal(calls.length, 0);
  });

  it('shows a token-only surface the header and never the cookie beside it', async () => {
    const token = createTestUser({
      credential: { kind: 'token', id: 't', issuedAt: 0, expiresAt: 1e13, scopes: '*' },
    });
    const { authenticator, calls } = recording(() => ({ actor: token }));
    const outcome = await authenticateRequest(
      authenticator,
      request({ cookie: 'sid=1', authorization: 'Bearer t' }),
      ['token'],
    );
    assert.deepEqual(outcome, { kind: 'actor', actor: token });
    assert.equal(calls[0]?.carrier.cookies.size, 0);
    assert.deepEqual(calls[0]?.accept, ['token']);
    assert.ok(Object.isFrozen(calls[0]?.accept));
  });

  it('turns a user whose credential kind the surface does not accept into a rejection', async () => {
    const token = createTestUser({
      credential: { kind: 'token', id: 't', issuedAt: 0, expiresAt: 1e13, scopes: '*' },
    });
    const { authenticator } = recording(() => ({ actor: token }));
    const outcome = await authenticateRequest(
      authenticator,
      request({ authorization: 'Bearer t' }),
      ['cookie'],
    );
    assert.equal(outcome.kind, 'rejected');
    assert.equal(outcome.kind === 'rejected' && outcome.credential, 'token');
    assert.equal(outcome.kind === 'rejected' && outcome.reason, 'invalid');
  });

  it('passes a rejection through with the carrier it was read from', async () => {
    const { authenticator } = recording(() => ({ rejected: 'expired', credential: 'cookie' }));
    const outcome = await authenticateRequest(authenticator, request({ cookie: 'sid=1' }), BOTH);
    assert.equal(outcome.kind, 'rejected');
    if (outcome.kind !== 'rejected') return;
    assert.equal(outcome.reason, 'expired');
    assert.deepEqual([...outcome.carrier.cookies.keys()], ['sid']);
  });

  it('answers a throw, a service actor and a malformed answer as a fault', async () => {
    const boom = new Error('store down');
    const answers: readonly (() => unknown)[] = [
      () => {
        throw boom;
      },
      () => Promise.reject(boom),
      () => ({ actor: systemActor('job:x') }),
      () => ({ actor: { ...createTestUser() } }),
      () => ({ actor: Object.freeze({ ...createTestUser() }) }),
      () => ({
        actor: Object.freeze({ kind: 'user', id: 'u1', roles: [], credential: { kind: 'cookie' } }),
      }),
      () => ({ actor: { kind: 'anonymous' } }),
      () => ({ rejected: 'nope', credential: 'cookie' }),
      () => ({ rejected: 'invalid', credential: 'session' }),
      () => null,
      () => 'u1',
    ];
    for (const answer of answers) {
      const { authenticator } = recording(answer);
      const outcome = await authenticateRequest(authenticator, request({ cookie: 'sid=1' }), BOTH);
      assert.equal(outcome.kind, 'fault', String(answer));
    }
    const { authenticator } = recording(() => null);
    const outcome = await authenticateRequest(authenticator, request({ cookie: 'sid=1' }), BOTH);
    assert.ok(outcome.kind === 'fault' && outcome.error instanceof AuthenticatorErrors.Error);
    assert.equal(
      outcome.kind === 'fault' && (outcome.error as { code?: unknown }).code,
      'authenticator.invalid_result',
    );
  });
});

describe('defineAuthenticator', () => {
  it('lowercases and deduplicates the header names and freezes the result', () => {
    const authenticator = defineAuthenticator({
      headerNames: ['Authorization', 'authorization', 'X-Api-Key'],
      authenticate: () => ({ actor: anonymousActor }),
    });
    assert.deepEqual(authenticator.headerNames, ['authorization', 'x-api-key']);
    assert.deepEqual(authenticator.cookieNames, []);
    assert.ok(Object.isFrozen(authenticator));
    assert.equal(isAuthenticator(authenticator), true);
    assert.equal(isAuthenticator({ cookieNames: 'sid', authenticate: () => null }), false);
  });

  it('refuses a definition without a function or a valid name, value-free', () => {
    const authenticate = () => ({ actor: anonymousActor });
    for (const options of [
      { authenticate },
      { cookieNames: [], headerNames: [], authenticate },
      { cookieNames: ['bad name'], authenticate },
      { headerNames: ['secret:value'], authenticate },
      { cookieNames: ['sid'] },
    ]) {
      assert.throws(
        () => defineAuthenticator(options as never),
        (error: unknown) =>
          error instanceof AuthenticatorErrors.Error &&
          error.code === 'authenticator.invalid_authenticator' &&
          !error.message.includes('secret'),
      );
    }
  });
});

describe('authenticatorPlugin', () => {
  it('provides the authenticator its options define, inertly', async () => {
    const run = await testPlugin(
      authenticatorPlugin(createTestAuthenticator({ cookieNames: ['sid'], headerNames: [] })),
    );
    try {
      assert.deepEqual(run.provided, [authenticatorToken]);
      const authenticator = run.services.get(authenticatorToken);
      assert.deepEqual(authenticator.cookieNames, ['sid']);
      assert.deepEqual(authenticator.headerNames, []);
    } finally {
      await run.close();
    }
  });

  it('refuses options that do not define an authenticator', () => {
    assert.throws(() => authenticatorPlugin({ cookieNames: ['sid'] } as never), {
      code: 'config.invalid_options',
    });
  });
});
