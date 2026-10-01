---
title: Authentication
order: 17
section: Extending
---

# Authentication

The server-rendered `--admin`, `--blog`, and `--saas` starters ship a local email/password sign-in flow through the
first-party **`auth` plugin** (`@jsails/auth`), which backs **Better Auth over
MariaDB** by default, or MySQL, PostgreSQL, or SQLite (see
[Choosing the auth database](#choosing-the-auth-database)). It provides email/password sign-in, RFC 8628 device authorization,
self-registration, password reset, email verification, OAuth/social providers,
magic links, optional two-factor authentication, and revocable API tokens. It is
an authentication layer, not a finished authorization system.

## The auth plugin

`authPlugin()` lazily builds a Better Auth instance and mounts
its routes. Better Auth is constructed lazily and memoized, so nothing connects
at import or setup time — the database is only touched when a route actually
runs.

The plugin provides the app's one **authenticator** under core's
`authenticatorToken` (see [Who a request acts for](#who-a-request-acts-for)),
and an `AuthService` (its lazily built Better Auth instance, `getAuth()`) under
`authServiceToken` for code that needs Better Auth's own API, such as the
starters' device-approval page.

```js
// jsails.app.js  (app-owned, compiled ESM; plain default export)
import { authPlugin } from '@jsails/auth';
import { serverComponentsPlugin } from 'jsails/server-components';
import { taskList } from './dist/components/task-list.js';

export default {
  rootDir: '.',
  plugins: {
    enabled: ['auth', 'cache', 'filesystem', 'mail', 'server-components'],
  },
  extensions: [
    authPlugin(),
    serverComponentsPlugin({ components: { 'task-list': taskList } }),
  ],
};
```

`createAuth` is exported from the same subpath for scripts and custom
mountings. `createAuth()` builds a
separate, memoized instance with its own pool; release it with
`disposeCachedAuth()`.

## Who a request acts for

The plugin's authenticator (`createAuthAuthenticator`) turns Better Auth's
credentials into `context.actor` on every page, API route, admin request and
live handshake. It declares the names that can carry them: the session cookie
(`better-auth.session_token`, and `__Secure-better-auth.session_token` over
https; `SESSION_COOKIE_NAMES`) and the `Authorization` header (plus
`apiTokens.headerName` when it differs). Core never calls it for a request
carrying none of them, or for a surface that reads no credential.

- A `Bearer` token decides alone and is never combined with the cookie: an
  API token (when [API tokens](#api-tokens) are enabled), else a
  `jsails login` session token. A token on a surface that accepts only the
  cookie (a page, the admin panel, device approval) is refused `401`; two
  different tokens are refused as ambiguous, and a `Bearer` value that is not
  one token, or is longer than 512 characters, is refused too. An `Authorization` value of
  another scheme (a `Basic` wall in front of the app) is not its credential
  and is ignored.
- Without a token, the session cookie decides on a surface that accepts it.
- A credential Better Auth does not know (unknown, revoked, expired) is
  refused: core answers `401 access.credential_rejected` before any other
  access decision, with a `WWW-Authenticate: Bearer error="invalid_token"`
  challenge for a token and a `Set-Cookie` that clears the session cookie
  for a cookie. A presented credential is never treated as anonymous.
- A lookup that fails (the database is down) is `503 access.fault`, reported
  through `onError`.

The actor is a `UserPrincipal`: the user's `id`, the `role` column as its
`roles`, `emailVerified`, the session as its `credential` (`kind` `'cookie'`
or `'token'`, the session id, issue and expiry times), and `{ name, email }`
as `claims`. Better Auth records neither the authentication methods nor a
second factor on a session, so `amr` is empty (`['device']` for a
`jsails login` token) and `mfa` is `false`.

```ts
// api/me.ts  (app-owned)
import { isUser, type RequestContext } from 'jsails';

export function authorize(context: RequestContext): boolean {
  return isUser(context.actor);
}

export function GET(_request: Request, context: RequestContext): Response {
  const actor = context.actor;
  if (!isUser(actor)) return Response.json({ user: null }, { status: 401 });
  return Response.json({ id: actor.id, roles: actor.roles, email: actor.claims.email });
}
```

Every request carrying a credential looks it up once: core memoizes the
answer per request, so the access check, the route and every component of
the page share one lookup. Better Auth's signed session-cookie cache is not
offered: a second cookie would be a second credential, and a revoked session
would stay valid until it expired.

## Mounted routes

`authPlugin` registers its routes through the plugin registrar
(`routes.add`), so each one runs core's access chain: every route but the
three listed below gets the exact `Origin` check on unsafe requests, a denial
is core's uniform answer (`401` for an anonymous caller, `403` for a signed-in
one, sent
`no-store` and without cookies), and every form route declares its body (form
fields up to 64 KiB, the token create's JSON up to 16 KiB).

The routes that start or end a session (`/api/auth/*`, `/api/login`,
`/api/logout`, `/api/register` and the reset and verification forms) read no
credential of core's (`credentials: [], sameOrigin: true`): Better Auth reads
its own cookie there. So a browser still holding the cookie of a session that
was revoked elsewhere, or signed under an old secret, can sign out and sign in
again; that cookie would be refused `401` on any route that reads the session.
Give your sign-in page the same exemption (the starters do):

```tsx
// pages/login.tsx  (app-owned)
import { definePage, publicAccess } from 'jsails/api';

export const route = definePage('/login', {
  access: publicAccess('the sign-in page'),
  credentials: [],
});

export default function LoginPage() {
  return (
    <form method="post" action="/api/login">
      <input type="email" name="email" required />
      <input type="password" name="password" required />
      <button type="submit">Sign in</button>
    </form>
  );
}
```

Core sign-in and device flow:

- `/api/auth/*` — the Better Auth handler (email/password, session endpoints),
  public, and a cross-site post to it is refused. Three of its endpoints skip
  that check, because a client outside the browser or another site must reach
  them: `POST /api/auth/device/code` and
  `POST /api/auth/device/token` (the CLI's device flow, which sends no
  `Origin`) and `/api/auth/callback/:provider` (an OAuth provider's callback,
  which may arrive as a cross-site form post).
- `/api/login` and `/api/logout` — public form routes. Signing out without a
  session, or with a stale cookie, clears the cookie and redirects.
- `/api/device/approve` and `/api/device/deny` — RFC 8628 device authorization;
  they accept the session cookie only, so an API or CLI token never approves
  a device (a token there is refused `401`).

The account lifecycle routes are mounted only when their option is enabled
(`registration.enabled`, `passwordReset.enabled`, `verification.enabled`; the
last two also need a `sendMail` seam). Without the option the route does not
exist and a form posting to it gets a `404`:

- `/api/register`
- `/api/password-reset` and `/api/password-reset/confirm`
- `/api/verification/send`

Self sign-up is off by default at every layer: Better Auth's own
`/api/auth/sign-up/email` is disabled too unless `registration.enabled` is set.
Closed registration also covers every other way Better Auth creates a user: a
`user.create.before` database hook refuses the insert (`403`, "registration is
closed"), so a magic link or a social sign-in for an unknown email cannot open
an account either. Existing users still sign in through them.

`magicLink` and `twoFactor` are enabled only by an options object (`{}` for the
defaults) and disabled by `false` or by leaving them out; any other value,
`true` included, is refused with a `TypeError`.

The standalone functions `handleRegister`,
`handleRequestPasswordReset` / `handleResetPassword`, and
`handleSendVerificationEmail` let you wire these into your own surfaces. Each
takes the request and an `AuthHandlerOptions` object (`{ auth, form?,
outcome?, onExhausted? }`: `form` is the route's reader, `context.body.form`,
and `outcome` is `rateLimitOutcome(context)` from `jsails/security`, which a
handler on a surface whose rules charge failures reports each attempt to).
Declare the rate limits on the route you register them with
(`credentialLimits` exports the presets). They run no
cross-site check of their own: register them with `routes.add` and
`credentials: [], sameOrigin: true`, and the access chain refuses a cross-site
post before they run and no stale cookie does. Each answers every failure in the framework's problem envelope
(`application/problem+json` with `status`, `code`, and `detail`). `createResetPasswordSender`
and `createVerificationSender` adapt a `SendMailFn` to the `@jsails/mail`
transport; the exported `sendMail` is the default seam over the `Mail` helper.

A page that posts to one of these routes needs the matching option. The web
starters pass `registration: { enabled: true }` for their `/register` page and
ship no password-reset page. `POST /api/password-reset` asks Better Auth for
the reset without a `redirectTo`, so the emailed link cannot yet land on an
app page that reads the token and posts it with the new password to
`/api/password-reset/confirm`. OAuth, magic links, and two-factor
authentication are plugin options too.

### Rate limiting

Every credential surface carries **rate limits by default**, declared as
core rate-limit rules (see [Rate limits](/docs/security#rate-limits)) and
grouped so that a JSails form and its Better Auth twin spend one budget:
`POST /api/login` and `POST /api/auth/sign-in/email` are the same door to
the password check. The sign-in group is three rules:

- `auth.login.address`: 100 attempts per client address in 15 minutes, across
  every account, so one client cannot spray a password over many accounts;
- `auth.login.identifier`: 10 failed attempts per account and client address
  in 15 minutes, forgotten when one succeeds. Keying on the address too means
  one client's failures do not use up the owner's attempts from another
  address, and a success spends nothing of anyone else's budget;
- `auth.login.email`: 50 failed attempts per account in an hour from every
  address, the ceiling a botnet meets. The failure that exhausts it raises
  the `passwordLoginLocked` signal once (`{ email }`, the normalised
  identifier, which may belong to no account), and password sign-in for that
  email is **locked**: refused with `429` for one hour from that failure, the
  right password included.

The lock is deliberate: nothing else bounds guesses spread over any number of
addresses. It also means anyone who can fail 50 times from a few addresses can
keep an owner from signing in by password for that hour, and again after it.
Signed-in sessions keep working, and magic links (`magicLink` with
`sendMagicLink`) and password resets stay open, so turn on magic links if an
account must stay reachable; a completed reset does not lift the lock early.
Act on the signal to tell the owner. To run without the lock, replace the
group's rules (`rateLimits: { login: [...] }`) with ones that leave out
`auth.login.email`.

The other groups: `register` (20 an hour per address), `password-reset` and
`verification` and `magic-link` (20 requests per 15 minutes per address, 5 an
hour per email), `password-reset-confirm` (20 attempts and 10 failures per 15
minutes per address: a reset token is a bearer secret), `magic-link-verify`
(30 per 15 minutes per address), `two-factor` (30 attempts and 10 failures per
15 minutes per address, which no success forgets: an attacker's own sign-in
must not clear their guesses at someone else's code) and `session-password`, the endpoints that check a
signed-in user's current password (`/verify-password`, `/change-password`,
`/delete-user`, and the two-factor enable, disable, TOTP URI and backup-code
endpoints): 10 failures per 15 minutes per user, so a stolen session is no
password oracle. Those endpoints accept the session cookie, so a user's failures
add up over every address, and a stale cookie is answered `401` there; every
other one reads no credential of core's. Each Better Auth credential endpoint is a surface of its own,
registered ahead of the router; any other spelling of its path (a trailing or
doubled slash, other letter case) is answered `404` rather than reaching the
router unlimited. Better Auth's own limiter is turned off: core counts every
attempt.

The email is the body's `email` field, read by the access chain from a copy of
the body with the route's reader (trimmed, NFKC-normalised and lowercased, so
case variants share a budget). A request that names none, or whose body
cannot be parsed at all, is charged under the empty identifier, and the
per-address rule is charged before the body is read, so omitting the email or
sending an unusual `Content-Type` buys nothing. A Better Auth endpoint gets a
JSON body rebuilt from what the chain parsed, so it acts on exactly the email
that was counted.

`authPlugin({ rateLimits: { login: [...] } })` replaces a group's rules
(`AuthRateLimitGroup` names the groups, `credentialLimits` holds the presets).
The counts live in the app's rate-limit store: shared through Valkey when
`@jsails/cache` provides one, per process otherwise.

The limiter keys on the client core's first pipeline stage resolved
(the request frame's `client.bucket`): the socket peer by default, so with
`server.trustedProxies: 'none'` no forwarded header changes the key. Behind a
reverse proxy every client shares the proxy's address, so set
`server.trustedProxies` (or `JSAILS_TRUSTED_PROXIES`) to the proxies in front
of the app. On the `jamal deploy` path the deploy sets `JSAILS_TRUSTED_PROXIES`
from the proxies it runs (`hops=1` behind kamal-proxy alone), and a proxy the
app does not trust is reported once as `JSAILS_PROXY_UNTRUSTED`. The
address is then the `X-Forwarded-For` entry the outermost trusted proxy
appended, never a client-controlled one, and an IPv6 client is keyed on its
/64. The same stage rewrites `X-Forwarded-For` to that one address, which is
all Better Auth's recorded session address reads. See
[Origin, hosts and proxies](/docs/deployment-proxies).

Better Auth reads the same address: the plugin passes it in a private request
header (Better Auth's `advanced.ipAddress.ipAddressHeaders`) after removing
any copy the client sent, so Better Auth never trusts a client-supplied
forwarding header.

### Browser-only surfaces

The Better Auth router (`/api/auth/*`), logout, and device approval are browser
surfaces: the plugin strips the `Authorization` header before Better Auth sees
it. An API token or a `jsails login` CLI token therefore cannot update the
user, list or revoke sessions, or approve a device code to mint a fresh,
unlisted session. The `/api/tokens` routes ignore the header the same way, so a
leaked token cannot list or mint further tokens for its user.

Session listing and revocation by token are not served: `/api/auth/list-sessions`,
`/multi-session/list-device-sessions`, `/revoke-session`, and
`/multi-session/revoke` answer `404`, because they hand out or accept other
sessions' tokens. Every other Better Auth response has session tokens removed
(`token`, `session.token`, and the bearer plugin's `set-auth-token` header);
the browser holds its session in the cookie only. The device-flow
`/api/auth/device/token` response keeps its token, since issuing one is its
purpose.

## Roles

The plugin adds a `role` column to Better Auth's user table and the
authenticator projects it into the actor's `roles`. The column is `input: false`:
neither sign-up nor Better Auth's update-user endpoint can set it, so a user
cannot promote themselves. Assign it from a trusted script with
`setUserRole(auth, email, role)` (or `null` to clear it); the change applies on
the user's next request. Existing databases need `npm run auth:migrate` once to
add the column. `roles: false` leaves the column out.

```js
// scripts/make-admin.mjs  (app-owned)
import { createAuth, disposeCachedAuth, setUserRole } from '@jsails/auth';

await setUserRole(createAuth(), process.argv[2], 'admin');
await disposeCachedAuth();
```

`findUserByEmail(auth, email)` looks an account up for the same kind of trusted
script: it matches the email case-insensitively (Better Auth stores emails
lowercased) and returns the user, including its `role`, or `null`. It performs
no authorization, so keep it out of request handlers that echo the result.

`requireRole(...roles)` and `adminOnly` read the roles of an actor, or of the
actor of a `RequestContext`, and return a strict `RoleCheck`: an exact `true`
allows, anything else (anonymous, the system, no role) denies. Core's
`hasRole(actor, role)` answers the same question for one role. They suit a page or API
`authorize` callback and the admin panel's `authorize` option, so an admin panel
should use `authorize: adminOnly` rather than "any signed-in user".

```ts
// pages/admin.tsx  (app-owned)
import { adminOnly } from '@jsails/auth';
import type { RequestContext } from 'jsails';

export function authorize(context: RequestContext) {
  return adminOnly(context); // exact true allows, everything else denies
}
```

The actor's `credential.kind` records how the request was authenticated:
`'cookie'` (the browser session) or `'token'` (a `jsails login` CLI token or
an API token).

## API tokens

The same subpath mints long-lived, revocable **API tokens** behind the
`apiTokens` option, **disabled by default**. When `apiTokens.enabled` is set, the
plugin provides an `ApiTokenService` under the `apiTokensToken` service token and
registers three routes:

- `POST /api/tokens`
- `GET /api/tokens`
- `DELETE /api/tokens/:id`

Token management requires a signed-in **browser** session (the routes accept
the session cookie only; without one they answer `401`, and a token there is
refused `401`) and
a same-origin request (the access chain's cross-site check).

A token is a Better Auth session tagged with a `jsails/api-token:` `userAgent`
sentinel, so it rides the existing session table with no new schema.
`createApiToken` returns the raw secret **exactly once** — it is never listed or
stored again.

The authenticator reads a `Bearer <token>` API token in the configured header
(only when tokens are enabled) before the session cookie, as
[Who a request acts for](#who-a-request-acts-for) describes. The header defaults to `authorization`, overridable via `apiTokens.headerName`.
`apiTokens.expiresInDays` defaults to `30` (bounded `1..3650`).

A token's expiry is **fixed**: header credentials are resolved with Better
Auth's sliding session refresh disabled, so a token stops working at the
`expiresAt` it was minted with however often it is used (CLI tokens from
`jsails login` likewise). A completed password reset revokes every session of
the account, API tokens included; set `passwordReset.revokeSessions: false` to
keep them.

Core's cross-site check on unsafe requests (an `Origin` equal to the app's
origin, or `Sec-Fetch-Site: same-origin` without one) is skipped for an actor
whose `credential.kind` is `'token'`: a browser never attaches a header
credential to a cross-site request, so a token client can mutate API routes
that accept tokens without sending `Origin`. A cookie-authenticated actor, and
an anonymous one, keeps the check.

```js
// jsails.app.js  (app-owned)
import { authPlugin } from '@jsails/auth';

export default {
  extensions: [
    authPlugin({
      apiTokens: { enabled: true, expiresInDays: 90 },
    }),
  ],
};
```

```sh
curl -H "Authorization: Bearer $TOKEN" https://app.example.com/api/me
```

## Environment and setup

By default auth uses the database the `DATABASE_*` variables describe — the
same variables `readDatabaseEnvironment` reads for the app — started locally with
`npx jsails jamal up` (which also starts Valkey). JSails reads the connection
from individual variables — there is **no `DATABASE_URL`**:

- `DATABASE_TYPE` — `mariadb` (default), `mysql`, or `postgres`; any other value
  is refused at construction with `AuthInstanceError` (`unsupported_database`)
- `DATABASE_HOST`
- `DATABASE_PORT` (default `3306`, or `5432` for `postgres`)
- `DATABASE_USER`
- `DATABASE_PASSWORD`
- `DATABASE_NAME`

Better Auth reads:

- `BETTER_AUTH_SECRET` — export it before serving, at least 32 bytes.
- `BETTER_AUTH_URL` — the public origin, used behind a TLS-terminating proxy
  (default `http://localhost:3000`); in the starter it carries the same value
  as `server.origin`.

Create Better Auth's tables and the first admin with the starter's scripts:

```sh
npm run auth:migrate                                            # create Better Auth's tables
npm run user:create -- <email> <password> [name] --role admin   # create the first admin
npm run user:create -- <email> --role admin                     # promote an existing account
```

`--role` calls `setUserRole` after the account is created; without it the
account has no role. When the email already has an account, the script skips
sign-up, assigns the role to that account, and leaves its password unchanged,
so a run whose role step failed can simply be repeated. The starters' admin panel uses `authorize: adminOnly`, so
this is how the first admin is made.

**The starter shares one database between auth and `db:push`.** Out of the
box, `authPlugin`, `auth:migrate`, `user:create`, and `jsails.database.js` all
read the same `DATABASE_*` variables (the last falls back to a SQLite file
without `DATABASE_HOST`), so Better Auth's tables land in the
database `db:push` reconciles. `db:push` manages only its own tables (described
below), so it leaves these to `auth:migrate`, and a re-run is a no-op once the
models match. A separate auth database is still available: set
`database` on `authPlugin` (a second database on the same server, or a SQLite
file) and pass the same value to `loadAuthMigrations` and `createAuth` in
`scripts/auth-migrate.mjs` and `scripts/create-user.mjs`. See
[Choosing the auth database](#choosing-the-auth-database).

The plugin's Better Auth instance has its own connection pool, separate from
the app's pool. `databasePool: { connectionLimit, queueLimit }` on
`authPlugin` (or `pool` on `createAuth`) sizes it. The defaults are 10
connections and at most 1000 requests waiting for one; past that a lookup fails
at once instead of queueing without bound. Both values must be positive
integers, so mysql2's `0` (unlimited) cannot be set by accident. On PostgreSQL
only `connectionLimit` applies (it becomes `pg`'s `max`; `pg` has no wait-queue
bound), and SQLite has no pool.

### Choosing the auth database

`database` on `authPlugin` (or on `createAuth`) points auth somewhere other than
the `DATABASE_*` variables. It takes an explicit config, or a TypeORM
`JsailsDataSource` of `jsails/database`, whose connection options (`type`, `host`, `port`, `username`, `password`, `database`,
`url`, `ssl`) are reused for a separate auth pool. Other data source options are not carried over: on
PostgreSQL the auth tables go to the connection's default `search_path`, not
the data source's `schema`, and `extra`, `replication`, and pool settings do
not apply (size the auth pool with `databasePool`).

```js
// jsails.app.js  (app-owned)
import { authPlugin } from '@jsails/auth';

export default {
  extensions: [
    authPlugin({
      // Auth tables in a SQLite file of their own:
      database: { type: 'sqlite', location: 'storage/auth.sqlite' },
      // Or a separate PostgreSQL database:
      // database: { type: 'postgres', host: 'db', username: 'auth', password, database: 'auth' },
    }),
  ],
};
```

Nothing connects when the option is read; the auth database is opened with the
Better Auth instance, on first use.

The dialect follows `type`:

| `type` | Driver | Notes |
| --- | --- | --- |
| `mariadb`, `mysql` | `mysql2`, a dependency of `@jsails/auth` | The default, unchanged |
| `postgres` | `pg`, an optional peer dependency | `jsails` already installs it; if it is missing, construction throws `AuthInstanceError` (`missing_driver`) naming `pg` |
| `sqlite` | `node:sqlite`, built into Node | Needs a `location` file of its own, in a directory that exists |

A `sqljs` data source is refused (`unsupported_database`) instead of shared:
TypeORM's sqljs driver keeps the whole database in memory and rewrites the file
on every commit, so a second writer to that file would lose writes. Give auth a
separate `{ type: 'sqlite', location }` file instead.

`url` and the individual fields (`host`, `port`, `username`, `password`,
`database`) are mutually exclusive: mysql2 lets the fields override a URL while
`pg` lets the URL override them, so a mix is refused rather than resolved
differently per driver. A URL keeps its own port (the dialect default applies
only without one) and must parse as a URL. `ssl` is `true`, the driver's TLS
options object, or, on `mariadb`/`mysql` only, a mysql2 TLS profile name such
as `'Amazon RDS'`. A config that lacks `host`, `username`, or `database` (and
has no `url`), mixes `url` with those fields, or has a malformed or mistyped
field fails with `invalid_database`, naming the field but never its value or
the URL.

When the same options are passed to `loadAuthMigrations(options)`, the
migration plan targets the same database. The starter's `auth:migrate` and
`user:create` scripts call `createAuth`/`loadAuthMigrations` without options, so
they follow `DATABASE_*`. An app that sets `database` should pass the same
value in those scripts too. Every call builds an auth instance of its own, never
the shared one the plugin serves with, and the plan it returns carries that
instance's `dispose()`: call it once the plan has run, in a `finally`, or the
open pool or SQLite handle keeps the process alive.

```js
// scripts/auth-migrate.mjs, with auth in a SQLite file of its own
const migrations = await loadAuthMigrations({
  database: { type: 'sqlite', location: 'storage/auth.sqlite' },
});
try {
  await migrations.runMigrations();
} finally {
  await migrations.dispose();
}
```

**Better Auth owns the auth schema.** Its own migrator (`auth:migrate`,
`loadAuthMigrations`) creates and alters the auth tables (`user`, `session`,
`account`, `verification`, `deviceCode`, plus `twoFactor` when enabled), with
column types and indexes it picks for each dialect. `db:push` manages only the
tables it created or adopted, so it never alters or drops these and nothing has
to declare them. `authTableNames({ twoFactor })` returns the list.

Do not name a model's table after one of them (`User` is the table `user`). In a
database that already holds the auth tables, `db:push` plans such a model as an
adoption that needs approval and changes nothing until it is given. Rename the
model's table (`static readonly model = { table: 'members' }`) instead of
approving it.

An injected `createAuth` instance must already carry the plugin's policy:
while registration is closed, a `databaseHooks.user.create.before` hook that
refuses user creation (magic links, email OTP and social providers create the
account on first sign-in, which `disableSignUp` does not govern); with
email/password enabled, sign-up disabled unless `registration.enabled`,
`autoSignIn: false` when it is, a reset sender and
`revokeSessionsOnPasswordReset` when `passwordReset.enabled`; and a
verification sender when `verification.enabled`. Otherwise the first use
throws `AuthInstanceError` (`unsafe_instance`) instead of running open.

An invalid `JSAILS_TRUSTED_PROXIES` fails the boot: core reads it when the
config loads, so a bad deploy stops instead of answering every request with a
500.

## Next steps

- [Admin Panel](/docs/admin) — the first-party admin surface.
- [Configuration](/docs/configuration) — the full `jsails.app.js` key set.
