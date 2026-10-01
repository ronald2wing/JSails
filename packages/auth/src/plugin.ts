/**
 * The `auth` plugin: Better Auth (email/password + device authorization) over
 * MariaDB/MySQL, PostgreSQL, or SQLite (see {@link AuthPluginOptions.database}),
 * exposed as a {@link JsailsPlugin} named `auth`.
 *
 * `authPlugin(options)` returns a plugin whose `setup` (deferred until the
 * application assembles its extensions) lazily builds the Better Auth instance,
 * provides its authenticator under core's `authenticatorToken` (so every
 * request's `context.actor` comes from Better Auth's session cookie, a
 * `jsails login` bearer token or an API token; see `authenticator.ts`) and an
 * {@link AuthService} under {@link authServiceToken}, and registers its HTTP
 * surface through the plugin's registrar (`routes.add`):
 *
 * - `GET,POST /api/auth/*` — the Better Auth router, minus the endpoints that
 *   hand session tokens to page script, with three endpoints of it listed on
 *   their own because they read no cookie: the CLI's device-code request and
 *   token poll (`POST /api/auth/device/code`, `POST /api/auth/device/token`)
 *   and the OAuth callbacks (`GET,POST /api/auth/callback/:provider`, which a
 *   provider may post from its own origin);
 * - `POST /api/login` / `POST /api/logout` — email/password sign-in/out;
 * - `POST /api/device/approve` / `POST /api/device/deny` — RFC 8628 approval;
 * - `POST /api/register` — self-registration (only when `registration.enabled`);
 * - `POST /api/password-reset` / `POST /api/password-reset/confirm` — password
 *   reset (only when `passwordReset.enabled`, which requires `sendMail`);
 * - `POST /api/verification/send` — email verification (only when
 *   `verification.enabled`, which requires `sendMail`);
 * - `POST /api/tokens` / `GET /api/tokens` / `DELETE /api/tokens/:id` — the API
 *   token surface (only when `apiTokens.enabled`).
 *
 * Every credential surface declares its rate limits (`credential-limits.ts`):
 * the JSails forms and the Better Auth endpoints that take a credential, a
 * one-time secret, or send mail, each of which is its own JSON surface listed
 * ahead of the router's catch-all and handed a body rebuilt from what core's
 * limiter parsed. Core's access chain applies them before any handler runs;
 * a surface that charges failed attempts learns the outcome from the handler
 * (or, for a Better Auth endpoint, from its status). Better Auth's own
 * limiter is off.
 *
 * Every route states its access: the sign-in, registration, reset and
 * verification forms and the Better Auth router are public (each endpoint
 * authenticates its caller itself) and read no credential of core's, so a
 * stale session cookie never refuses them, but for the Better Auth endpoints
 * that check a session holder's password, which accept the session cookie so
 * their limits count per user; device approval and token management accept
 * the session cookie alone and admit a signed-in user.
 * Every route but the three listed Better Auth endpoints gets the cross-site
 * check: core's access chain refuses an unsafe request to it from another
 * origin, anonymous included, before any handler runs, and no handler checks
 * an origin itself. The Better Auth router is the one legacy surface left
 * (SEC-13 replaces it).
 *
 * Importing the module (and even calling `authPlugin(...)`) reads no
 * environment variable and opens no connection — construction is deferred to
 * `setup` and performed through {@link createAuth}. Two options support testing
 * without a database: `createAuth` replaces the whole instance, and
 * `authenticator` replaces the plugin's authenticator.
 *
 * The plugin declares Better Auth's tables as `schema.unmanagedTables` when
 * they may share the app database (no `database`, or the app's data source),
 * so `db:push` leaves them to `auth:migrate` instead of planning their drop.
 */

import { jsonError } from 'jsails/api';
import { definePlugin, type JsailsPlugin } from 'jsails/extensions';
import { publicAccess, type RouteAccess, type RouteContext } from 'jsails/kernel';
import {
  authenticatorToken,
  rateLimitOutcome,
  type Authenticator,
  type RateLimitRule,
} from 'jsails/security';
import { signalsToken } from 'jsails/signals';
import type { SocialProviders } from 'better-auth/social-providers';

