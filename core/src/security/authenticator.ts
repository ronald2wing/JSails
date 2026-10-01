/**
 * The authenticator contract: how a request's credential becomes its actor.
 *
 * An {@link Authenticator} declares the cookie and header names that can
 * carry its credential, and nothing else of the request reaches it: core
 * reads those names into a {@link CredentialCarrier} and calls
 * `authenticate(carrier, accept)` only when the carrier holds one of them
 * and the surface accepts a credential at all (`authenticate-request.ts`).
 * One authenticator serves the app, provided under {@link authenticatorToken}
 * (the `auth` plugin's, the app's own through `authenticatorPlugin`, or one
 * the app passes to `createApp`).
 *
 * The authenticator answers with the actor, or with the rejection of a
 * credential it was shown and refuses (invalid, expired, or two that
 * disagree): a presented credential is never treated as no credential. Its
 * contract on precedence: a header credential it recognises decides alone and
 * is never combined with the cookie; without one, the cookie decides; a
 * header value that is not its credential (a `Basic` wall's `Authorization`)
 * is ignored.
 *
 * This module is the contract alone (types, `defineAuthenticator`, the
 * token), so a config entry that provides an authenticator loads nothing of
 * the request side.
 */

import type { Awaitable } from '../contracts/awaitable.js';
import { defineErrors, type ErrorRegistry } from '../errors/registry.js';
import { createServiceToken, type ServiceToken } from '../extensions/services.js';
import type { CredentialKind } from './credentials.js';
import type { Anonymous, UserPrincipal } from './principal.js';

/**
 * The credentials a request carries, as the authenticator declared them:
 * each declared cookie and header (lowercase) that is present with a
 * non-empty value, raw. Nothing else of the request is in it.
 *
 * @public
 */
export interface CredentialCarrier {
  readonly cookies: ReadonlyMap<string, string>;
  readonly headers: ReadonlyMap<string, string>;
}

/**
 * Why an authenticator refused a credential it was shown.
 *
 * @public
 */
export type RejectionReason = 'invalid' | 'expired' | 'ambiguous';

/**
 * What an authenticator answers: the actor (a user, or anonymous when
 * nothing in the carrier was its credential), or the rejection of a
 * credential of `credential` kind.
 *
 * @public
 */
export type AuthenticationResult =
  | { readonly actor: UserPrincipal | Anonymous }
  | { readonly rejected: RejectionReason; readonly credential: CredentialKind };

/**
 * Turns a request's declared credentials into its actor.
 *
 * @public
 */
export interface Authenticator {
  /** The cookies that can carry a credential (exact names). */
  readonly cookieNames: readonly string[];
  /** The request headers that can carry a credential (lowercase). */
  readonly headerNames: readonly string[];
  /**
   * The actor of `carrier` on a surface accepting `accept` (never empty).
   * Called at most once per request and accept set.
   */
  authenticate(
    carrier: CredentialCarrier,
    accept: readonly CredentialKind[],
  ): Awaitable<AuthenticationResult>;
}

/**
 * What {@link defineAuthenticator} takes: at least one cookie or header name,
 * and the function that reads them.
 *
 * @public
 */
export interface AuthenticatorOptions {
  readonly cookieNames?: readonly string[];
  readonly headerNames?: readonly string[];
  authenticate(
    carrier: CredentialCarrier,
    accept: readonly CredentialKind[],
  ): Awaitable<AuthenticationResult>;
}

const AUTHENTICATOR_ERRORS = {
  invalid_authenticator: {
    kind: 'invalid',
    message:
      'an authenticator needs an authenticate function and at least one cookie or header name, each a valid name',
    suggestion:
      'declare every cookie and header that can carry a credential the authenticator reads',
  },
  invalid_result: {
    kind: 'internal',
    message:
      'an authenticator answered something other than a user or anonymous actor or a rejection',
    suggestion:
      'answer { actor } with a userPrincipal(...) or anonymousActor, or { rejected, credential }',
  },
} as const;

/**
 * The authenticator contract's codes, `authenticator.*`: a definition
 * without a function or a valid credential name, and an answer outside the
 * contract (reported as the fault it is).
 *
 * @public
 */
export const AuthenticatorErrors: ErrorRegistry<'authenticator', typeof AUTHENTICATOR_ERRORS> =
  defineErrors('authenticator', AUTHENTICATOR_ERRORS);

/**
 * The service the app's one authenticator is provided under.
 *
 * @public
 */
export const authenticatorToken: ServiceToken<Authenticator> =
  createServiceToken<Authenticator>('jsails.authenticator');

/** An RFC 9110 token: a header field name, and (RFC 6265) a cookie name. */
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** `value` as a frozen list of token names (empty when absent), or `undefined` when invalid. */
function declaredNames(value: unknown): readonly string[] | undefined {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) return undefined;
  const names: unknown[] = value;
  return names.every((name) => typeof name === 'string' && TOKEN.test(name))
    ? Object.freeze([...new Set(names as string[])])
    : undefined;
}

/**
 * A frozen {@link Authenticator} from `options`, its header names lowercased.
 *
 * @throws `authenticator.invalid_authenticator` without an `authenticate`
 *   function or a declared name, or for a name that is not a valid cookie or
 *   header name.
 * @public
 */
export function defineAuthenticator(options: AuthenticatorOptions): Authenticator {
  const authenticate: unknown = options?.authenticate;
  const cookieNames = declaredNames(options?.cookieNames);
  const headers = declaredNames(options?.headerNames);
  if (
    typeof authenticate !== 'function' ||
    cookieNames === undefined ||
    headers === undefined ||
    cookieNames.length + headers.length === 0
  ) {
    throw new AuthenticatorErrors.Error('invalid_authenticator');
  }
  const headerNames = Object.freeze([...new Set(headers.map((name) => name.toLowerCase()))]);
  return Object.freeze({
    cookieNames,
    headerNames,
    authenticate: (carrier: CredentialCarrier, accept: readonly CredentialKind[]) =>
      options.authenticate(carrier, accept),
  });
}

/** Whether `value` is an authenticator {@link defineAuthenticator} could have built. */
export function isAuthenticator(value: unknown): value is Authenticator {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<Authenticator>;
  if (typeof candidate.authenticate !== 'function') return false;
  if (!Array.isArray(candidate.cookieNames) || !Array.isArray(candidate.headerNames)) return false;
  const cookieNames = declaredNames(candidate.cookieNames);
  const headerNames = declaredNames(candidate.headerNames);
  return (
    cookieNames !== undefined &&
    headerNames !== undefined &&
    headerNames.every((name) => name === name.toLowerCase()) &&
    cookieNames.length + headerNames.length > 0
  );
}
