/**
 * Tests for the login handler of the `auth` plugin.
 *
 * `handleLogin` forwards the session cookie on success (core's access chain
 * has refused a cross-site post before the handler runs). Its `next` validation is the
 * only gate between a hostile `next` form field and the `Location` header, so
 * these cases pin every off-origin shape a browser would normalize
 * (backslashes, protocol-relative, absolute) to the `/dashboard` fallback, and
 * prove a legitimate path survives byte-for-byte.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { handleLogin, handleLogout } from '../src/routes.js';
import { fakeAuth, formRequest, ORIGIN } from './fixtures.js';

/** A fake Better Auth instance whose sign-in always succeeds with no cookies. */
const auth = fakeAuth({ signInEmail: async () => ({ headers: new Headers() }) });

/** Log in with the given `next` value and return the redirect target. */
async function redirectFor(next: string): Promise<string | null> {
  const request = formRequest('/api/login', {
    email: 'user@example.com',
    password: 'secret',
    next,
  });
  const response = await handleLogin(request, { auth });
  assert.equal(response.status, 303);
  return response.headers.get('location');
}

describe('handleLogin', () => {
  it('redirects to the dashboard and forwards the session cookie on success', async () => {
    const signingIn = fakeAuth({
      signInEmail: async () => ({ headers: new Headers({ 'set-cookie': 'session=abc' }) }),
    });
    const request = formRequest('/api/login', { email: 'a@b.co', password: 'pw' });
    const response = await handleLogin(request, { auth: signingIn });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/dashboard');
    assert.equal(response.headers.get('set-cookie'), 'session=abc');
  });
});

describe('handleLogin outcome', () => {
  /** An outcome reporter that records each report and answers `exhausted` on failure. */
  const recorder = (exhausted: readonly string[]) => {
    const calls: string[] = [];
    return {
      calls,
      outcome: {
        failed: async () => (calls.push('failed'), exhausted),
        succeeded: async () => {
          calls.push('succeeded');
        },
      },
    };
  };

  it('reports a successful sign-in, so its failure keys are forgotten', async () => {
    const { calls, outcome } = recorder([]);
    const request = formRequest('/api/login', { email: 'a@b.co', password: 'pw' });
    const response = await handleLogin(request, { auth, outcome });
    assert.equal(response.status, 303);
    assert.deepEqual(calls, ['succeeded']);
  });

  it('reports a failed sign-in and passes on the rules it exhausted', async () => {
    const { calls, outcome } = recorder(['auth.login.email']);
    const refusing = fakeAuth({
      signInEmail: async () => {
        throw new Error('bad password');
      },
    });
    const exhausted: string[] = [];
    const request = formRequest('/api/login', { email: 'Ada@Example.com', password: 'pw' });
    const response = await handleLogin(request, {
      auth: refusing,
      outcome,
      onExhausted: async (rules, email) => {
        exhausted.push(`${rules.join(',')}|${email}`);
      },
    });
    assert.equal(response.status, 303);
    assert.deepEqual(calls, ['failed']);
    assert.deepEqual(exhausted, ['auth.login.email|Ada@Example.com']);
  });
});

describe('handleLogout', () => {
  it('signs out the browser session only, never a bearer credential', async () => {
    const forwarded: (string | null)[] = [];
    const recording = fakeAuth({
      signOut: async (input: { headers: Headers }) => {
        forwarded.push(input.headers.get('authorization'));
        return { headers: new Headers() };
      },
    });
    const request = new Request(`${ORIGIN}/api/logout`, {
      method: 'POST',
      headers: { origin: ORIGIN, authorization: 'Bearer token', cookie: 'session=abc' },
    });
    const response = await handleLogout(request, { auth: recording });
    assert.equal(response.status, 303);
    assert.deepEqual(forwarded, [null]);
  });
});

describe('handleLogin post-login redirect', () => {
  it('rejects a backslash that browsers normalize to a slash', async () => {
    assert.equal(await redirectFor('/\\outside.example'), '/dashboard');
  });

  it('rejects a protocol-relative path', async () => {
    assert.equal(await redirectFor('//evil.example'), '/dashboard');
  });

  it('rejects an absolute URL', async () => {
    assert.equal(await redirectFor('https://evil.example'), '/dashboard');
  });

  it('rejects a percent-encoded backslash', async () => {
    assert.equal(await redirectFor('/%5Cevil.example'), '/dashboard');
  });

  it('rejects an absent value', async () => {
    assert.equal(await redirectFor(''), '/dashboard');
  });

  it('preserves a query string exactly', async () => {
    assert.equal(await redirectFor('/settings?tab=1'), '/settings?tab=1');
  });

  it('preserves a fragment exactly', async () => {
    assert.equal(await redirectFor('/settings#section'), '/settings#section');
  });
});