import { createApiTokenHandlers } from './api-token-routes.js';
import {
  apiTokensToken,
  createApiTokenService,
  resolveApiTokensOptions,
  type ApiTokensOptions,
} from './api-token-service.js';
import { createBetterAuthApiTokenStore } from './api-token-store.js';
import {
  CREDENTIAL_ENDPOINTS,
  limitsFor,
  lockingRules,
  passwordLoginLocked,
  type AuthRateLimitGroup,
  type AuthRateLimits,
} from './credential-limits.js';
import type { AuthDatabaseSource } from './auth-database.js';
import { authServiceToken } from './auth-service.js';
import { authTableNames } from './auth-tables.js';
import { createAuthAuthenticator } from './authenticator.js';
import {
  AuthInstanceError,
  createAuth,
  pluginToggle,
  type Auth,
  type AuthPoolOptions,
  type MagicLinkSender,
} from './better-auth.js';
import {
  createResetPasswordSender,
  createVerificationSender,
  handleRequestPasswordReset,
  handleResetPassword,
  handleSendVerificationEmail,
  type PasswordResetOptions,
  type SendMailFn,
  type VerificationOptions,
} from './password-reset.js';
import { handleRegister, type RegistrationOptions } from './registration.js';
import {
  handleDeviceAction,
  handleLogin,
  handleLogout,
  withoutBearer,
  type AuthHandlerOptions,
} from './routes.js';

/**
 * Router endpoints that answer with other sessions' bearer tokens (Better
 * Auth's session token is a bearer credential through the `bearer` plugin, and
 * an API token is a session row) or revoke a session by its raw token. Page
 * script could read the former, so a single XSS would lift every session the
 * user holds; they are answered 404. Server code still reaches them through
 * `auth.api`.
 */
const BETTER_AUTH_HIDDEN: ReadonlySet<string> = new Set([
  '/list-sessions',
  '/multi-session/list-device-sessions',
  '/revoke-session',
  '/multi-session/revoke',
]);

/**
 * The one router endpoint whose token is meant for its caller: the CLI polls
 * it for the session token the device flow grants. Every other JSON response
 * has its session token removed (see {@link withoutSessionTokens}).
 */
const DEVICE_TOKEN_PATH = '/device/token';

/** Better Auth's router mount point. */
const BETTER_AUTH_BASE_PATH = '/api/auth';

/** The router-relative path, without the trailing slashes the router ignores. */
function routerPath(request: Request): string {
  return new URL(request.url).pathname.slice(BETTER_AUTH_BASE_PATH.length).replace(/\/+$/, '');
}

/** Every credential endpoint's path, lowercased: each answers only on its own surface. */
const CREDENTIAL_PATHS: ReadonlySet<string> = new Set(
  CREDENTIAL_ENDPOINTS.map((endpoint) => endpoint.path.toLowerCase()),
);

/**
 * Whether the router-relative `path` names a credential endpoint under any
 * spelling the router might still resolve (percent-encoded, doubled or
 * trailing slashes, another case). Such a request reached the catch-all
 * instead of the endpoint's own surface, so its rate limits never applied.
 */
function spellsCredentialEndpoint(path: string): boolean {
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // A malformed escape is judged as written.
  }
  const canonical = decoded
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
  return CREDENTIAL_PATHS.has(canonical);
}

/** Matches the media types Better Auth's body parser reads as JSON. */
const JSON_MEDIA_TYPE = /^application\/([a-z0-9.+-]*\+)?json/i;

/** A copy of a JSON value without the session token Better Auth includes in it. */
function redactSessionToken(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return value;
  }
  const { token: _token, ...rest } = value as Record<string, unknown>;
  const session = rest['session'];
  if (typeof session === 'object' && session !== null && !Array.isArray(session)) {
    const { token: _sessionToken, ...sessionRest } = session as Record<string, unknown>;
    rest['session'] = sessionRest;
  }
  return rest;
}

/**
 * The router response without the session token: the `token` (and
 * `session.token`) of a JSON body from `get-session`, the sign-in endpoints,
 * and anything else that echoes it, and the `bearer` plugin's
 * `set-auth-token` header. The session cookie is `HttpOnly` precisely so page
 * script cannot read it; a token in a readable response would undo that.
 */
