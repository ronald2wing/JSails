/**
 * The rate limits of the `auth` plugin's credential surfaces: one preset of
 * declared rules per group, applied by core's access chain to every route of
 * the group, whichever door (the JSails form or its Better Auth twin) it is.
 *
 * Rules that share a name share a budget, so `POST /api/login` and Better
 * Auth's `POST /api/auth/sign-in/email` spend one: guessing a password costs
 * the same through either. The sign-in preset is three rules:
 *
 * - `auth.login.address`: every attempt from one client address, sprayed over
 *   any accounts (100 per 15 minutes);
 * - `auth.login.identifier`: failed attempts on one account from one address
 *   (10 per 15 minutes), only checked before the attempt and charged when it
 *   fails, and forgotten when one succeeds, so the account's owner is never
 *   locked out by their own typos once they get it right and a success
 *   spends nothing of anyone else's budget;
 * - `auth.login.email`: failed attempts on one account from every address
 *   (50 per hour), the ceiling a botnet meets, and a deliberate lock: the
 *   failure that exhausts it raises {@link passwordLoginLocked} once, and
 *   password sign-in for that email is refused for a whole hour from then,
 *   the right password included. Anyone who can fail 50 times from a few
 *   addresses can set it, which is the price of bounding guesses spread over
 *   any number of addresses; sessions, magic links and password resets are
 *   other surfaces and stay open, though a reset does not lift the lock.
 *
 * The identifier is the body's `email` field, read by the chain from a copy of
 * the body with the route's own reader; a body that names none keys as the
 * empty identifier and is charged all the same, and an address rule charges
 * every attempt before the body is read at all, so a body crafted to be
 * unreadable to the limiter buys nothing. The Better Auth twins are declared
 * as JSON surfaces and handed a JSON body rebuilt from what the chain parsed,
 * so Better Auth acts on exactly the identifier that was keyed.
 *
 * The other groups: `register` (20 per hour per address), `password-reset`
 * (20 per 15 minutes per address, 5 per hour per email), `password-reset-
 * confirm` (20 attempts and 10 failures per 15 minutes per address: a reset
 * token is a bearer secret), `verification` and `magic-link` (like the reset
 * request), `magic-link-verify` (30 per 15 minutes per address),
 * `two-factor` (30 attempts and 10 failures per 15 minutes per address; the
 * key names no account, so a success forgets nothing: an attacker's own
 * sign-in, or a code sent again, would otherwise clear the failures of their
 * guesses at someone else's) and `session-password`, a session holder's
 * current-password checks (10 failures per 15 minutes per user, 100 attempts
 * per address): with a stolen cookie each is an oracle for the password. Its
 * surfaces accept the session cookie, so a user's failures add up over every
 * address they come from.
 *
 * `authPlugin({ rateLimits })` replaces a group's rules.
 */

import { defineEvent, type EventToken } from 'jsails/extensions';
import type { RateLimitRule } from 'jsails/security';

/**
 * A group of credential surfaces that share one preset.
 *
 * @public
 */
export type AuthRateLimitGroup =
  | 'login'
  | 'register'
  | 'password-reset'
  | 'password-reset-confirm'
  | 'verification'
  | 'magic-link'
  | 'magic-link-verify'
  | 'two-factor'
  | 'session-password';

/**
 * Rules replacing a group's preset (`authPlugin({ rateLimits })`).
 *
 * @public
 */
export type AuthRateLimits = { readonly [G in AuthRateLimitGroup]?: readonly RateLimitRule[] };

/**
 * Raised when failed password sign-ins on one email exhaust the cross-address
 * ceiling: password sign-in for it is refused for one whole window from that
 * failure. Raised once per lock. The email is the normalised identifier the
 * attempts named, which may belong to no account.
 *
 * @public
 */
export const passwordLoginLocked: EventToken<{ readonly email: string }> = defineEvent<{
  readonly email: string;
}>('auth.password_login_locked');

const MINUTE = 60_000;
const QUARTER_HOUR = 15 * MINUTE;
const HOUR = 60 * MINUTE;

const EMAIL = Object.freeze({ field: 'email' });

/**
 * The rate-limit presets of the credential surfaces, by group (exported as
 * `credentialLimits`).
 *
 * @public
 */
