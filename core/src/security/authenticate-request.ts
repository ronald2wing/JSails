/**
 * The request side of authentication: reading a request's declared
 * credentials into a carrier, and holding an authenticator's answer to the
 * surface (`authenticator.ts` is the contract).
 *
 * {@link authenticateRequest} is anonymous without a call when there is no
 * authenticator, the surface accepts no credential, or the request carries
 * none of the declared names. On a surface that does not accept the cookie
 * the carrier holds no cookie: a browser attaches it to every request, so it
 * is not a credential there (and never one to refuse and clear). It turns a
 * user actor whose credential kind the surface does not accept (a header
 * token on a cookie-only surface) into a rejection, refuses a service actor
 * (a request is never the system), and turns a throw or a malformed answer
 * into a fault, which the access chain answers 503 and reports. A rejection
 * is answered 401 before every other access decision (`access-chain.ts`).
 */

import { parse as parseCookies } from '../support/cookie.server.js';
import {
  AuthenticatorErrors,
  type Authenticator,
  type CredentialCarrier,
  type RejectionReason,
} from './authenticator.js';
import type { CredentialKind } from './credentials.js';
import { anonymousActor, isActor, type Anonymous, type UserPrincipal } from './principal.js';

/** A cookie value as sent: presence is the question, so nothing is decoded. */
const verbatim = (value: string): string => value;

const EMPTY: ReadonlyMap<string, string> = new Map();

/**
 * The carrier of `request` for `authenticator`, or `undefined` when the
 * request carries none of its declared credentials.
 */
export function readCarrier(
  request: Request,
  authenticator: Authenticator,
): CredentialCarrier | undefined {
  let headers: Map<string, string> | undefined;
  for (const name of authenticator.headerNames) {
    const value = request.headers.get(name);
    if (value !== null && value.trim() !== '') (headers ??= new Map()).set(name, value);
  }
  let cookies: Map<string, string> | undefined;
  if (authenticator.cookieNames.length > 0) {
    const header = request.headers.get('cookie');
    // Most anonymous requests carry cookies, none of them a credential: a
    // header naming no declared cookie is not parsed at all.
    if (header !== null && authenticator.cookieNames.some((name) => header.includes(name))) {
      const jar = parseCookies(header, { decode: verbatim });
      for (const name of authenticator.cookieNames) {
        const value = jar[name];
        if (value !== undefined && value !== '') (cookies ??= new Map()).set(name, value);
      }
    }
  }
  if (headers === undefined && cookies === undefined) return undefined;
  return Object.freeze({ cookies: cookies ?? EMPTY, headers: headers ?? EMPTY });
}

/**
 * How a request's authentication settled: its actor; the rejection of a
 * credential (with the carrier it was read from, so the answer can clear the
 * cookies it named); or a fault (the authenticator threw or answered outside
 * its contract), which the caller reports.
 *
 * @public
 */
export type AuthenticationOutcome =
  | { readonly kind: 'actor'; readonly actor: UserPrincipal | Anonymous }
  | {
      readonly kind: 'rejected';
      readonly reason: RejectionReason;
      readonly credential: CredentialKind;
      readonly carrier: CredentialCarrier;
    }
  | { readonly kind: 'fault'; readonly error: unknown };

const ANONYMOUS_OUTCOME: AuthenticationOutcome = Object.freeze({
  kind: 'actor',
  actor: anonymousActor,
});

const REASONS: ReadonlySet<unknown> = new Set(['invalid', 'expired', 'ambiguous']);

/**
 * Authenticate `request` with `authenticator` for a surface accepting
 * `accept`. Anonymous without a call when there is no authenticator, the
 * surface accepts no credential, or the request carries none of the declared
 * names (a cookie counting only where the cookie is accepted). Never throws:
 * a throw or a malformed answer is a `fault`.
 *
 * @public
 */
export async function authenticateRequest(
  authenticator: Authenticator | undefined,
  request: Request,
  accept: readonly CredentialKind[],
): Promise<AuthenticationOutcome> {
  if (authenticator === undefined || accept.length === 0) return ANONYMOUS_OUTCOME;
  let carrier: CredentialCarrier | undefined;
  try {
    carrier = readCarrier(request, authenticator);
  } catch (error) {
    return fault(error);
  }
  if (carrier !== undefined && !accept.includes('cookie') && carrier.cookies.size > 0) {
    carrier =
      carrier.headers.size === 0
        ? undefined
        : Object.freeze({ cookies: EMPTY, headers: carrier.headers });
  }
  if (carrier === undefined) return ANONYMOUS_OUTCOME;
  let result: unknown;
  try {
    result = await authenticator.authenticate(carrier, Object.freeze([...accept]));
  } catch (error) {
    return fault(error);
  }
  return settle(result, accept, carrier);
}

/** The outcome `result` stands for, held to the surface's `accept`. */
function settle(
  result: unknown,
  accept: readonly CredentialKind[],
  carrier: CredentialCarrier,
): AuthenticationOutcome {
  if (result !== null && typeof result === 'object') {
    const answer = result as { readonly actor?: unknown; readonly rejected?: unknown };
    if (Object.hasOwn(answer, 'rejected')) {
      const credential = (result as { readonly credential?: unknown }).credential;
      if (REASONS.has(answer.rejected) && (credential === 'cookie' || credential === 'token')) {
        return rejected(answer.rejected as RejectionReason, credential, carrier);
      }
    } else if (isActor(answer.actor)) {
      const actor = answer.actor;
      if (actor.kind === 'anonymous') return ANONYMOUS_OUTCOME;
      if (actor.kind === 'user') {
        return accept.includes(actor.credential.kind)
          ? Object.freeze({ kind: 'actor', actor })
          : rejected('invalid', actor.credential.kind, carrier);
      }
    }
  }
  return fault(new AuthenticatorErrors.Error('invalid_result'));
}

function fault(error: unknown): AuthenticationOutcome {
  return Object.freeze({ kind: 'fault', error });
}

function rejected(
  reason: RejectionReason,
  credential: CredentialKind,
  carrier: CredentialCarrier,
): AuthenticationOutcome {
  return Object.freeze({ kind: 'rejected', reason, credential, carrier });
}