async function withoutSessionTokens(response: Response): Promise<Response> {
  const headers = new Headers(response.headers);
  headers.delete('set-auth-token');
  const exposed = headers.get('access-control-expose-headers');
  if (exposed !== null) {
    const kept = exposed
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name !== '' && name.toLowerCase() !== 'set-auth-token');
    if (kept.length === 0) headers.delete('access-control-expose-headers');
    else headers.set('access-control-expose-headers', kept.join(', '));
  }
  const init = { status: response.status, statusText: response.statusText, headers };
  if (response.body === null || !JSON_MEDIA_TYPE.test(headers.get('content-type') ?? '')) {
    return new Response(response.body, init);
  }
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return new Response(text, init);
  }
  headers.delete('content-length');
  return new Response(JSON.stringify(redactSessionToken(parsed)), init);
}

/** Options for {@link authPlugin}. */
export interface AuthPluginOptions {
  /** Better Auth public base URL; falls back to `BETTER_AUTH_URL` then localhost. */
  readonly baseUrl?: string;
  /** Better Auth signing secret; falls back to `BETTER_AUTH_SECRET` / `AUTH_SECRET`. */
  readonly secret?: string;
  /** RFC 8628 client id allowed to use the device flow; defaults to `jsails-cli`. */
  readonly deviceClientId?: string;
  /**
   * Replace the whole Better Auth construction (tests, custom backends). The
   * instance must already carry the policy the plugin would set: a
   * `databaseHooks.user.create.before` refusal while registration is closed,
   * and with email/password enabled, sign-up disabled unless
   * `registration.enabled`, a reset sender and session revocation when
   * `passwordReset.enabled`. One that does not is refused on first use rather
   * than run open.
   */
  readonly createAuth?: () => Auth;
  /**
   * Replace the plugin's authenticator (tests, the access matrix): it is
   * provided under `authenticatorToken` in place of the one over Better Auth.
   */
  readonly authenticator?: Authenticator;
  /** Mail delivery seam for password reset and verification emails. */
  readonly sendMail?: SendMailFn;
  /** Self-registration surface. */
  readonly registration?: RegistrationOptions;
  /** Password-reset surface. */
  readonly passwordReset?: PasswordResetOptions;
  /** Email-verification surface. */
  readonly verification?: VerificationOptions;
  /**
   * Rules replacing a credential group's rate-limit preset (see
   * `credential-limits.ts`). Rules sharing a name share a budget.
   */
  readonly rateLimits?: AuthRateLimits;
  /** Two-factor authentication (TOTP + backup codes): an options object turns it on; `false` or unset leaves it off. */
  readonly twoFactor?: false | { readonly issuer?: string };
  /** Magic-link sign-in: an options object turns it on; `false` or unset leaves it off. */
  readonly magicLink?: false | { readonly expiresIn?: number };
  /** Deliver a magic link (email + URL). */
  readonly sendMagicLink?: MagicLinkSender;
  /** Social (OAuth) provider configs, keyed by provider id (`google`, `github`, …). */
  readonly socialProviders?: SocialProviders;
  /** API-token surface (store + service + `/api/tokens` routes). Disabled by default. */
  readonly apiTokens?: ApiTokensOptions;
  /** Add and project the user `role` column (see `AuthBuildOptions.roles`). Defaults to `true`. */
  readonly roles?: boolean;
  /** Auth database pool sizing (see `AuthBuildOptions.pool`); bounded by default. */
  readonly databasePool?: AuthPoolOptions;
  /**
   * The database Better Auth's tables live in (see `AuthBuildOptions.database`):
   * the app's `JsailsDataSource`, whose connection options are reused for the
   * auth pool, or an explicit config such as `{ type: 'sqlite', location }`.
   * Unset, the `DATABASE_*` environment variables decide.
   */
  readonly database?: AuthDatabaseSource;
}

/**
 * What a route that starts or ends a session accepts: no credential of
 * core's, so the stale cookie the visitor still sends (of a session revoked
 * elsewhere, or signed under a rotated secret) never refuses the sign-in
 * that replaces it or the sign-out that clears it. Better Auth reads its own
 * cookie there. The cross-site check stays, since the answer sets or clears
 * the visitor's cookie.
 */
const SESSION_SURFACE = { credentials: [], sameOrigin: true } as const;

