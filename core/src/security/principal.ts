/**
 * The actor: who a unit of work (a request, a job attempt, a command) acts
 * for. Every context carries exactly one, never absent.
 *
 * - {@link UserPrincipal}: a person, authenticated by a credential the
 *   authenticator verified on this request (`authenticator.ts`), with the
 *   facts an authorization rule reads (roles, email verification, how and
 *   when they authenticated, the credential's kind, scopes and tenant);
 * - {@link ServicePrincipal}: the system itself (a job, a command, a sweep;
 *   {@link systemActor}) or a caller proven by a signature;
 * - {@link Anonymous}: nobody. It has no id, so code cannot mistake it for a
 *   user by reading one.
 *
 * {@link userPrincipal} is the one way to build a user actor: it checks every
 * field, copies the value (claims are JSON data and nothing else) and freezes
 * the copy all the way down. {@link isActor} knows the actors this module
 * built, so an object of the same shape built any other way is not one, and
 * core never re-checks an actor field by field.
 *
 * Browser-safe: the error registry is its one runtime import.
 */

import { defineErrors, type ErrorRegistry } from '../errors/registry.js';
import type { JsonValue } from '../json/shape.js';
import type { CredentialKind } from './credentials.js';

/**
 * How a user proved who they are, in the order they did (RFC 8176 style):
 * a password, a magic link, an OAuth provider (`oauth:github`), a TOTP or a
 * backup code as a second factor, or a device-flow approval.
 *
 * @public
 */
export type AuthenticationMethod =
  'password' | 'magic-link' | `oauth:${string}` | 'totp' | 'backup-code' | 'device';

/**
 * The credential a user actor was authenticated by on this request: its
 * kind (the session `cookie` or a header `token`), its id (a session or token
 * id, never the secret), when it was issued and expires (epoch milliseconds),
 * the scopes it grants (`'*'` for all), and the tenant it was issued for.
 *
 * @public
 */
export interface ActorCredential {
  readonly kind: CredentialKind;
  readonly id: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly scopes: readonly string[] | '*';
  readonly tenantId?: string;
}

/**
 * A signed-in person.
 *
 * @public
 */
export interface UserPrincipal {
  readonly kind: 'user';
  readonly id: string;
  readonly roles: readonly string[];
  readonly emailVerified: boolean;
  /** How the user authenticated; empty when the authenticator does not record it. */
  readonly amr: readonly AuthenticationMethod[];
  /** Whether a second factor was part of the authentication. */
  readonly mfa: boolean;
  /** When the user authenticated (epoch milliseconds). */
  readonly authenticatedAt: number;
  /**
   * The version of the user's authorization data the credential was issued
   * under; a role change moves it, so a decision cached under another one is
   * stale.
   */
  readonly authzVersion: string;
  readonly credential: ActorCredential;
  /** What the authenticator says about the user beyond the above (a name, an email). */
  readonly claims: Readonly<Record<string, JsonValue>>;
}

/**
 * The system, or a caller proven by a signature: never a person.
 *
 * @public
 */
export interface ServicePrincipal {
  readonly kind: 'service';
  readonly id: string;
  readonly via: 'signature' | 'system';
  /** Why the work runs as this principal (`job:send-invoice`, `command:db:seed`). */
  readonly reason: string;
}

/**
 * Nobody: a request with no credential, or one to a surface that reads none.
 *
 * @public
 */
export interface Anonymous {
  readonly kind: 'anonymous';
}

/**
 * Who a unit of work acts for.
 *
 * @public
 */
export type Actor = UserPrincipal | ServicePrincipal | Anonymous;

/**
 * What {@link userPrincipal} takes: a user actor's fields, with `roles`,
 * `amr` and `claims` optional (empty when absent) and `mfa` defaulting to
 * whether `amr` holds a second factor.
 *
 * @public
 */
export interface UserPrincipalInit {
  readonly id: string;
  readonly roles?: readonly string[];
  readonly emailVerified: boolean;
  readonly amr?: readonly AuthenticationMethod[];
  readonly mfa?: boolean;
  readonly authenticatedAt: number;
  readonly authzVersion: string;
  readonly credential: ActorCredential;
  readonly claims?: Readonly<Record<string, JsonValue>>;
}

