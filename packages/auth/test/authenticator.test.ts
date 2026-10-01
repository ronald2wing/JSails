/**
 * The `auth` plugin's authenticator (`authenticator.ts`) through core's
 * `authenticateRequest`: what it declares, how a session cookie, a CLI
 * session token and an API token become a user actor, the precedence of a
 * header token over the cookie, and that a credential Better Auth does not
 * know is rejected (a failing lookup a fault), never quietly anonymous.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { authenticateRequest, type CredentialKind } from 'jsails/security';

import { createAuthAuthenticator, SESSION_COOKIE_NAMES } from '../src/index.js';
import { createInMemoryTokenStore, fakeAuth, ORIGIN, SESSION_COOKIE, USER_ID } from './fixtures.js';

const BOTH: readonly CredentialKind[] = ['cookie', 'token'];
const CREATED = new Date('2024-01-01T00:00:00.000Z');
const EXPIRY = new Date('2099-01-01T00:00:00.000Z');

/** A Better Auth answer for the session `id` of the test user. */
function sessionOf(id: string, extra: Record<string, unknown> = {}, role?: string) {
  return {
    session: { id, createdAt: CREATED, expiresAt: EXPIRY, userAgent: null, ...extra },
    user: {
      id: USER_ID,
      name: 'Ada',
      email: 'ada@example.com',
      emailVerified: true,
      ...(role === undefined ? {} : { role }),
    },
  };
}

/** A Better Auth stub whose `getSession` answers `answer`, recording each call's input. */
function recordingAuth(answer: (input: { headers: Headers; query?: unknown }) => unknown) {
  const calls: { cookie: string | null; authorization: string | null; query?: unknown }[] = [];
  const auth = fakeAuth({
    getSession: async (input: { headers: Headers; query?: unknown }) => {
      calls.push({
        cookie: input.headers.get('cookie'),
        authorization: input.headers.get('authorization'),
        query: input.query,
      });
      return answer(input);
    },
  });
  return { auth, calls };
}

function request(headers: Record<string, string>): Request {
  return new Request(`${ORIGIN}/`, { headers });
}