/**
 * What a route that checks a session holder's password accepts: the session
 * cookie, so its failures are counted against the user whose password is
 * guessed. Anonymous there, they would be counted against the address, and a
 * stolen cookie would buy a fresh budget at every one.
 */
const PASSWORD_CHECK_SURFACE = { credentials: ['cookie'] } as const;

/** The largest form an auth route reads (sign-in, registration, reset, device approval). */
const FORM_BODY_BYTES = 64 * 1024;

/** The largest JSON body `POST /api/tokens` reads. */
const TOKEN_BODY_BYTES = 16 * 1024;

const FORM_BODY = { kind: 'form', maxBytes: FORM_BODY_BYTES } as const;

/** The JSON body a Better Auth credential endpoint reads. */
const CREDENTIAL_JSON_BODY = { kind: 'json', maxBytes: FORM_BODY_BYTES } as const;

/** Any JSON object, as the schema `context.body.json` validates against. */
const JSON_OBJECT = {
  validate(input: unknown): Record<string, unknown> {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('the body must be a JSON object');
    }
    return input as Record<string, unknown>;
  },
};

/**
 * Whether the auth tables may live in the app database: with no `database` the
 * shared `DATABASE_*` variables decide, and a data source is the app's own. An
 * explicit config (one with a `type`) names a database of its own.
 */
function mayShareAppDatabase(database: AuthDatabaseSource | undefined): boolean {
  return database === undefined || typeof database !== 'object' || !('type' in database);
}

/** Return the configured mail seam, or throw a value-free error when absent. */
function requiredSendMail(options: AuthPluginOptions): SendMailFn {
  if (options.sendMail === undefined) {
    throw new TypeError('password reset and email verification require a sendMail callback');
  }
  return options.sendMail;
}

/**
 * Build the `auth` plugin. The returned plugin is inert: nothing is constructed
 * or connected until its `setup` runs during application assembly.
 */
