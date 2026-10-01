/**
 * The `auth` plugin's authenticator: core's {@link Authenticator} contract
 * over Better Auth, provided under `authenticatorToken`.
 *
 * It declares Better Auth's session cookie (both its plain and its
 * `__Secure-` name) and the `Authorization` header (plus the API-token header
 * when one is configured), so core never calls it for a request carrying
 * none of them. A `Bearer` token in a declared header decides alone and is
 * never combined with the cookie: an API token (through the token store,
 * which never slides its expiry), else a `jsails login` session token
 * (Better Auth's bearer lookup, with its sliding refresh off). A token on a
 * surface that does not accept tokens is rejected without a lookup; two
 * different bearer tokens are `ambiguous`, and a `Bearer` value that is not
 * one token (or is too long to be one) is rejected, never passed over for the
 * cookie. Without a `Bearer` value the session
 * cookie decides, on a surface that accepts it; a cookie on a token-only
 * surface is not a credential there (a browser attaches it to everything),
 * so the request is anonymous. An `Authorization` value of another scheme (a
 * `Basic` wall) is not this authenticator's credential and is ignored.
 *
 * A credential Better Auth does not know (unknown, revoked, expired) is
 * rejected `invalid`; core answers it 401 and clears the cookie. A lookup
 * that throws (the database is down) is core's fault answer (503): a
 * presented credential is never quietly anonymous.
 *
 * The actor is a {@link UserPrincipal}: the user's id, `role` column as its
 * one role, email verification, the session as its credential, and the name
 * and email as claims. Better Auth records neither the authentication
 * methods nor a second factor on a session, so `amr` is empty (`device` for a
 * CLI session token) and `mfa` false; `authzVersion` is a constant until the
 * user table carries one.
 */

import {
  anonymousActor,
  defineAuthenticator,
  userPrincipal,
  type AuthenticationMethod,
  type AuthenticationResult,
  type Authenticator,
  type CredentialKind,
  type UserPrincipal,
} from 'jsails/security';

import { isApiTokenSession, type ApiTokenStore, type ResolvedApiToken } from './api-token-store.js';
import type { Auth } from './better-auth.js';

/**
 * Better Auth's session cookie, and its name when the app is served over https.
 *
 * @public
 */
export const SESSION_COOKIE_NAMES: readonly string[] = Object.freeze([
  'better-auth.session_token',
  '__Secure-better-auth.session_token',
]);

/**
 * The authorization version every actor carries until the user table records
 * one (a role change does not move it yet).
 */
const AUTHZ_VERSION = '0';

/** Longest header value read as a bearer credential; no credential it knows is longer. */
const MAX_CREDENTIAL_LENGTH = 512;

/**
 * What {@link createAuthAuthenticator} reads.
 *
 * @public
 */
export interface AuthAuthenticatorOptions {
  /** The plugin's Better Auth instance, built on first call. */
  readonly getAuth: () => Auth;
  /** The API-token store and the header its tokens arrive in, when tokens are enabled. */
  readonly apiTokens?: { readonly store: ApiTokenStore; readonly headerName: string };
}

/** The session and user of a Better Auth `getSession` answer, as the authenticator reads them. */
interface ResolvedSession {
  readonly session: {
    readonly id: string;
    readonly createdAt: Date | string | number;
    readonly expiresAt: Date | string | number;
    readonly userAgent?: string | null;
  };
  readonly user: {
    readonly id: string;
    readonly name: string;
    readonly email: string;
    readonly emailVerified?: unknown;
    readonly role?: unknown;
  };
}

/**
 * What a declared header's value presents: the token of `Bearer <token>`;
 * `malformed` for a value of that scheme that is not one token, or is too
 * long to be one; `null` for a value of another scheme.
 */
function bearerCredential(
  value: string,
): { readonly token: string } | { readonly malformed: true } | null {
  const trimmed = value.trim();
  // Only the scheme is matched first: whatever follows it, the value is this
  // authenticator's to accept or refuse, never to pass over.
  if (!/^Bearer(?:[ \t]|$)/i.test(trimmed)) return null;
  if (trimmed.length > MAX_CREDENTIAL_LENGTH) return { malformed: true };
  const token = /^Bearer[ \t]+(\S+)$/i.exec(trimmed)?.[1];
  return token === undefined ? { malformed: true } : { token };
}

function epoch(value: Date | string | number): number {
  return new Date(value).getTime();
}

