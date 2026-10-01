/**
 * Login/logout and device-approval handlers for the `auth` plugin, plus the
 * request and response helpers every auth handler shares.
 *
 * {@link authPlugin} registers each through its registrar (`routes.add`) as a
 * route with the cross-site check, so core's access chain has already refused
 * an unsafe request from another origin (anonymous included: a hostile page
 * cannot sign a visitor in to its own account) before a handler runs. A
 * handler reads the form and talks to Better Auth; it checks no origin.
 *
 * Rate limits are the routes' own declared rules, applied by the access chain
 * before a handler runs (`credential-limits.ts`); a handler whose surface
 * charges failures reports the attempt's outcome through
 * {@link AuthHandlerOptions.outcome}. A handler reads its body through
 * {@link AuthHandlerOptions.form}, the route's own reader, which parses
 * exactly as the limiter's field stage did, so the account a handler acts on
 * is the one the limits were keyed on.
 *
 * The Better Auth instance is passed in by the caller (the plugin owns the
 * memoized construction), so these handlers open no connection and create no
 * state of their own.
 */

import { jsonError, Respond } from 'jsails/api';
import type { RateLimitOutcome } from 'jsails/security';

import { deviceApi, type Auth } from './better-auth.js';

/** What every auth route handler is given besides the request. */
export interface AuthHandlerOptions {
  /** The Better Auth instance; the plugin resolves it lazily per request. */
  readonly auth: Auth;
  /**
   * The route's form reader (`context.body.form`); absent, the request's own
   * `formData()`.
   */
  readonly form?: () => Promise<FormData>;
  /**
   * Where a handler whose surface charges failed attempts reports the
   * attempt's outcome (`rateLimitOutcome(context)`); absent, nothing is
   * reported.
   */
  readonly outcome?: RateLimitOutcome;
  /**
   * Told the rules a failed attempt exhausted and the email it named (the
   * login form raises `passwordLoginLocked` from it).
   */
  readonly onExhausted?: (rules: readonly string[], email: string) => Promise<void>;
}

/** The request's form, read through the route's reader when there is one. */
export function readForm(request: Request, options: AuthHandlerOptions): Promise<FormData> {
  return options.form === undefined ? request.formData() : options.form();
}

/**
 * A copy of `headers` without `Authorization`. Better Auth's bearer plugin
 * turns that header into a session cookie for any endpoint it reaches, so the
 * browser-only surfaces (the Better Auth router, logout, device approval) strip
 * it: an API or CLI token is never a browser session there.
 */
export function withoutBearer(headers: Headers): Headers {
  if (!headers.has('authorization')) {
    return headers;
  }
  const copy = new Headers(headers);
  copy.delete('authorization');
  return copy;
}

/** 303 redirect with the given `Set-Cookie` values forwarded individually. */
function redirectWithCookies(location: string, cookies: readonly string[] = []): Response {
  const response = Respond.redirect(location, { status: 303 });
  for (const cookie of cookies) {
    response.headers.append('set-cookie', cookie);
  }
  return response;
}

/** Sentinel origin used only to resolve a candidate path; never navigated to. */
const NEXT_PATH_ORIGIN = 'https://sentinel.invalid';

/**
 * Validate a post-login redirect target. Only a local, root-relative path is
 * accepted; anything else — including an absent value — falls back to
 * `/dashboard`, so a hostile `next` can never redirect off-origin.
 *
 * Backslashes are rejected outright because browsers normalize them to `/` in
 * HTTP URLs, so `/\host` would otherwise resolve off-origin. Percent-encoded
 * backslashes are rejected for the same reason. Resolving against a sentinel
 * origin catches every remaining absolute/protocol-relative form.
 */
function safeNextPath(value: string): string {
  if (
    !value.startsWith('/') ||
    value.startsWith('//') ||
    /[\\\u0000-\u001f\u007f\s]/.test(value) ||
    /%5c/i.test(value)
  ) {
    return '/dashboard';
  }

  let resolved: URL;
  try {
    resolved = new URL(value, NEXT_PATH_ORIGIN);
  } catch {
    return '/dashboard';
  }

  if (resolved.origin !== NEXT_PATH_ORIGIN || !resolved.pathname.startsWith('/')) {
    return '/dashboard';
  }
  return `${resolved.pathname}${resolved.search}${resolved.hash}`;
}

/**
 * Email/password login: parse the `application/x-www-form-urlencoded` form,
 * delegate to Better Auth's `signInEmail`, forward the `Set-Cookie` header, and
 * redirect. On any failure it redirects back to `/login?error=1` without
 * echoing the credentials or the underlying error.
 */