export function authPlugin(options: AuthPluginOptions = {}): JsailsPlugin {
  const registrationEnabled = options.registration?.enabled === true;
  const passwordResetEnabled = options.passwordReset?.enabled === true;
  const verificationEnabled = options.verification?.enabled === true;
  const apiTokensOptions = resolveApiTokensOptions(options.apiTokens);
  const revokeSessionsOnReset = options.passwordReset?.revokeSessions !== false;
  const twoFactor = pluginToggle(options.twoFactor, 'twoFactor');
  const magicLink = pluginToggle(options.magicLink, 'magicLink');

  const limits = (group: AuthRateLimitGroup): readonly RateLimitRule[] =>
    limitsFor(group, options.rateLimits);
  const locking = lockingRules(limits('login'));

  // Fail closed at construction: reset/verification cannot deliver mail without
  // a send seam, so refuse the config rather than mounting a broken surface.
  if (passwordResetEnabled || verificationEnabled) {
    requiredSendMail(options);
  }

  // The policy is passed into `betterAuth()` at construction, so it holds for
  // every endpoint from the first request and does not depend on how Better
  // Auth shares its options object internally.
  const defaultCreateAuth = (): Auth =>
    createAuth({
      secret: options.secret,
      baseUrl: options.baseUrl,
      deviceClientId: options.deviceClientId,
      twoFactor,
      magicLink,
      sendMagicLink: options.sendMagicLink,
      socialProviders: options.socialProviders,
      roles: options.roles,
      pool: options.databasePool,
      database: options.database,
      ...(verificationEnabled
        ? { sendVerificationEmail: createVerificationSender(requiredSendMail(options)) }
        : {}),
      emailAndPassword: {
        // Self-sign-up is opt-in. With it on, sign-up creates no session, so a
        // duplicate email is answered generically rather than leaking which
        // addresses exist.
        disableSignUp: !registrationEnabled,
        ...(registrationEnabled ? { autoSignIn: false } : {}),
        revokeSessionsOnPasswordReset: revokeSessionsOnReset,
        ...(passwordResetEnabled
          ? { sendResetPassword: createResetPasswordSender(requiredSendMail(options)) }
          : {}),
      },
    });

  /**
   * Refuse an injected instance that would run more openly than the plugin's
   * own: the options decide which surfaces exist, so an instance contradicting
   * them fails closed instead of exposing sign-up or a mail-less reset.
   */
  const assertInjectedPolicy = (auth: Auth): void => {
    const injectedOptions = (auth as { options?: Auth['options'] }).options;
    // Verification mail is wired at construction; an instance built without a
    // sender would answer the verification surface with nothing sent.
    if (
      verificationEnabled &&
      injectedOptions?.emailVerification?.sendVerificationEmail === undefined
    ) {
      throw new AuthInstanceError(
        'unsafe_instance',
        'the injected auth instance does not send verification email',
      );
    }
    // Closed registration must close user creation itself: magic links,
    // email OTP and social providers create the account on first sign-in,
    // which `disableSignUp` does not govern. A real instance that does not
    // refuse creation in a hook (as `createAuth` does) leaves those open.
    if (
      injectedOptions !== undefined &&
      !registrationEnabled &&
      typeof injectedOptions.databaseHooks?.user?.create?.before !== 'function'
    ) {
      throw new AuthInstanceError(
        'unsafe_instance',
        'the injected auth instance does not refuse user creation while registration is closed',
      );
    }
    const policy = injectedOptions?.emailAndPassword;
    if (policy?.enabled !== true) {
      return;
    }
    const open =
      (!registrationEnabled && policy.disableSignUp !== true) ||
      (registrationEnabled && policy.autoSignIn !== false) ||
      (passwordResetEnabled && policy.sendResetPassword === undefined) ||
      (revokeSessionsOnReset && policy.revokeSessionsOnPasswordReset !== true);
    if (open) {
      throw new AuthInstanceError(
        'unsafe_instance',
        'the injected auth instance does not match the plugin email/password policy',
      );
    }
  };

  return definePlugin({
    name: 'auth',
    describe: () => ({ needsLive: true }),
    ...(mayShareAppDatabase(options.database)
      ? { schema: { unmanagedTables: authTableNames({ twoFactor }) } }
      : {}),
    async setup({ services, routes }) {
      // The Better Auth instance is built lazily, on the first `getAuth()` call
      // (the first request carrying a credential, or the first consumer), so
      // a static export — and any app that never serves auth traffic — builds
      // with no database. `options.createAuth` (the test seam) is deferred the
      // same way; nothing here reads an environment variable or opens a pool
      // until `getAuth()` runs.
      let authInstance: Auth | undefined;
      const getAuth = (): Auth => {
        if (authInstance === undefined) {
          if (options.createAuth === undefined) {
            authInstance = defaultCreateAuth();
          } else {
            const injected = options.createAuth();
            assertInjectedPolicy(injected);
            authInstance = injected;
          }
        }
        return authInstance;
      };

      const store = apiTokensOptions.enabled
        ? (options.apiTokens?.store ?? createBetterAuthApiTokenStore(getAuth()))
        : undefined;
      const apiTokenService =
        store === undefined
          ? undefined
          : createApiTokenService({ store, expiresInDays: apiTokensOptions.expiresInDays });
      if (apiTokenService !== undefined) services.provide(apiTokensToken, apiTokenService);

      services.provide(
        authenticatorToken,
        options.authenticator ??
          createAuthAuthenticator({
            getAuth,
            ...(store === undefined
              ? {}
              : { apiTokens: { store, headerName: apiTokensOptions.headerName } }),
          }),
      );
      services.provide(authServiceToken, { getAuth });

      /**
       * Raise `passwordLoginLocked` when a failed sign-in set the lock of a
       * rule keyed on the email alone. Observers run before the answer is sent.
       */
      const onExhausted = async (rules: readonly string[], email: string): Promise<void> => {
        if (!rules.some((rule) => locking.has(rule))) return;
        await services
          .tryGet(signalsToken)
          ?.emit(passwordLoginLocked, { email: email.normalize('NFKC').trim().toLowerCase() });
      };

      /** Handler options for one request; `auth` is resolved lazily per call. */
      const handlerOptions = (context: RouteContext): AuthHandlerOptions => {
        const body = context.body;
        return {
          auth: getAuth(),
          ...(body === undefined ? {} : { form: () => body.form() }),
          outcome: rateLimitOutcome(context),
          onExhausted,
        };
      };

      /**
       * The access of device approval and token management, surfaces that
       * accept the session cookie alone (so an API or CLI token is rejected
       * there before this runs): a signed-in user.
       */
      const signedIn: RouteAccess = ({ actor }) => actor.kind === 'user';

      /**
       * The Better Auth router, a browser surface: the
       * `Authorization` header is stripped so an API or CLI token can never act
       * as a session here (update the user, approve a device code). Endpoints
       * that would show page script a session token are hidden or redacted.
       */
      const forward = async (request: Request): Promise<Response> => {
        const path = routerPath(request);
        if (BETTER_AUTH_HIDDEN.has(path)) {
          return jsonError(404, 'not_found', 'Not Found');
        }
        const headers = withoutBearer(new Headers(request.headers));
        const response = await getAuth().handler(new Request(request, { headers }));
        return path === DEVICE_TOKEN_PATH ? response : withoutSessionTokens(response);
      };
      const betterAuthRouter = async (context: RouteContext): Promise<Response> => {
        // A credential endpoint answers on its own surface only, never on a
        // spelling of its path that slipped past the route table.
        if (spellsCredentialEndpoint(routerPath(context.request))) {
          return jsonError(404, 'not_found', 'Not Found');
        }
        return forward(context.request);
      };

      /**
       * A Better Auth credential endpoint: its JSON body is read with the
       * route's reader (the parse core's limiter keyed its fields on) and
       * forwarded rebuilt, so Better Auth acts on exactly that identifier
       * whatever `Content-Type` the client claimed; the response status is the
       * attempt's outcome (a 2xx or 3xx succeeded, a 4xx but 429 failed).
       */
      const credentialEndpoint = async (context: RouteContext): Promise<Response> => {
        let request = context.request;
        let email: string | undefined;
        if (request.method !== 'GET' && context.body !== undefined) {
          let parsed: Record<string, unknown>;
          try {
            parsed = await context.body.json(JSON_OBJECT);
          } catch {
            await rateLimitOutcome(context).failed();
            return jsonError(400, 'invalid_body', 'the body must be a JSON object');
          }
          email = typeof parsed['email'] === 'string' ? parsed['email'] : undefined;
          const headers = new Headers(request.headers);
          headers.set('content-type', 'application/json');
          headers.delete('content-length');
          request = new Request(request.url, {
            method: request.method,
            headers,
            body: JSON.stringify(parsed),
          });
        }
        const response = await forward(request);
        const outcome = rateLimitOutcome(context);
        if (response.status < 400) {
          await outcome.succeeded();
        } else if (response.status < 500 && response.status !== 429) {
          const exhausted = await outcome.failed();
          if (exhausted.length > 0 && email !== undefined) await onExhausted(exhausted, email);
        }
        return response;
      };

      for (const endpoint of CREDENTIAL_ENDPOINTS) {
        if (endpoint.needs === 'magicLink' && magicLink === undefined) continue;
        if (endpoint.needs === 'twoFactor' && twoFactor === undefined) continue;
        routes.add({
          methods: [endpoint.method],
          path: `${BETTER_AUTH_BASE_PATH}${endpoint.path}`,
          access: publicAccess(
            'Better Auth credential endpoint; it authenticates its caller and core limits its rate',
          ),
          ...(endpoint.group === 'session-password' ? PASSWORD_CHECK_SURFACE : SESSION_SURFACE),
          ...(endpoint.method === 'POST' ? { body: CREDENTIAL_JSON_BODY } : {}),
          rateLimit: limits(endpoint.group),
          handler: credentialEndpoint,
        });
      }

      // The Better Auth endpoints a non-browser caller or another origin must
      // reach state no `sameOrigin`, so the cross-site check does not run for
      // them: the CLI's device flow sends no Origin,
      // and a provider may post an OAuth callback from its own origin. They
      // are listed before the router's catch-all so they answer first.
      routes.add({
        methods: ['POST'],
        path: `${BETTER_AUTH_BASE_PATH}/device/code`,
        access: publicAccess('RFC 8628 device code request from the CLI (Better Auth)'),
        credentials: [],
        handler: betterAuthRouter,
      });
      routes.add({
        methods: ['POST'],
        path: `${BETTER_AUTH_BASE_PATH}${DEVICE_TOKEN_PATH}`,
        access: publicAccess('RFC 8628 token poll from the CLI (Better Auth)'),
        credentials: [],
        handler: betterAuthRouter,
      });
      routes.add({
        methods: ['GET', 'POST'],
        path: `${BETTER_AUTH_BASE_PATH}/callback/:provider`,
        access: publicAccess('OAuth provider callback; Better Auth verifies its state'),
        credentials: [],
        handler: betterAuthRouter,
      });
      routes.add({
        methods: ['GET', 'POST'],
        path: `${BETTER_AUTH_BASE_PATH}/*`,
        access: publicAccess(
          'Better Auth router (legacy surface until SEC-13); each endpoint authenticates its caller',
        ),
        ...SESSION_SURFACE,
        handler: betterAuthRouter,
      });
      routes.add({
        methods: ['POST'],
        path: '/api/login',
        access: publicAccess('email and password sign-in form'),
        ...SESSION_SURFACE,
        body: FORM_BODY,
        rateLimit: limits('login'),
        handler: (context) => handleLogin(context.request, handlerOptions(context)),
      });
      routes.add({
        methods: ['POST'],
        path: '/api/logout',
        access: publicAccess('sign-out; without a session it only redirects'),
        ...SESSION_SURFACE,
        body: FORM_BODY,
        handler: (context) => handleLogout(context.request, handlerOptions(context)),
      });
      for (const path of ['/api/device/approve', '/api/device/deny']) {
        routes.add({
          methods: ['POST'],
          path,
          access: signedIn,
          credentials: ['cookie'],
          body: FORM_BODY,
          handler: (context) => handleDeviceAction(context.request, handlerOptions(context)),
        });
      }
      if (apiTokenService !== undefined) {
        const tokens = createApiTokenHandlers(apiTokenService);
        routes.add({
          methods: ['POST'],
          path: '/api/tokens',
          access: signedIn,
          credentials: ['cookie'],
          body: { kind: 'json', maxBytes: TOKEN_BODY_BYTES },
          handler: (context) => tokens.create(context),
        });
        routes.add({
          methods: ['GET'],
          path: '/api/tokens',
          access: signedIn,
          credentials: ['cookie'],
          handler: (context) => tokens.list(context),
        });
        routes.add({
          methods: ['DELETE'],
          path: '/api/tokens/:id',
          access: signedIn,
          credentials: ['cookie'],
          handler: (context) => tokens.remove(context, context.params['id'] ?? ''),
        });
      }
      if (registrationEnabled) {
        routes.add({
          methods: ['POST'],
          path: '/api/register',
          access: publicAccess('self-registration form'),
          ...SESSION_SURFACE,
          body: FORM_BODY,
          rateLimit: limits('register'),
          handler: (context) => handleRegister(context.request, handlerOptions(context)),
        });
      }
      if (passwordResetEnabled) {
        routes.add({
          methods: ['POST'],
          path: '/api/password-reset',
          access: publicAccess('password reset request form'),
          ...SESSION_SURFACE,
          body: FORM_BODY,
          rateLimit: limits('password-reset'),
          handler: (context) =>
            handleRequestPasswordReset(context.request, handlerOptions(context)),
        });
        routes.add({
          methods: ['POST'],
          path: '/api/password-reset/confirm',
          access: publicAccess('password reset form; the single-use token authorizes it'),
          ...SESSION_SURFACE,
          body: FORM_BODY,
          rateLimit: limits('password-reset-confirm'),
          handler: (context) => handleResetPassword(context.request, handlerOptions(context)),
        });
      }
      if (verificationEnabled) {
        routes.add({
          methods: ['POST'],
          path: '/api/verification/send',
          access: publicAccess('verification email request form'),
          ...SESSION_SURFACE,
          body: FORM_BODY,
          rateLimit: limits('verification'),
          handler: (context) =>
            handleSendVerificationEmail(context.request, handlerOptions(context)),
        });
      }

      // Release the Better Auth connection pool on shutdown so an open pool
      // socket never keeps the process alive after `close()`. The instance is
      // built lazily, so this no-ops when it was never constructed; the
      // structural guard also no-ops for an injected test fake without `dispose`.
      return async () => {
        const instance = authInstance;
        if (
          instance !== undefined &&
          'dispose' in instance &&
          typeof instance.dispose === 'function'
        ) {
          await instance.dispose();
        }
      };
    },
  });
}
