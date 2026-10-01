/**
 * Shared fixtures for the auth tests: Better Auth stubs (an `api`-only fake and
 * one whose internal adapter is an in-memory session table), an in-memory
 * `ApiTokenStore`, and actor and request-context builders. Nothing here opens a database, a browser, or a listener.
 */

import type { RequestContext } from 'jsails';
import { createRootTrace } from 'jsails/context';
import { anonymousActor, type Actor, type UserPrincipal } from 'jsails/security';
import { createTestUser } from 'jsails/testing';

import type { ApiTokenStore, ResolvedApiToken } from '../src/api-token-store.js';
import type { Auth } from '../src/better-auth.js';

/** The origin every same-origin test request presents. */
export const ORIGIN = 'http://localhost';
/** The Better Auth signing secret the plugin tests pass. */
export const SECRET = 'secret-key';
/** The test user's id. */
export const USER_ID = 'u1';
/** A `Cookie` header carrying a Better Auth session cookie. */
export const SESSION_COOKIE = 'better-auth.session_token=abc';

/** A Better Auth stub exposing only the given `api` endpoints. */
export function fakeAuth(api: Record<string, unknown>, rest: Record<string, unknown> = {}): Auth {
  return { api, ...rest } as unknown as Auth;
}

/** Build a form-encoded POST request against the given origin. */
export function formRequest(
  path: string,
  fields: Record<string, string>,
  origin = ORIGIN,
): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
}

/** The test user holding `roles`, signed in by the session cookie. */
export function userWithRoles(roles: readonly string[]): UserPrincipal {
  return createTestUser({ id: USER_ID, roles });
}

/** The test user as the plugin's authenticator answers a session cookie. */
export function cookieUser(): UserPrincipal {
  return createTestUser({
    id: USER_ID,
    credential: { kind: 'cookie', id: 'session-1', issuedAt: 0, expiresAt: 2e12, scopes: '*' },
    claims: { name: 'Ada', email: 'ada@example.com' },
  });
}

/** The test user as the plugin's authenticator answers an API token. */
export function tokenUser(): UserPrincipal {
  return createTestUser({
    id: USER_ID,
    credential: { kind: 'token', id: 'tok-1', issuedAt: 0, expiresAt: 2e12, scopes: '*' },
    claims: { name: 'Ada', email: 'ada@example.com' },
  });
}

/** A minimal request context acting for `actor`. */
export function requestContext(
  actor: Actor = anonymousActor,
  services?: RequestContext['services'],
): RequestContext {
  return {
    request: new Request(`${ORIGIN}/`),
    url: new URL(`${ORIGIN}/`),
    params: {},
    actor,
    trace: createRootTrace(),
    services,
  };
}

/** A session row as the fake internal adapter stores it. */
export interface SessionRow {
  id: string;
  token: string;
  userId: string;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
  userAgent: string;
  ipAddress: string;
}

/**
 * A Better Auth stub whose `$context.internalAdapter` is an in-memory session
 * table, so the Better Auth token store runs against a real (fake) adapter.
 */
export function fakeAuthWithSessions(
  users: Map<string, { id: string; name: string; email: string }> = new Map(),
) {
  users.set(USER_ID, { id: USER_ID, name: 'Ada', email: 'ada@example.com' });

  const sessions = new Map<string, SessionRow>();
  let counter = 0;

  const adapter = {
    async createSession(
      userId: string,
      _dontRememberMe: boolean | undefined,
      override: { expiresAt?: Date; userAgent?: string } | undefined,
    ): Promise<SessionRow> {
      counter += 1;
      const now = new Date();
      const row: SessionRow = {
        id: `session-${counter}`,
        token: `token-${counter}`,
        userId,
        createdAt: now,
        updatedAt: now,
        expiresAt: override?.expiresAt ?? new Date(Date.now() + 86_400_000),
        userAgent: override?.userAgent ?? '',
        ipAddress: '',
      };
      sessions.set(row.token, row);
      return row;
    },

    async listSessions(
      userId: string,
      options?: { onlyActiveSessions?: boolean },
    ): Promise<SessionRow[]> {
      const now = Date.now();
      return [...sessions.values()]
        .filter((s) => s.userId === userId)
        .filter((s) => !options?.onlyActiveSessions || s.expiresAt.getTime() > now);
    },

    async findSession(token: string) {
      const row = sessions.get(token);
      if (row === undefined) return null;
      const user = users.get(row.userId);
      if (user === undefined) return null;
      return { session: { ...row }, user: { ...user } };
    },

    async deleteSession(token: string): Promise<void> {
      sessions.delete(token);
    },
  };

  const auth = { $context: Promise.resolve({ internalAdapter: adapter }) } as unknown as Auth;

  return { auth, sessions, adapter };
}

/** An in-memory `ApiTokenStore` for service and handler tests. */
export function createInMemoryTokenStore(): ApiTokenStore & {
  rows: Map<string, { token: string; userId: string }>;
} {
  const rows = new Map<
    string,
    {
      id: string;
      name: string;
      createdAt: number;
      expiresAt: number;
      token: string;
      userId: string;
    }
  >();
  let counter = 0;

  return {
    rows,
    async create(userId, name, expiresAt) {
      counter += 1;
      const id = `tok-${counter}`;
      const token = `secret-${counter}`;
      const createdAt = Date.now();
      rows.set(id, { id, name, createdAt, expiresAt: expiresAt.getTime(), token, userId });
      return { id, name, createdAt, expiresAt: expiresAt.getTime(), token };
    },
    async list(userId) {
      const now = Date.now();
      return [...rows.values()]
        .filter((r) => r.userId === userId && r.expiresAt > now)
        .map(({ id, name, createdAt, expiresAt }) => ({ id, name, createdAt, expiresAt }));
    },
    async revoke(userId, id) {
      const row = rows.get(id);
      if (row === undefined || row.userId !== userId) return false;
      rows.delete(id);
      return true;
    },
    async resolve(token): Promise<ResolvedApiToken | null> {
      for (const row of rows.values()) {
        if (row.token === token && row.expiresAt > Date.now()) {
          return {
            sessionId: row.id,
            userId: row.userId,
            name: 'Ada',
            email: 'ada@example.com',
            emailVerified: true,
            issuedAt: row.createdAt,
            expiresAt: row.expiresAt,
          };
        }
      }
      return null;
    },
  };
}