export const CREDENTIAL_LIMITS: { readonly [G in AuthRateLimitGroup]: readonly RateLimitRule[] } =
  Object.freeze({
    login: [
      { name: 'auth.login.address', limit: 100, windowMs: QUARTER_HOUR, by: ['address'] },
      {
        name: 'auth.login.identifier',
        limit: 10,
        windowMs: QUARTER_HOUR,
        by: ['address', EMAIL],
        charge: 'failure',
        resetOnSuccess: true,
      },
      {
        name: 'auth.login.email',
        limit: 50,
        windowMs: HOUR,
        by: [EMAIL],
        charge: 'failure',
        lockout: true,
      },
    ],
    register: [{ name: 'auth.register.address', limit: 20, windowMs: HOUR, by: ['address'] }],
    'password-reset': [
      { name: 'auth.password-reset.address', limit: 20, windowMs: QUARTER_HOUR, by: ['address'] },
      { name: 'auth.password-reset.email', limit: 5, windowMs: HOUR, by: [EMAIL] },
    ],
    'password-reset-confirm': [
      {
        name: 'auth.password-reset-confirm.address',
        limit: 20,
        windowMs: QUARTER_HOUR,
        by: ['address'],
      },
      {
        name: 'auth.password-reset-confirm.failures',
        limit: 10,
        windowMs: QUARTER_HOUR,
        by: ['address'],
        charge: 'failure',
      },
    ],
    verification: [
      { name: 'auth.verification.address', limit: 20, windowMs: QUARTER_HOUR, by: ['address'] },
      { name: 'auth.verification.email', limit: 5, windowMs: HOUR, by: [EMAIL] },
    ],
    'magic-link': [
      { name: 'auth.magic-link.address', limit: 20, windowMs: QUARTER_HOUR, by: ['address'] },
      { name: 'auth.magic-link.email', limit: 5, windowMs: HOUR, by: [EMAIL] },
    ],
    'magic-link-verify': [
      {
        name: 'auth.magic-link-verify.address',
        limit: 30,
        windowMs: QUARTER_HOUR,
        by: ['address'],
      },
    ],
    'two-factor': [
      { name: 'auth.two-factor.address', limit: 30, windowMs: QUARTER_HOUR, by: ['address'] },
      {
        name: 'auth.two-factor.failures',
        limit: 10,
        windowMs: QUARTER_HOUR,
        by: ['address'],
        charge: 'failure',
      },
    ],
    'session-password': [
      {
        name: 'auth.session-password.address',
        limit: 100,
        windowMs: QUARTER_HOUR,
        by: ['address'],
      },
      {
        name: 'auth.session-password.actor',
        limit: 10,
        windowMs: QUARTER_HOUR,
        by: ['actor'],
        charge: 'failure',
        resetOnSuccess: true,
      },
    ],
  } satisfies { readonly [G in AuthRateLimitGroup]: readonly RateLimitRule[] });

/** The rules of `group`: the app's replacement, else the preset. */
export function limitsFor(
  group: AuthRateLimitGroup,
  overrides: AuthRateLimits | undefined,
): readonly RateLimitRule[] {
  return overrides?.[group] ?? CREDENTIAL_LIMITS[group];
}

/**
 * The names of `rules` that lock an identifier everywhere: `lockout` rules
 * keyed on body fields alone. Setting the lock of one raises
 * {@link passwordLoginLocked}.
 */
export function lockingRules(rules: readonly RateLimitRule[]): ReadonlySet<string> {
  return new Set(
    rules
      .filter(
        (rule) =>
          rule.lockout === true &&
          rule.by.every((part) => typeof part === 'object' && 'field' in part),
      )
      .map((rule) => rule.name),
  );
}

/**
 * A Better Auth router endpoint that is its own surface: its group, its
 * method, and whether its outcome is read from the response.
 */
export interface CredentialEndpoint {
  readonly path: string;
  readonly method: 'GET' | 'POST';
  readonly group: AuthRateLimitGroup;
  /** Mounted only when the Better Auth plugin it belongs to is on. */
  readonly needs?: 'magicLink' | 'twoFactor';
}

/**
 * The Better Auth endpoints that take a credential, a one-time secret, or
 * send mail. Each is registered ahead of the router's catch-all with its
 * group's rules; any other router endpoint carries core's anonymous-write
 * baseline only.
 */
export const CREDENTIAL_ENDPOINTS: readonly CredentialEndpoint[] = Object.freeze([
  { path: '/sign-in/email', method: 'POST', group: 'login' },
  { path: '/sign-up/email', method: 'POST', group: 'register' },
  { path: '/request-password-reset', method: 'POST', group: 'password-reset' },
  { path: '/reset-password', method: 'POST', group: 'password-reset-confirm' },
  { path: '/send-verification-email', method: 'POST', group: 'verification' },
  { path: '/verify-password', method: 'POST', group: 'session-password' },
  { path: '/change-password', method: 'POST', group: 'session-password' },
  { path: '/delete-user', method: 'POST', group: 'session-password' },
  { path: '/sign-in/magic-link', method: 'POST', group: 'magic-link', needs: 'magicLink' },
  { path: '/magic-link/verify', method: 'GET', group: 'magic-link-verify', needs: 'magicLink' },
  { path: '/two-factor/verify-totp', method: 'POST', group: 'two-factor', needs: 'twoFactor' },
  {
    path: '/two-factor/verify-backup-code',
    method: 'POST',
    group: 'two-factor',
    needs: 'twoFactor',
  },
  { path: '/two-factor/verify-otp', method: 'POST', group: 'two-factor', needs: 'twoFactor' },
  { path: '/two-factor/send-otp', method: 'POST', group: 'two-factor', needs: 'twoFactor' },
  { path: '/two-factor/enable', method: 'POST', group: 'session-password', needs: 'twoFactor' },
  { path: '/two-factor/disable', method: 'POST', group: 'session-password', needs: 'twoFactor' },
  {
    path: '/two-factor/get-totp-uri',
    method: 'POST',
    group: 'session-password',
    needs: 'twoFactor',
  },
  {
    path: '/two-factor/generate-backup-codes',
    method: 'POST',
    group: 'session-password',
    needs: 'twoFactor',
  },
] satisfies readonly CredentialEndpoint[]);