describe('createAuthAuthenticator', () => {
  it("declares Better Auth's session cookies and the token headers", () => {
    const { auth } = recordingAuth(() => null);
    const plain = createAuthAuthenticator({ getAuth: () => auth });
    assert.deepEqual(plain.cookieNames, [...SESSION_COOKIE_NAMES]);
    assert.deepEqual(plain.headerNames, ['authorization']);
    const withTokens = createAuthAuthenticator({
      getAuth: () => auth,
      apiTokens: { store: createInMemoryTokenStore(), headerName: 'X-API-Token' },
    });
    assert.deepEqual(withTokens.headerNames, ['authorization', 'x-api-token']);
  });

  it('answers a session cookie with the user, its role, claims and session credential', async () => {
    const { auth, calls } = recordingAuth(() => sessionOf('session-1', {}, 'admin'));
    const authenticator = createAuthAuthenticator({ getAuth: () => auth });
    const outcome = await authenticateRequest(
      authenticator,
      request({ cookie: `theme=dark; ${SESSION_COOKIE}` }),
      BOTH,
    );
    assert.equal(outcome.kind, 'actor');
    const actor = outcome.kind === 'actor' ? outcome.actor : undefined;
    assert.equal(actor?.kind, 'user');
    if (actor?.kind !== 'user') return;
    assert.equal(actor.id, USER_ID);
    assert.deepEqual(actor.roles, ['admin']);
    assert.equal(actor.emailVerified, true);
    assert.deepEqual(actor.amr, []);
    assert.equal(actor.mfa, false);
    assert.deepEqual(actor.credential, {
      kind: 'cookie',
      id: 'session-1',
      issuedAt: CREATED.getTime(),
      expiresAt: EXPIRY.getTime(),
      scopes: '*',
    });
    assert.deepEqual(actor.claims, { name: 'Ada', email: 'ada@example.com' });
    // Only the declared cookie reaches Better Auth, and the cookie keeps sliding.
    assert.deepEqual(calls, [{ cookie: SESSION_COOKIE, authorization: null, query: undefined }]);
  });

  it('rejects a session cookie Better Auth does not know, and an API-token row behind it', async () => {
    for (const answer of [null, sessionOf('tok-1', { userAgent: 'jsails/api-token:ci' })]) {
      const { auth } = recordingAuth(() => answer);
      const outcome = await authenticateRequest(
        createAuthAuthenticator({ getAuth: () => auth }),
        request({ cookie: SESSION_COOKIE }),
        BOTH,
      );
      assert.deepEqual(
        outcome.kind === 'rejected' ? [outcome.reason, outcome.credential] : outcome.kind,
        ['invalid', 'cookie'],
      );
    }
  });

  it('answers a CLI session token without sliding it, as a device-flow token actor', async () => {
    const { auth, calls } = recordingAuth(() => sessionOf('session-9'));
    const outcome = await authenticateRequest(
      createAuthAuthenticator({ getAuth: () => auth }),
      request({ authorization: 'Bearer raw-token' }),
      BOTH,
    );
    const actor = outcome.kind === 'actor' ? outcome.actor : undefined;
    assert.equal(actor?.kind === 'user' && actor.credential.kind, 'token');
    assert.deepEqual(actor?.kind === 'user' && actor.amr, ['device']);
    assert.deepEqual(calls, [
      { cookie: null, authorization: 'Bearer raw-token', query: { disableRefresh: true } },
    ]);
  });

  it('answers an API token through the store alone, and the header decides over the cookie', async () => {
    const store = createInMemoryTokenStore();
    const created = await store.create(USER_ID, 'ci', EXPIRY);
    const { auth, calls } = recordingAuth(() => sessionOf('session-1'));
    const authenticator = createAuthAuthenticator({
      getAuth: () => auth,
      apiTokens: { store, headerName: 'authorization' },
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const outcome = await authenticateRequest(
        authenticator,
        request({ cookie: SESSION_COOKIE, authorization: `Bearer ${created.token}` }),
        BOTH,
      );
      const actor = outcome.kind === 'actor' ? outcome.actor : undefined;
      assert.equal(actor?.kind === 'user' && actor.credential.kind, 'token');
      assert.equal(actor?.kind === 'user' && actor.credential.id, created.id);
    }
    assert.equal(calls.length, 0, 'an API token never reaches Better Auth, nor does the cookie');
  });

  it('refuses an API token Better Auth would find while the store does not', async () => {
    const { auth } = recordingAuth(() => sessionOf('tok-1', { userAgent: 'jsails/api-token:ci' }));
    const outcome = await authenticateRequest(
      createAuthAuthenticator({ getAuth: () => auth }),
      request({ authorization: 'Bearer secret-1' }),
      BOTH,
    );
    assert.deepEqual(
      outcome.kind === 'rejected' ? [outcome.reason, outcome.credential] : outcome.kind,
      ['invalid', 'token'],
    );
  });

  it('rejects a token on a cookie-only surface without a lookup, and two different tokens', async () => {
    const store = createInMemoryTokenStore();
    const { auth, calls } = recordingAuth(() => sessionOf('session-1'));
    const authenticator = createAuthAuthenticator({
      getAuth: () => auth,
      apiTokens: { store, headerName: 'x-api-token' },
    });
    const onCookieRoute = await authenticateRequest(
      authenticator,
      request({ cookie: SESSION_COOKIE, authorization: 'Bearer t' }),
      ['cookie'],
    );
    assert.equal(onCookieRoute.kind === 'rejected' && onCookieRoute.credential, 'token');
    const ambiguous = await authenticateRequest(
      authenticator,
      request({ authorization: 'Bearer a', 'x-api-token': 'Bearer b' }),
      BOTH,
    );
    assert.equal(ambiguous.kind === 'rejected' && ambiguous.reason, 'ambiguous');
    assert.equal(calls.length, 0);
  });

  it('rejects a Bearer value that is not one token, alone and beside a session cookie', async () => {
    const { auth, calls } = recordingAuth(() => sessionOf('session-1'));
    const authenticator = createAuthAuthenticator({
      getAuth: () => auth,
      apiTokens: { store: createInMemoryTokenStore(), headerName: 'x-api-token' },
    });
    const malformed = [
      `Bearer ${'t'.repeat(600)}`,
      `bearer\t${'t'.repeat(600)}`,
      'Bearer a b',
      'Bearer',
      'Bearer one, Bearer two',
    ];
    for (const value of malformed) {
      const requests: readonly Record<string, string>[] = [
        { authorization: value },
        { authorization: value, cookie: SESSION_COOKIE },
        { 'x-api-token': value, cookie: SESSION_COOKIE },
        // Beside a well-formed token: one refused credential refuses the request.
        { authorization: 'Bearer good', 'x-api-token': value },
      ];
      for (const carried of requests) {
        for (const accept of [BOTH, ['token'], ['cookie']] as const) {
          const outcome = await authenticateRequest(authenticator, request(carried), accept);
          assert.deepEqual(
            outcome.kind === 'rejected' ? [outcome.reason, outcome.credential] : outcome.kind,
            ['invalid', 'token'],
            `${value.slice(0, 16)} on ${accept.join(',')}`,
          );
        }
      }
    }
    assert.equal(calls.length, 0, 'neither the token nor the cookie was looked up');
  });

  it('ignores another Authorization scheme and a cookie on a token-only surface', async () => {
    const { auth, calls } = recordingAuth(() => sessionOf('session-1'));
    const authenticator = createAuthAuthenticator({ getAuth: () => auth });
    const basic = await authenticateRequest(
      authenticator,
      request({ authorization: 'Basic dXNlcjpwYXNz', cookie: SESSION_COOKIE }),
      BOTH,
    );
    assert.equal(basic.kind === 'actor' && basic.actor.kind, 'user', 'the cookie decided');
    assert.equal(calls[0]?.authorization, null);
    const tokenOnly = await authenticateRequest(
      authenticator,
      request({ cookie: SESSION_COOKIE }),
      ['token'],
    );
    assert.equal(tokenOnly.kind === 'actor' && tokenOnly.actor.kind, 'anonymous');
    assert.equal(calls.length, 1);
  });

  it('answers a failing lookup as a fault, never as anonymous', async () => {
    const authenticator = createAuthAuthenticator({
      getAuth: () =>
        fakeAuth({
          getSession: async () => {
            throw new Error('database down');
          },
        }),
    });
    const outcome = await authenticateRequest(
      authenticator,
      request({ cookie: SESSION_COOKIE }),
      BOTH,
    );
    assert.equal(outcome.kind, 'fault');
  });
});
