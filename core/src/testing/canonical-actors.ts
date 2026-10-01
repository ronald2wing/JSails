/**
 * The canonical actors of the access matrix (`access-matrix.ts`): who the
 * matrix sends each surface's requests as.
 *
 * Each actor is a credential carrier (none, the session cookie, a bearer
 * token, or both) and the principal a valid credential authenticates. The list
 * is fixed: anonymous; a user without a role; an unverified user; a user
 * signed in without a second factor; a user whose authorization version is
 * stale; a token with no scope, one with exactly the surface's scope, and
 * one issued for another tenant; a cookie sent together with a bearer token;
 * and a rejected cookie and a rejected token (a credential an authenticator
 * must refuse). An app adds its own {@link Persona}s, declared as data (an
 * administrator, an editor), after them.
 *
 * Each actor's identity is a real {@link UserPrincipal}: the facts an
 * authorization rule reads (email verification, authentication methods,
 * second factor, authorization version, token scopes and tenant) are its
 * fields, and its credential kind is the one it presents (a header token wins
 * over the cookie, as the authenticator contract says). A rejected credential
 * has no principal: the matrix's authenticator answers it with a rejection.
 *
 * A matrix request carries its actor's credentials for real
 * ({@link carrierHeaders}), so whether a request carries a credential, which
 * kind the surface accepts, and the cross-site exemption of a header
 * credential are decided as in production; the principal behind them comes
 * from the matrix (`accessMatrixAuthenticator` in `access-matrix.ts`).
 */

import { defineErrors, type ErrorRegistry } from '../errors/registry.js';
import type { JsonObject } from '../json/shape.js';
import type { CredentialKind } from '../security/credentials.js';
import {
  userPrincipal,
  type AuthenticationMethod,
  type UserPrincipal,
} from '../security/principal.js';
import type { SurfaceDescriptor } from '../security/surfaces.js';

/**
 * The credentials an actor's requests carry: none, the session cookie, a
 * bearer token, or both.
 *
 * @public
 */
export type ActorCarrier = 'none' | 'cookie' | 'token' | 'cookie+token';

/**
 * One actor the access matrix sends requests as.
 *
 * @public
 */
export interface CanonicalActor {
  /** Unique: `anonymous`, `user`, ..., or a persona's id. */
  readonly id: string;
  readonly carrier: ActorCarrier;
  /** The actor presents a credential an authenticator must refuse. */
  readonly rejected: boolean;
  /**
   * The principal the actor's credential authenticates on `surface`: `null`
   * for anonymous and for a rejected credential. With both carriers, the
   * header token's (a header credential wins over the cookie).
   */
  principal(surface: SurfaceDescriptor): UserPrincipal | null;
}

/**
 * An app's own actor, declared as data: its id, the credential it signs in
 * with, its roles, and the claims the app's checks read.
 *
 * @public
 */
export interface Persona {
  /** Lowercase letters, digits and dashes, starting with a letter; at most 40 characters. */
  readonly id: string;
  readonly carrier: 'cookie' | 'token';
  readonly roles?: readonly string[];
  readonly claims?: JsonObject;
}

const ACCESS_MATRIX_ERRORS = {
  invalid_persona: {
    kind: 'internal',
    message: 'an access-matrix persona is invalid: {problem}',
    context: { problem: ['invalid_id', 'duplicate_id', 'invalid_carrier', 'invalid_data'] },
    suggestion:
      "a persona has a unique lowercase id that names no canonical actor, a carrier of 'cookie' or 'token', string roles and plain object claims",
  },
  unsupported_target: {
    kind: 'internal',
    message: 'the access matrix needs an app createApp or createApplication built',
    suggestion: 'pass the app createApp returned, an Application, or a TestApplication',
  },
  missing_probe: {
    kind: 'internal',
    message: 'no probe builder for surfaces of kind {kind}',
    context: {
      kind: [
        'page',
        'api',
        'route',
        'asset',
        'component',
        'component-action',
        'upload',
        'download',
        'webhook',
        'ops',
        'admin',
        'connection',
        'channel',
        'publication',
      ],
    },
    suggestion: 'pass a probe builder for the kind in the probes option',
  },
  unknown_surface: {
    kind: 'internal',
    message: 'a code-activating surface id names no surface the app registers',
    suggestion:
      'name each surface in codeActivating by its id as the app registers it (a renamed route needs its new id)',
  },
} as const;

/**
 * The access matrix's own failures, `access_matrix.*`: an invalid persona, a
 * target it cannot read the surfaces of, a surface kind it has no probe
 * builder for, and a code-activating id that names no registered surface.
 *
 * @public
 */
export const AccessMatrixErrors: ErrorRegistry<'access_matrix', typeof ACCESS_MATRIX_ERRORS> =
  defineErrors('access_matrix', ACCESS_MATRIX_ERRORS);

/** The cookie a matrix request carries its session credential in. */
export const ACCESS_MATRIX_COOKIE = 'jsails_access_matrix';

/** What a matrix request's bearer token starts with. */
export const ACCESS_MATRIX_TOKEN_PREFIX = 'access-matrix.';

/** Far in the future, so no credential the matrix builds expires during a run. */
const EXPIRES_AT = Date.UTC(2100, 0, 1);

/** The facts of a canonical user, each overridable. */
interface UserFacts {
  readonly roles?: readonly string[];
  readonly emailVerified?: boolean;
  readonly amr?: readonly AuthenticationMethod[];
  readonly mfa?: boolean;
  readonly authzVersion?: string;
  readonly scopes?: readonly string[] | '*';
  readonly tenantId?: string;
  readonly claims?: JsonObject;
}

