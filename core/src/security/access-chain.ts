/**
 * The access chain: the one decision every route surface's request passes
 * before any of the route's own code runs.
 *
 * The route boundary (`server/route-boundary.ts`) calls it for every route,
 * after the stages that come first in a fixed order: the request frame
 * resolved the origin and the client first (a host the app does not serve
 * was answered 421), the surface's address-keyed rate limits then answer for
 * the client address, and the claim authenticates (the app's authenticator,
 * asked for the credential kinds the surface accepts, `authenticator.ts`) and
 * resolves the request scopes. Then {@link runAccessChain}:
 *
 * 1. the credential: a credential the authenticator rejected (invalid,
 *    expired, ambiguous, or of a kind the surface does not accept) is
 *    `access.credential_rejected` (401), never anonymous, with a
 *    `WWW-Authenticate: Bearer` challenge for a token and the rejected
 *    cookies cleared for a cookie; an authenticator that failed is
 *    `access.fault` (503);
 * 2. the cross-site check (`origin-check.ts`): an unsafe request to a surface
 *    accepting cookies (or stating `sameOrigin`) must name the origin it was addressed to, for every
 *    caller, anonymous included (a hostile page could otherwise sign a visitor
 *    in to its own account); a request whose actor came from a header
 *    credential is exempt, since no cross-site page can send one;
 * 3. the identity stage of the surface's rate limits (`rate-limit-stages.ts`):
 *    the rules keyed on the actor or the tenant, and core's anonymous-write
 *    baseline, after the cross-site check so a forged cross-site request
 *    spends nobody's budget; a denial is `request.rate_limited` (429);
 * 4. the gate: a public surface admits everyone; a check or a policy admits only
 *    when it resolves to exactly `true` for the route's request context.
 *
 * The request body is never read here: the frame's body budget reads it
 * lazily, counted against the surface's limit, so a denied request costs no
 * body bytes. A denial carries the failure the boundary renders: a gate
 * denial with no identity is `request.unauthenticated` (401), with one
 * `request.forbidden` (403); a cross-site request is `access.cross_site`
 * (403); a check that throws is a fault, `access.fault` (503), reported with
 * phase `authorize`, never a silent deny. The chain records each denial
 * and each admission on the frame (`access-record.ts`): the response
 * finalizer (`server/output.ts`) sends a denial `private, no-store` and
 * without `Set-Cookie` (but the clearing of a rejected cookie), whatever a
 * renderer or a response transform put on it, and shares an admitted answer only when `isPubliclyCacheable`
 * says so (a public surface, an anonymous caller).
 */

import { accessCheck } from '../api/access-ref.js';
import { toFailure } from '../api/error-response.js';
import type { Failure } from '../api/failure-response.js';
import { forbidden, RequestErrors } from '../errors/kernel.js';
import type { ClaimedScope, RequestFrame, RoutedFrame } from '../server/request-frame.js';
import { AccessErrors } from './access-errors.js';
import { accessProbeOf, recordAdmission, recordDenial, type Admitted } from './access-record.js';
import type { AuthenticationOutcome } from './authenticate-request.js';
import { crossSiteVerdict, requiresOriginCheck } from './origin-check.js';
import { limitIdentity, type SurfaceLimits } from './rate-limit-stages.js';
import type { SurfaceDescriptor } from './surfaces.js';

/** What the chain decided. */
export type AccessOutcome =
  | { readonly kind: 'admitted'; readonly admitted: Admitted }
  | { readonly kind: 'denied'; readonly failure: Failure };

/**
 * Decide `routed`'s request for `surface`, after its claim settled as
 * `claimed`, applying `limits` (the surface's rate limits, if any) between
 * the cross-site check and the gate. Never throws for a check that fails: a
 * failing check is a `denied` fault.
 */