function rolesOf(role: unknown): readonly string[] {
  return typeof role === 'string' && role !== '' ? [role] : [];
}

/** The actor of a Better Auth session resolved from a credential of `kind`. */
function sessionPrincipal(
  resolved: ResolvedSession,
  kind: CredentialKind,
  amr: readonly AuthenticationMethod[],
): UserPrincipal {
  const { session, user } = resolved;
  const issuedAt = epoch(session.createdAt);
  return userPrincipal({
    id: user.id,
    roles: rolesOf(user.role),
    emailVerified: user.emailVerified === true,
    amr,
    mfa: false,
    authenticatedAt: issuedAt,
    authzVersion: AUTHZ_VERSION,
    credential: {
      kind,
      id: session.id,
      issuedAt,
      expiresAt: epoch(session.expiresAt),
      scopes: '*',
    },
    claims: { name: user.name, email: user.email },
  });
}

/** The actor of an API token the store resolved. */
function tokenPrincipal(resolved: ResolvedApiToken): UserPrincipal {
  return userPrincipal({
    id: resolved.userId,
    roles: rolesOf(resolved.role),
    emailVerified: resolved.emailVerified,
    amr: [],
    mfa: false,
    authenticatedAt: resolved.issuedAt,
    authzVersion: AUTHZ_VERSION,
    credential: {
      kind: 'token',
      id: resolved.sessionId,
      issuedAt: resolved.issuedAt,
      expiresAt: resolved.expiresAt,
      scopes: '*',
    },
    claims: { name: resolved.name, email: resolved.email },
  });
}

const REJECTED_TOKEN: AuthenticationResult = Object.freeze({
  rejected: 'invalid',
  credential: 'token',
} as const);
const REJECTED_COOKIE: AuthenticationResult = Object.freeze({
  rejected: 'invalid',
  credential: 'cookie',
} as const);
const AMBIGUOUS_TOKEN: AuthenticationResult = Object.freeze({
  rejected: 'ambiguous',
  credential: 'token',
} as const);
const ANONYMOUS: AuthenticationResult = Object.freeze({ actor: anonymousActor });

/**
 * The `auth` plugin's authenticator over `options.getAuth()` and, when
 * enabled, the API-token store.
 *
 * @public
 */
export function createAuthAuthenticator(options: AuthAuthenticatorOptions): Authenticator {
  const { getAuth, apiTokens } = options;
  const headerNames = [
    'authorization',
    ...(apiTokens === undefined ? [] : [apiTokens.headerName.toLowerCase()]),
  ];

  const authenticateToken = async (token: string): Promise<AuthenticationResult> => {
    if (apiTokens !== undefined) {
      const resolved = await apiTokens.store.resolve(token);
      if (resolved !== null) return { actor: tokenPrincipal(resolved) };
    }
    const resolved: ResolvedSession | null = await getAuth().api.getSession({
      headers: new Headers({ authorization: `Bearer ${token}` }),
      query: { disableRefresh: true },
    });
    // An API token authenticates only through the store, which never slides
    // its expiry and is off while the token surface is disabled.
    if (resolved === null || isApiTokenSession(resolved.session)) return REJECTED_TOKEN;
    return { actor: sessionPrincipal(resolved, 'token', ['device']) };
  };

  const authenticateCookie = async (
    cookies: ReadonlyMap<string, string>,
  ): Promise<AuthenticationResult> => {
    const cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const resolved: ResolvedSession | null = await getAuth().api.getSession({
      headers: new Headers({ cookie }),
    });
    if (resolved === null || isApiTokenSession(resolved.session)) return REJECTED_COOKIE;
    return { actor: sessionPrincipal(resolved, 'cookie', []) };
  };

  return defineAuthenticator({
    cookieNames: SESSION_COOKIE_NAMES,
    headerNames,
    async authenticate(carrier, accept) {
      const tokens = new Set<string>();
      for (const value of carrier.headers.values()) {
        const credential = bearerCredential(value);
        if (credential === null) continue;
        if ('malformed' in credential) return REJECTED_TOKEN;
        tokens.add(credential.token);
      }
      if (tokens.size > 1) return AMBIGUOUS_TOKEN;
      const [token] = tokens;
      if (token !== undefined) {
        return accept.includes('token') ? authenticateToken(token) : REJECTED_TOKEN;
      }
      if (carrier.cookies.size === 0 || !accept.includes('cookie')) return ANONYMOUS;
      return authenticateCookie(carrier.cookies);
    },
  });
}