const ACTOR_ERRORS = {
  invalid_principal: {
    kind: 'invalid',
    message: 'a user principal is invalid: {problem}',
    context: {
      problem: [
        'invalid_id',
        'invalid_roles',
        'invalid_amr',
        'invalid_flag',
        'invalid_time',
        'invalid_version',
        'invalid_credential',
        'invalid_claims',
      ],
    },
    suggestion:
      'build the principal from verified credential data: a non-empty id, string roles, epoch-millisecond times, a credential of kind cookie or token, and claims that are JSON data',
  },
  invalid_reason: {
    kind: 'invalid',
    message: 'a service principal needs a non-empty reason of at most 200 characters',
  },
} as const;

/**
 * The actor model's codes, `actor.*`: a malformed user principal and a
 * service principal without a reason.
 *
 * @public
 */
export const ActorErrors: ErrorRegistry<'actor', typeof ACTOR_ERRORS> = defineErrors(
  'actor',
  ACTOR_ERRORS,
);

/** Every actor this module built: the actors {@link isActor} admits. */
const actors = new WeakSet<object>();

/** `actor` frozen and recorded as one this module built. */
function built<T extends Actor>(actor: T): T {
  actors.add(actor);
  return Object.freeze(actor);
}

/**
 * The one anonymous actor.
 *
 * @public
 */
export const anonymousActor: Anonymous = built<Anonymous>({ kind: 'anonymous' });

const SECOND_FACTORS: ReadonlySet<string> = new Set(['totp', 'backup-code']);

const METHODS: ReadonlySet<string> = new Set([
  'password',
  'magic-link',
  'totp',
  'backup-code',
  'device',
]);

