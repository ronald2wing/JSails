/**
 * Small test fixtures shared by the framework and plugin suites
 * (`jsails/testing`): a same-origin form POST, a controllable clock, a
 * temporary directory tied to a test's lifetime, a manually resolved promise,
 * a signed-in user, and an authenticator that answers with one.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import {
  defineAuthenticator,
  type AuthenticatorOptions,
  type Authenticator,
} from '../security/authenticator.js';
import {
  userPrincipal,
  type UserPrincipal,
  type UserPrincipalInit,
} from '../security/principal.js';
import type { TestApplication } from './app.js';

/** POST an `application/x-www-form-urlencoded` body with a same-origin `Origin` header. */
export function postForm(
  app: TestApplication,
  path: string,
  fields: Readonly<Record<string, string>>,
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> {
  return app.request(path, {
    method: 'POST',
    headers: {
      origin: app.origin,
      'content-type': 'application/x-www-form-urlencoded',
      ...headers,
    },
    body: new URLSearchParams(fields).toString(),
  });
}

/** A clock whose `now()` only moves when the test calls `advance`. */
export interface FakeClock {
  readonly now: () => number;
  readonly advance: (ms: number) => void;
}

/** Create a {@link FakeClock} starting at `start` epoch milliseconds. */
export function createFakeClock(start = 0): FakeClock {
  let time = start;
  return {
    now: () => time,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

/** A temporary directory removed when the test (or suite) `t` finishes. */
export function tempDir(t: TestContext, prefix = 'jsails-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A promise with its `resolve` and `reject` exposed to the test. */
export interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

/** Create a {@link Deferred}. */
export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Far in the future, so no test credential expires during a run. */
const TEST_EXPIRES_AT = Date.UTC(2100, 0, 1);

/**
 * A signed-in user for tests: `u1`, no role, verified, authenticated by the
 * session cookie; `overrides` replace any field.
 *
 * @public
 */
export function createTestUser(overrides: Partial<UserPrincipalInit> = {}): UserPrincipal {
  return userPrincipal({
    id: 'u1',
    emailVerified: true,
    authenticatedAt: 0,
    authzVersion: '0',
    credential: {
      kind: 'cookie',
      id: 'test-session-1',
      issuedAt: 0,
      expiresAt: TEST_EXPIRES_AT,
      scopes: '*',
    },
    ...overrides,
  });
}

/**
 * The cookie {@link createTestAuthenticator} reads by default.
 *
 * @public
 */
export const TEST_SESSION_COOKIE = 'session';

/**
 * Options of {@link createTestAuthenticator}: the names it declares (by
 * default the {@link TEST_SESSION_COOKIE} cookie and the `authorization`
 * header), and either the `user` every carried credential is, or an
 * `authenticate` of its own.
 *
 * @public
 */
export interface TestAuthenticatorOptions {
  readonly cookieNames?: readonly string[];
  readonly headerNames?: readonly string[];
  readonly user?: UserPrincipal;
  readonly authenticate?: AuthenticatorOptions['authenticate'];
}

/**
 * An authenticator for tests: a request carrying one of its names is `user`
 * (default {@link createTestUser}), re-kinded to the credential it carried (a
 * declared header wins, as the contract says), unless `authenticate` decides.
 *
 * @public
 */
export function createTestAuthenticator(options: TestAuthenticatorOptions = {}): Authenticator {
  const user = options.user ?? createTestUser();
  return defineAuthenticator({
    cookieNames: options.cookieNames ?? [TEST_SESSION_COOKIE],
    headerNames: options.headerNames ?? ['authorization'],
    authenticate:
      options.authenticate ??
      ((carrier) => {
        const kind = carrier.headers.size > 0 ? 'token' : 'cookie';
        return {
          actor:
            user.credential.kind === kind
              ? user
              : userPrincipal({ ...user, credential: { ...user.credential, kind } }),
        };
      }),
  });
}