export async function runAccessChain(
  surface: SurfaceDescriptor,
  routed: RoutedFrame,
  claimed: ClaimedScope,
  limits?: SurfaceLimits,
): Promise<AccessOutcome> {
  const frame = routed.frame;
  const authentication = claimed.authentication;
  if (authentication.kind === 'fault') {
    return denied(surface, frame, toFailure(new AccessErrors.Error('fault')));
  }
  if (authentication.kind === 'rejected') {
    return deniedCredential(surface, frame, authentication);
  }
  const actor = authentication.actor;
  if (
    requiresOriginCheck(routed.request.method, surface) &&
    (actor.kind !== 'user' || actor.credential.kind === 'cookie') &&
    crossSiteVerdict(routed.request, frame.origin.origin) === 'cross-site'
  ) {
    return denied(surface, frame, toFailure(new AccessErrors.Error('cross_site')));
  }
  if (limits !== undefined) {
    const limited = await limitIdentity(limits, frame, routed.request, actor);
    if (limited !== undefined) return denied(surface, frame, limited);
  }
  const verdict = await decideGate(surface, frame);
  if (verdict === 'fault') {
    return denied(surface, frame, toFailure(new AccessErrors.Error('fault')));
  }
  if (verdict === 'deny') {
    return denied(
      surface,
      frame,
      toFailure(actor.kind === 'anonymous' ? unauthenticated() : forbidden()),
    );
  }
  const admitted: Admitted = Object.freeze({ surface, anonymous: actor.kind === 'anonymous' });
  recordAdmission(frame, admitted);
  return Object.freeze({ kind: 'admitted', admitted });
}

function denied(
  surface: SurfaceDescriptor,
  frame: RequestFrame,
  failure: Failure,
  clearCookies: readonly string[] = [],
): AccessOutcome {
  recordDenial(frame, clearCookies);
  accessProbeOf(frame.request)?.denied(surface, failure.code);
  return Object.freeze({ kind: 'denied', failure });
}

/** The challenge a rejected token is answered with (RFC 6750 section 3.1). */
const BEARER_CHALLENGE = 'Bearer error="invalid_token"';

/**
 * The 401 of a rejected credential: a bearer challenge for a token, and for a
 * cookie a clearing `Set-Cookie` of each declared cookie the request carried,
 * so a revoked session's cookie stops being sent.
 */
function deniedCredential(
  surface: SurfaceDescriptor,
  frame: RequestFrame,
  rejection: Extract<AuthenticationOutcome, { readonly kind: 'rejected' }>,
): AccessOutcome {
  const base = toFailure(new AccessErrors.Error('credential_rejected'));
  if (rejection.credential === 'token') {
    const failure = Object.freeze({
      ...base,
      headers: Object.freeze({ ...base.headers, 'www-authenticate': BEARER_CHALLENGE }),
    });
    return denied(surface, frame, failure);
  }
  const secure = frame.origin.origin.startsWith('https:');
  const clearing = [...rejection.carrier.cookies.keys()].map((name) =>
    clearingCookie(name, secure),
  );
  return denied(surface, frame, base, clearing);
}

/**
 * A `Set-Cookie` that deletes `name` set at the root path: `Secure` when the
 * name's prefix demands it or the app is served over https.
 */
function clearingCookie(name: string, secure: boolean): string {
  const prefixed = name.startsWith('__Secure-') || name.startsWith('__Host-');
  return `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure || prefixed ? '; Secure' : ''}`;
}

function unauthenticated(): Error {
  return new RequestErrors.Error('unauthenticated');
}

/**
 * The gate's verdict for `surface`: a public surface allows; a check or a
 * policy allows only on exactly `true`, and a throw is a reported fault.
 */
async function decideGate(
  surface: SurfaceDescriptor,
  frame: RequestFrame,
): Promise<'allow' | 'deny' | 'fault'> {
  const check = accessCheck(surface.access);
  if (check === undefined) return 'allow';
  try {
    return (await check(frame.requestContext())) === true ? 'allow' : 'deny';
  } catch (error) {
    frame.report(error, 'authorize');
    return 'fault';
  }
}