/** The kind of credential an actor presenting `carrier` is authenticated by. */
function kindOf(carrier: ActorCarrier): CredentialKind {
  return carrier === 'cookie' ? 'cookie' : 'token';
}

/** The principal of the actor `actorId` presenting `carrier`, `facts` over the defaults. */
function principalOf(actorId: string, carrier: ActorCarrier, facts: UserFacts): UserPrincipal {
  return userPrincipal({
    id: `user-${actorId}`,
    roles: facts.roles ?? [],
    emailVerified: facts.emailVerified ?? true,
    amr: facts.amr ?? ['password', 'totp'],
    mfa: facts.mfa ?? true,
    authenticatedAt: 0,
    authzVersion: facts.authzVersion ?? 'current',
    credential: {
      kind: kindOf(carrier),
      id: `access-matrix:${actorId}`,
      issuedAt: 0,
      expiresAt: EXPIRES_AT,
      scopes: facts.scopes ?? '*',
      ...(facts.tenantId === undefined ? {} : { tenantId: facts.tenantId }),
    },
    claims: { email: `${actorId}@access-matrix.invalid`, ...facts.claims },
  });
}

/** An actor whose principal does not depend on the surface (`null`: none). */
function fixed(
  id: string,
  carrier: ActorCarrier,
  facts: UserFacts | null,
  rejected = false,
): CanonicalActor {
  const principal = facts === null ? null : principalOf(id, carrier, facts);
  return Object.freeze({ id, carrier, rejected, principal: () => principal });
}

/** The scope a token needs for `surface`: its owner, then its action. */
function scopeOf(surface: SurfaceDescriptor): string {
  return `${surface.owner}:${surface.action}`;
}

/** The canonical actors, in matrix order. */
const CANONICAL: readonly CanonicalActor[] = Object.freeze([
  fixed('anonymous', 'none', null),
  fixed('user', 'cookie', {}),
  fixed('unverified', 'cookie', { emailVerified: false }),
  fixed('non-mfa', 'cookie', { amr: ['password'], mfa: false }),
  fixed('stale-authz', 'cookie', { authzVersion: 'stale' }),
  fixed('token-no-scope', 'token', { scopes: [] }),
  Object.freeze({
    id: 'token-exact-scope',
    carrier: 'token',
    rejected: false,
    principal: (surface: SurfaceDescriptor): UserPrincipal =>
      principalOf('token-exact-scope', 'token', { scopes: [scopeOf(surface)] }),
  } satisfies CanonicalActor),
  fixed('token-wrong-tenant', 'token', { tenantId: 'access-matrix-other-tenant' }),
  fixed('cookie-and-bearer', 'cookie+token', {}),
  fixed('rejected-cookie', 'cookie', null, true),
  fixed('rejected-token', 'token', null, true),
]);

const PERSONA_ID = /^[a-z][a-z0-9-]{0,39}$/;

/** `persona` as an actor, or the problem that makes it invalid. */
function personaActor(persona: Persona): CanonicalActor | 'invalid_carrier' | 'invalid_data' {
  const carrier: unknown = persona.carrier;
  if (carrier !== 'cookie' && carrier !== 'token') return 'invalid_carrier';
  const roles: unknown = persona.roles ?? [];
  const claims: unknown = persona.claims ?? {};
  if (
    !Array.isArray(roles) ||
    !roles.every((role) => typeof role === 'string' && role !== '') ||
    claims === null ||
    typeof claims !== 'object' ||
    Array.isArray(claims)
  ) {
    return 'invalid_data';
  }
  return fixed(persona.id, carrier, {
    roles: roles as string[],
    claims: structuredClone(claims as JsonObject),
  });
}

/**
 * The canonical actors, then `personas` in their order, each frozen.
 *
 * @throws `access_matrix.invalid_persona` for a persona whose id is not a
 *   lowercase name, repeats one or names a canonical actor, whose carrier is
 *   not `cookie` or `token`, or whose roles are not strings or claims not a
 *   plain object.
 * @public
 */
export function canonicalActors(personas: readonly Persona[] = []): readonly CanonicalActor[] {
  const actors = [...CANONICAL];
  const ids = new Set(actors.map((actor) => actor.id));
  for (const persona of personas) {
    const id: unknown = persona.id;
    if (typeof id !== 'string' || !PERSONA_ID.test(id)) {
      throw new AccessMatrixErrors.Error('invalid_persona', { problem: 'invalid_id' });
    }
    if (ids.has(id))
      throw new AccessMatrixErrors.Error('invalid_persona', { problem: 'duplicate_id' });
    const actor = personaActor(persona);
    if (typeof actor === 'string') {
      throw new AccessMatrixErrors.Error('invalid_persona', { problem: actor });
    }
    ids.add(id);
    actors.push(actor);
  }
  return Object.freeze(actors);
}

/**
 * The cookie and authorization headers of `actor`'s requests, each carrying
 * `value` (the matrix's handle on the one request).
 */
export function carrierHeaders(
  actor: CanonicalActor,
  value: string,
): Readonly<Record<string, string>> {
  const headers: Record<string, string> = {};
  if (actor.carrier === 'cookie' || actor.carrier === 'cookie+token') {
    headers.cookie = `${ACCESS_MATRIX_COOKIE}=${value}`;
  }
  if (actor.carrier === 'token' || actor.carrier === 'cookie+token') {
    headers.authorization = `Bearer ${ACCESS_MATRIX_TOKEN_PREFIX}${value}`;
  }
  return headers;
}