function isAuthenticationMethod(value: unknown): value is AuthenticationMethod {
  return (
    typeof value === 'string' &&
    (METHODS.has(value) || /^oauth:[a-z0-9][a-z0-9_-]{0,63}$/.test(value))
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** How many objects and arrays deep a claim may nest. */
const MAX_CLAIM_DEPTH = 32;

/**
 * A frozen copy of `value` if it is JSON data: `null`, a boolean, a string, a
 * finite number, or an array or plain object of those, with no cycle.
 * Anything else (a `Date`, a `Map`, a `bigint`, `undefined`) is not a claim,
 * since it would change when serialized, or could be changed behind the
 * freeze. `parents` holds the objects `value` is nested in.
 *
 * @throws `actor.invalid_principal` (`invalid_claims`)
 */
function claimCopy(value: unknown, parents: Set<object>): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : invalid('invalid_claims');
  if (isPlainRecord(value)) return claimsCopy(value, parents);
  if (!Array.isArray(value)) return invalid('invalid_claims');
  const list: unknown[] = value;
  // `Array.from` visits a sparse array's holes, which are `undefined`.
  const copy = nested(list, parents, () => Array.from(list, (entry) => claimCopy(entry, parents)));
  Object.freeze(copy);
  return copy;
}

/** A frozen copy of `record`, its own members copied by {@link claimCopy}. */
function claimsCopy(
  record: Record<string, unknown>,
  parents: Set<object>,
): Record<string, JsonValue> {
  // `fromEntries` defines each member, so a `__proto__` key stays a plain one.
  const copy = nested(record, parents, () =>
    Object.fromEntries(
      Object.entries(record).map(([key, entry]) => [key, claimCopy(entry, parents)]),
    ),
  );
  Object.freeze(copy);
  return copy;
}

/** What `copy` answers while `value` is one of `parents`; refuses a cycle and an overlong nesting. */
function nested<T>(value: object, parents: Set<object>, copy: () => T): T {
  if (parents.has(value) || parents.size >= MAX_CLAIM_DEPTH) return invalid('invalid_claims');
  parents.add(value);
  const copied = copy();
  parents.delete(value);
  return copied;
}

function invalid(problem: (typeof ACTOR_ERRORS.invalid_principal.context.problem)[number]): never {
  throw new ActorErrors.Error('invalid_principal', { problem });
}

/** `credential` checked and copied, frozen, or a thrown `actor.invalid_principal`. */
function checkedCredential(credential: unknown): ActorCredential {
  if (!isPlainRecord(credential)) return invalid('invalid_credential');
  const { kind, id, issuedAt, expiresAt, scopes, tenantId } = credential;
  if (
    (kind !== 'cookie' && kind !== 'token') ||
    !isNonEmptyString(id) ||
    !isTime(issuedAt) ||
    !isTime(expiresAt) ||
    (scopes !== '*' && !isStringList(scopes)) ||
    (tenantId !== undefined && !isNonEmptyString(tenantId))
  ) {
    return invalid('invalid_credential');
  }
  return Object.freeze({
    kind,
    id,
    issuedAt,
    expiresAt,
    scopes: scopes === '*' ? '*' : Object.freeze([...scopes]),
    ...(tenantId === undefined ? {} : { tenantId }),
  });
}

/**
 * A user actor from `init`, checked and deeply frozen.
 *
 * @throws `actor.invalid_principal` naming the field that is malformed (never
 *   its value).
 * @public
 */
export function userPrincipal(init: UserPrincipalInit): UserPrincipal {
  if (!isPlainRecord(init)) return invalid('invalid_id');
  const fields: Record<string, unknown> = init;
  if (!isNonEmptyString(fields.id)) return invalid('invalid_id');
  const roles = fields.roles ?? [];
  if (!isStringList(roles)) return invalid('invalid_roles');
  const amr = fields.amr ?? [];
  if (!Array.isArray(amr) || !amr.every(isAuthenticationMethod)) return invalid('invalid_amr');
  if (typeof fields.emailVerified !== 'boolean') return invalid('invalid_flag');
  const mfa = fields.mfa ?? amr.some((method) => SECOND_FACTORS.has(method));
  if (typeof mfa !== 'boolean') return invalid('invalid_flag');
  if (!isTime(fields.authenticatedAt)) return invalid('invalid_time');
  if (typeof fields.authzVersion !== 'string') return invalid('invalid_version');
  const claims = fields.claims ?? {};
  if (!isPlainRecord(claims)) return invalid('invalid_claims');
  return built<UserPrincipal>({
    kind: 'user',
    id: fields.id,
    roles: Object.freeze([...new Set(roles)]),
    emailVerified: fields.emailVerified,
    amr: Object.freeze([...amr]),
    mfa,
    authenticatedAt: fields.authenticatedAt,
    authzVersion: fields.authzVersion,
    credential: checkedCredential(fields.credential),
    claims: claimsCopy(claims, new Set()),
  });
}

/**
 * The system actor a job, a command or a sweep runs as: `reason` says why
 * (`job:send-invoice`).
 *
 * @throws `actor.invalid_reason` for an empty reason or one over 200 characters.
 * @public
 */
export function systemActor(reason: string): ServicePrincipal {
  return servicePrincipal('system', 'system', reason);
}

/**
 * The actor of a caller proven by a signature: `id` is the verifier that
 * proved it (core only: the code checking the signature is its one caller).
 *
 * @throws `actor.invalid_principal` for an empty id, and
 *   `actor.invalid_reason` for an empty reason or one over 200 characters.
 */
export function signedActor(id: string, reason: string): ServicePrincipal {
  if (!isNonEmptyString(id)) return invalid('invalid_id');
  return servicePrincipal(id, 'signature', reason);
}

function servicePrincipal(
  id: string,
  via: ServicePrincipal['via'],
  reason: string,
): ServicePrincipal {
  if (!isNonEmptyString(reason) || reason.length > 200) {
    throw new ActorErrors.Error('invalid_reason');
  }
  return built<ServicePrincipal>({ kind: 'service', id, via, reason });
}

/**
 * Whether `actor` is a signed-in person.
 *
 * @public
 */
export function isUser(actor: Actor | null | undefined): actor is UserPrincipal {
  return actor?.kind === 'user';
}

/**
 * Whether `actor` is a user holding `role`.
 *
 * @public
 */
export function hasRole(actor: Actor | null | undefined, role: string): boolean {
  return isUser(actor) && actor.roles.includes(role);
}

/**
 * Whether `value` is an actor {@link userPrincipal} or {@link systemActor}
 * built, or {@link anonymousActor}. An object of an actor's shape is not one:
 * nothing checked its fields or froze what they hold.
 */
export function isActor(value: unknown): value is Actor {
  return value !== null && typeof value === 'object' && actors.has(value);
}