export async function handleLogin(
  request: Request,
  options: AuthHandlerOptions,
): Promise<Response> {
  let email: unknown;
  let password: unknown;
  let next: string;
  try {
    const form = await readForm(request, options);
    email = form.get('email');
    password = form.get('password');
    const nextValue = form.get('next');
    next = safeNextPath(typeof nextValue === 'string' ? nextValue : '');
  } catch {
    return redirectWithCookies('/login?error=1');
  }

  if (
    typeof email !== 'string' ||
    email === '' ||
    typeof password !== 'string' ||
    password === ''
  ) {
    return redirectWithCookies(errorRedirect(next));
  }

  let result: { readonly headers: Headers };
  try {
    result = await options.auth.api.signInEmail({
      body: { email, password },
      returnHeaders: true,
    });
  } catch {
    // The failure charges the identifier limits the chain only checked; never
    // echo the credentials or the raw error back to the client.
    const exhausted = (await options.outcome?.failed()) ?? [];
    if (exhausted.length > 0) await options.onExhausted?.(exhausted, email);
    return redirectWithCookies(errorRedirect(next));
  }
  await options.outcome?.succeeded();
  return redirectWithCookies(next, result.headers.getSetCookie());
}

/** Login failure redirect, preserving a non-default `next` for the retry. */
function errorRedirect(next: string): string {
  if (next === '/dashboard') {
    return '/login?error=1';
  }
  return `/login?error=1&next=${encodeURIComponent(next)}`;
}

/**
 * Logout: call Better Auth's `signOut` with the request headers (the session
 * cookie identifies the session), forward the cleared-cookie headers, and
 * redirect to `/login`. Signing out a stale or absent session is a no-op that
 * still redirects.
 */
export async function handleLogout(
  request: Request,
  options: AuthHandlerOptions,
): Promise<Response> {
  try {
    const result = await options.auth.api.signOut({
      headers: withoutBearer(request.headers),
      returnHeaders: true,
    });
    return redirectWithCookies('/login', result.headers.getSetCookie());
  } catch {
    // The session could not be cleared (no cookie, already expired, or a
    // transport failure); redirecting is still the right outcome.
    return redirectWithCookies('/login');
  }
}

/**
 * Approve or deny a pending device authorization (RFC 8628).
 *
 * Registered at `/api/device/approve` and `/api/device/deny`, which admit
 * only a browser (cookie) session.
 *
 * The `action` form field (`approve` | `deny`) is authoritative; the two mount
 * points are aliases. The handler delegates to Better Auth's `deviceApprove` /
 * `deviceDeny` endpoints with the request headers (the session cookie
 * identifies the caller), which enforce the claim/ownership/expiry state
 * machine server-side. It always redirects back to `/device?user_code=...`,
 * where the page's `load` re-reads the code through `deviceVerify` to show the
 * resulting state; a failure (stale, already processed, wrong user) is
 * swallowed rather than echoed because the re-read is authoritative.
 */
export async function handleDeviceAction(
  request: Request,
  options: AuthHandlerOptions,
): Promise<Response> {
  let userCode: unknown;
  let action: unknown;
  try {
    const form = await readForm(request, options);
    userCode = form.get('user_code');
    action = form.get('action');
  } catch {
    return redirectWithCookies('/device');
  }

  if (typeof userCode !== 'string' || userCode === '') {
    return redirectWithCookies('/device');
  }

  const back = `/device?user_code=${encodeURIComponent(userCode)}`;
  const deny = action === 'deny';

  // Only a browser session may approve: a token holder that could approve its
  // own device code would mint a fresh session outside the token list.
  const headers = withoutBearer(request.headers);
  try {
    if (deny) {
      await deviceApi(options.auth).deviceDeny({ body: { userCode }, headers });
    } else {
      await deviceApi(options.auth).deviceApprove({ body: { userCode }, headers });
    }
  } catch {
    // Stale, already-processed, or claimed by another session. Never echo the
    // underlying error; the review page re-reads the code and shows the state.
  }
  return redirectWithCookies(back);
}

// --- Shared helpers for the registration/reset/verification/token handlers. ---

/** A JSON response body with the given status (default 200). */
export function jsonResponse(data: unknown, status = 200): Response {
  return Respond.json(data, { status });
}

/** The 400 for a body that is not a readable form. */
export function invalidBodyResponse(): Response {
  return jsonError(400, 'invalid_body', 'request body must be a form');
}

/**
 * Parse a form body into flat string fields. Non-string entries (file uploads)
 * are skipped; a body that is not `application/x-www-form-urlencoded` or
 * `multipart/form-data` throws, which callers map to {@link invalidBodyResponse}.
 */
export async function readBody(
  request: Request,
  options: AuthHandlerOptions,
): Promise<Record<string, string>> {
  const form = await readForm(request, options);
  const body: Record<string, string> = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === 'string') {
      body[key] = value;
    }
  }
  return body;
}

/** Whether `value` is a non-empty, plausibly well-formed email address. */
export function isEmail(value: unknown): value is string {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}
