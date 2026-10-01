---
title: Security
order: 42
section: Reference
---

# Security

The HTTP pipeline is secure by default: every route states who may reach it
and an app that leaves one unstated does not start, an unsafe request to a
route that accepts the session cookie must come from the app's own origin,
every response carries a small set of security headers, and server-component
state is signed. This page covers the primitives behind those defaults, which
live in `jsails/security` (the surface registry and the access codes),
`jsails/plugin-sdk` (the cross-site check for code that runs outside the
access chain), and `jsails/routing` (signed URLs).

Every error here is value-free: it carries a stable `code` and never echoes a
token, a session id, a key, or request input.

## What the pipeline enforces

Every route runs one compiled boundary in a fixed order: request frame →
guards → route match → declared body length → deadline → address rate limits →
claim (actor, locale, request scopes) → access chain (a rejected credential,
the cross-site check, identity rate limits, then the route's access) →
body-field rate limits → global middleware → route middleware → handler →
transforms → body verdict → finalize, and no byte of the request body is read
before a reader asks for it, so a refused request costs none of its body (see
[Routing](/docs/routing#per-route-middleware)). A method no route on the path
answers is a 405 with `Allow`, given only after no route matched.

- **Every route states its access, and there is no default.** A route's
  access is `publicAccess(reason)` (anyone may reach it; the reason is
  recorded in the registration snapshot) or a check, a function of the
  request context that admits the request only by resolving to exactly
  `true` (see [Route access](/docs/routing#route-access)). A filesystem API
  module states it with `defineApi({ access })`, or with an `access` or an
  `authorize` export; a module that states none, or both exports, fails
  `createApp` (`surface.missing_access`, `route.invalid_definition`). There is
  no app-wide `authorize`: the `authorize` key of `jsails.app.js` is refused
  with `config.removed_option`.
- **The surface registry.** Every route, and the app's public files, is
  registered as a surface: its methods and pattern, its access, the action it
  is asked about (`read` when every method is safe, else `write`), the
  credential kinds it accepts, its body limit and its owner. Registration
  refuses a surface without access, one registered twice, and a malformed one
  (`surface.*`), so assembly fails before a request is served. `surfacesOf(app)`
  from `jsails/security` lists an assembled app's surfaces.
- **One access chain.** Every route request passes the same decision before
  any of the route's middleware or handler runs: a credential the
  authenticator rejected, then the cross-site check, then the gate for the
  route's access. A check that returns anything but exactly `true` (a truthy
  non-boolean, `undefined`) denies: `401` `request.unauthenticated` for an
  anonymous caller, `403` `request.forbidden` for a signed-in one. A check that throws or rejects
  is not a deny but a fault: the request is answered `503` `access.fault` and
  the error reaches `onError` with phase `authorize`.
- **The cross-site check.** A route whose credentials include `cookie` (every
  filesystem API route, page, registrar route, mount and server-component
  transport route, unless it states otherwise) refuses a `POST`, `PUT`,
  `PATCH` or `DELETE` that was not sent from the app's own origin, for every
  caller, anonymous included: a hostile page could otherwise sign a visitor in
  to its own account or drive a contact form. The request must send an
  `Origin` header equal to the origin it was addressed to
  (`context.origin.origin`: the configured `server.origin`, an allowed
  `server.hosts` entry, or the request URL's origin when no origin is
  configured), compared as exact strings; only when it sends no `Origin` may
  `Sec-Fetch-Site: same-origin` stand in. Anything else, `Origin: null`, a
  `Referer` alone, or no site header at all, is refused with `403`
  `access.cross_site`. There is no token to send: a browser adds `Origin` to a
  same-origin `fetch` and form POST by itself. A client outside a browser that
  sends a cookie sends `Origin` too; one that authenticates with a header
  credential is exempt (below). `X-Forwarded-Host` is never consulted, and
  `X-Forwarded-Proto` only from a trusted proxy, so behind a TLS-terminating
  proxy set `server.origin` to the public `https://` origin.
- **A rejected credential is 401, never anonymous.** A credential the
  authenticator refuses (unknown, revoked, expired, or two that disagree) is
  answered `401` `access.credential_rejected` before the cross-site check and
  the route's access: with `WWW-Authenticate: Bearer error="invalid_token"`
  for a token, and with a `Set-Cookie` clearing each rejected cookie for a
  cookie, so a browser holding a revoked session stops sending it. An
  authenticator that throws is `503` `access.fault`, reported with phase
  `authenticate`. A request carrying no credential at all is anonymous.
- **A route sees only the credentials it declares.** The authenticator is
  asked for the credential kinds the route accepts. A cookie is no
  credential on a `credentials: ['token']` route (a browser attaches it to
  every request), so the request there is anonymous; a header token on a
  route that does not accept tokens is refused `401`. So leaving `cookie`
  out, which turns the cross-site check off, also stops the route from
  acting on the visitor's cookie.
- **Routes that read no credential.** A route that declares `credentials: []`
  (`defineApi`, `routes.add`, `routes.mount`) never calls the authenticator,
  so its actor is anonymous, a cross-site request carries nothing it trusts
  and the check does not apply: a webhook receiver or a signed protocol
  endpoint. Its access still applies.
- **Routes that start or end a session** read no credential either, but their
  answer sets or clears the visitor's cookie, so they keep the check:
  `credentials: [], sameOrigin: true`. A stale cookie, which a route that reads
  the session refuses, then never blocks the sign-in that replaces it or the
  sign-out that clears it, and a hostile page still cannot sign a visitor in
  to its own account. A page that shows a sign-in form declares
  `definePage(path, { access, credentials: [] })`.
- **Token-authenticated actors are exempt.** When the actor's
  `credential.kind` is `'token'` (a credential the authenticator verified from
  a header on this request), the cross-site check does not apply, because a
  page on another site cannot attach an `Authorization` header without a CORS
  preflight the app never grants. A cookie-authenticated actor, and an
  anonymous one, is checked.
- **Denials are never stored and set no cookie.** Every answer the access
  chain denies is sent `Cache-Control: private, no-store`, without
  `Set-Cookie` or `Surrogate-Control`, whatever an error page or a middleware
  around the route put on it.
- **Only public routes are shared.** A route's `cacheControl` declaration
  makes its answer publicly cacheable only when its access is
  `publicAccess(...)` and the caller is anonymous: a route behind a check is
  answered `private, no-store` even when the check admits an anonymous
  caller (see [Caching](/docs/caching)).
- **Host allowlist.** With `server.origin` set, a request whose `Host` is
  neither the origin's host nor an allowed `server.hosts` entry is answered
  `421` before any other stage. The client address comes from forwarding
  headers only through `server.trustedProxies`; see
  [Origin, hosts and proxies](/docs/deployment-proxies).
- **Reserved paths.** The health and readiness paths, `/_jsails/introspect`,
  the server-component endpoints and (for app routes and plugins a plugin source
  supplied) the whole `/_jsails` namespace belong to the framework: a route registered there
  fails assembly with `route.reserved_path`, as does the same method and path
  registered twice (`route.duplicate_route`) and a route under a mount
  (`route.mount_overlap`). A catch-all cannot take them over either: the
  framework routes compile before every other route and answer a method they
  do not serve with a 405, and a code plugin's `/_jsails` routes compile before
  any app or managed-plugin route.
- **Plugins never receive the router.** A plugin adds routes only through
  `routes.add` and `routes.mount`, each with its access and the credentials it
  accepts, so every route it serves is a surface in the registry and the
  access chain runs in front of its handler: a cross-site unsafe request to a
  route that accepts the session cookie is refused with `403`
  `access.cross_site` before the handler runs, and the denial is sealed like
  every other. The `access` gate proves this for every first-party plugin
  and starter preset with the access matrix: it sends each unsafe method a
  foreign `Origin` and no `Origin` at all, as every actor, and fails unless
  the pipeline refuses both with no route code having run and no body byte
  read.

The registry is the list a reviewer reads to see what an app exposes. A
script or a test can print it from an app assembled over the built app's
routes:

```ts
import { createApp } from 'jsails/app';
import { builtProjectLoader, loadRouteManifest } from 'jsails/kernel';
import { surfacesOf } from 'jsails/security';

const manifest = await loadRouteManifest(builtProjectLoader(process.cwd()));
const app = await createApp({ manifest });
for (const surface of surfacesOf(app)?.entries() ?? []) {
  const credentials = surface.credentials.join(',') || 'none';
  console.log(`${surface.id} ${surface.kind} ${surface.access.kind} ${credentials}`);
}
```

Server components verify their signed state on every update and upload ticket,
and the ticket on every upload, and
their transport routes accept the session cookie, so the access chain gives
each of those requests the same cross-site check (see
[Server Components](/docs/server-components#the-update-endpoint)). The admin
panel's routes are `admin` surfaces that accept the session cookie only, so
the chain runs the same check on every mutation, and its gate on the actor is
their access (see [Admin Panel](/docs/admin)).

Each surface has a kind: `api` for a filesystem API route, `page`, `route`
for a registrar route or mount, `component-action`, `upload` and `download`
for the server-component transport, `ops` for health and readiness, `asset`
for the public files, and `admin` or `webhook` when a registrar route states
it (`routes.add({ surface: 'admin', ... })`, as the admin panel and the
webhook receiver do), so a reviewer, and an invariant such as "no admin
surface accepts a token", can find every surface of a kind.

An app can run the same check on itself: `accessMatrix` (`jsails/testing`)
asks every surface in the registry as every canonical actor through the real
pipeline, with a probe in place of the route's code, and reports each breach
of the hard access rules (see [Testing](/docs/testing#the-access-matrix)).

## Rate limits

Every limit is a rule a surface declares, applied by the access chain and
counted in one store. A rule names its budget (`limit` requests per
`windowMs`) and the parts its key is made of: `'address'` (the client
address bucket core resolved, never a forwarded header it does not trust),
`'actor'` (the authenticated principal; an anonymous caller is its address),
`'tenant'`, `{ field }` (a field of a JSON or form body) and `{ literal }`.
Where a rule runs follows from its parts, so a cheap rule refuses a flood
before anything expensive happens:

- address and literal parts: before the caller is authenticated, so a refused
  request costs no session lookup and reads no body;
- `actor` or `tenant`, or `applies: 'anonymous'`: after the cross-site check,
  before the route's access;
- a `field` part: after the route's access, from a copy of the body read with
  the route's own reader. A body that cannot be read, or names no such field,
  keys as the empty value and is charged all the same, so a crafted
  `Content-Type` buys nothing. A `field` part needs a declared `json` or
  `form` body of at most 1 MiB, which TypeScript checks on `routes.add` and
  assembly checks everywhere (`route.invalid_route`, problem
  `invalid_rate_limit`).

```ts
import { definePlugin, publicAccess } from 'jsails/kernel';

export const newsletter = definePlugin({
  name: 'newsletter',
  setup({ routes }) {
    routes.add({
      methods: ['POST'],
      path: '/subscribe',
      access: publicAccess('newsletter sign-up form'),
      body: { kind: 'form', maxBytes: 16 * 1024 },
      rateLimit: [
        { name: 'subscribe.address', limit: 30, windowMs: 60 * 60_000, by: ['address'] },
        { name: 'subscribe.email', limit: 3, windowMs: 24 * 60 * 60_000, by: [{ field: 'email' }] },
      ],
      handler: () => new Response(null, { status: 303, headers: { location: '/thanks' } }),
    });
  },
});
```

`defineApi` takes the same `rateLimit` list, and `routes.mount` takes rules
without `field` parts. A request a rule refuses is answered `429` in the
problem envelope (`code: "rate_limited"`) with `Retry-After`, and with
`RateLimit-Policy` and `RateLimit` naming the rule, before the handler runs;
it is never cached and sets no cookie. Every rule of a stage is checked, then
all are charged at once: a request refused by one rule spends nothing of the
others.

A rule is charged on every request it admits, unless it says
`charge: 'failure'`: then the chain only checks it, and the handler charges it
by reporting a failed attempt with `rateLimitOutcome(context).failed()` from
`jsails/security` (it answers the names of the rules now exhausted), or
`succeeded()`, which forgets the keys of the rules with `resetOnSuccess`. That
is how a sign-in counts failures per account without letting a stranger spend
the owner's budget. Key such a rule on what the success proves: with
`resetOnSuccess` on a key that names no account, an attacker's own success
forgets their failures against everyone else.

A budget refills one unit every `windowMs / limit`, so an exhausted rule admits
an attempt again after that interval. A `failure` rule with `lockout: true`
instead refuses its key for one whole window from the failure that exhausts it,
and `failed()` names it once per lock. It cannot also reset on success.

Rules that share a name share one budget across every
surface that declares them; two different definitions under one name fail
assembly (`rate_limit.conflicting_rule`).

Every surface that answers an unsafe method also carries core's baseline rule,
`anonymous-write`: 600 requests a minute per client address, shared across
surfaces, charged only to a caller with no identity there. Set its budget with
`server.rateLimit.anonymousWrites` (`{ limit, windowMs }`). The name is
reserved.

A surface that authenticates each request itself and serves a few busy
addresses, such as a signed webhook, declares its own bound in place of the
baseline: a rule with `replacesBaseline: true`, keyed on `address` (and
literals) only. Every other surface keeps the shared budget:

```ts
import { definePlugin, publicAccess } from 'jsails/kernel';

export const ingest = definePlugin({
  name: 'ingest',
  setup({ routes }) {
    routes.add({
      methods: ['POST'],
      path: '/ingest',
      access: publicAccess('signed event ingest; the handler verifies the signature'),
      credentials: [],
      rateLimit: [
        {
          name: 'ingest.address',
          limit: 6_000,
          windowMs: 60_000,
          by: ['address'],
          replacesBaseline: true,
        },
      ],
      handler: () => new Response(null, { status: 202 }),
    });
  },
});
```

The store is the one provided under `rateLimitStoreToken`; `@jsails/cache`
provides one on Valkey when the app has it, shared by every instance (see
[Services](/docs/services#rate-limits)). Without one the app counts in a
bounded store of its own process, and a production app warns once
(`JSAILS_RATE_LIMIT_PROCESS_LOCAL`): each instance then grants the whole
budget again. A store that fails mid-request does not take the site down: the
call is counted in this process instead, and the app warns
(`JSAILS_RATE_LIMIT_STORE_UNAVAILABLE`, at most once a minute). The keys hold
a SHA-256 of their parts, never a raw address or field value. The access
matrix's probe requests are never limited.

## Who a request acts for

Every request, job attempt and command carries one actor in its context
(`context.actor`): a `UserPrincipal` (a person a credential identified), a
`ServicePrincipal` (the system, which jobs and commands run as:
`systemActor('job:send-invoice')`), or the `Anonymous` actor, which has no
id. There is no session object: what a rule needs (roles, email
verification, how and when the user authenticated, the credential's kind,
scopes and expiry) is on the principal.

The app has exactly one authenticator, provided under `authenticatorToken`
(`jsails/security`): the `auth` plugin's, or the app's own, provided by
`authenticatorPlugin({ cookieNames, headerNames, authenticate })` from
`jsails/kernel` (or built with `defineAuthenticator` and passed to
`createApp({ authenticator })`). It declares the
cookies and headers that can carry its credential and sees nothing else of
the request; core calls it at most once per request, and never for a request
carrying none of those names, so an anonymous page costs no lookup. It
answers `{ actor }` (a user built with `userPrincipal(...)`, or
`anonymousActor`) or `{ rejected, credential }`. A header credential it
recognises decides alone and is never combined with the cookie. The auth
starters use `@jsails/auth`, whose session cookies are `HttpOnly` and
`SameSite=Lax` (see [Authentication](/docs/auth#who-a-request-acts-for)).

## Policies

A policy says, in one place, who may do what to which rows. It is built with
`definePolicy` from `jsails/security`:

```ts
import { publicAccess } from 'jsails/api';
import { definePolicy, isUser, owner, role, rowScope } from 'jsails/security';

interface Post {
  id: number;
  authorId: string;
  status: 'draft' | 'live';
}

export const posts = definePolicy<Post, 'publish'>({
  name: 'posts',
  requires: { verified: true },
  gate: {
    list: publicAccess('the blog is public'),
    view: publicAccess('the blog is public'),
    create: role('author'),
    update: role('author'),
    delete: role('author'),
    publish: role('editor'),
  },
  scope: (actor) =>
    isUser(actor)
      ? rowScope.or(rowScope.eq('status', 'live'), rowScope.eq('authorId', actor.id))
      : rowScope.eq('status', 'live'),
  fields: { write: { status: role('editor') } },
});

export const notes = definePolicy<{ id: number; userId: string }>({
  name: 'notes',
  gate: {
    list: () => true,
    view: () => true,
    create: () => true,
    update: () => true,
    delete: () => true,
  },
  scope: owner('userId'),
});
```

- **`gate`** answers about the actor alone, for every action. A function is
  asked about signed-in users only, so `() => true` means "any user", never
  anonymous: `publicAccess(reason)` is the only rule that admits an anonymous
  actor. `role`, `tenantRole`, `systemOnly`, `signedBy`, `anyOf` and `allOf`
  build the rest; `systemOnly` and `signedBy` are the only rules about service
  actors. A rule allows by answering exactly `true`. A truthy value denies,
  and a throw is neither: the request is answered 503 and
  `policy.rule_failed` is reported to the operator.
- **`requires`** is checked before a rule: `verified` (email), `mfa`,
  `freshWithinMs` (how old the authentication may be) and `scopes`. A
  credential limited to scopes also needs `<policy>:<action>` or
  `<policy>:*`, so `name` is unique in an app. A `publicAccess` action admits
  without them, but as a member of the public: when they or the tenant rule do
  not hold for a signed-in caller, `scope`, `record` and `fields` are asked
  about an anonymous actor. A token limited to comments reads the public posts
  and never its owner's drafts.
- **`tenant`** is about `ctx.tenant`, the tenant on the context a policy
  decides from. With one, the actor must be a member of it; `'member'` also
  requires that there is one, `'none'` asks for no membership. A tenant-bound
  credential acts as its user only in its own tenant, and in an inactive
  tenant everyone is a member of the public. **No context the framework builds
  carries a tenant yet.** The [ambient tenant](/docs/tenancy#the-ambient-tenant)
  that `@jsails/tenancy` binds with `runWithTenant` scopes queries, and is not
  `ctx.tenant`. Until one does, a route's policy does not check membership by
  default, `tenant: 'member'` and `tenantRole` deny every user, and a
  tenant-bound credential is denied everywhere. Leave `requireMembership` on in `tenancyPlugin`, or
  check membership in the rule itself.
- **`scope`** is required: the rows the actor may reach, as a `rowScope`,
  `owner(column)`, `unscoped(reason)` or `'none'`.
- **`record`** adds a rule about one row already in scope, for an action that
  has one (`update: owner('authorId')`, or a function). Record rules need
  `examples`, an allowed and a denied one per action; run them in a test with
  `checkPolicyExamples(policy)` from `jsails/testing`. An example of a policy
  whose rules read `ctx.tenant` states one: `tenant: { id: 't1', role: 'owner' }`.
- **`fields`** names the rule an actor must pass to read or write a field; a
  field without one is open to whoever the gate admits.

A row scope is data, so it is decided twice. `compileRowScope(codecs, scope)`
from `@jsails/database` makes it a query's condition, and
`evaluateRowScope(scope, record)` decides it for one record in memory, which
is the answer that counts. Both follow SQL's three-valued logic: a comparison
with a null, missing or mistyped column is unknown, and unknown hides the row
even under `not`. The compiler refuses a scope the database could read
differently. `canonicalRowScope(scope)` is a key for it; it contains the
compared values, so do not log it.

`policyAccess(posts, 'list')` is a route's access, decided by the policy's
gate in the access chain. Two policies of one name fail assembly
(`surface.duplicate_policy`). Code that decides for itself calls
`decideGate`, then `decideScope`, `decideRecord` and `decideField`, each with
the action it is doing. A gate, record or field decision is `allow`, `deny`
with a reason, or `fault`, and only `allow` admits; a scope decision is the
rows, or `fault`. A list re-checks each row with `view`, so a credential that
lists more than the public rows needs the scope of both actions.

## Guarding your own routes

A plugin's route goes through the registrar, `routes.add`, so the access
chain decides it: it states its access and the credentials it reads, and the
chain runs the cross-site check whenever those include the session cookie.
There is no per-handler check to write, and no origin to configure:

```ts
import { definePlugin, publicAccess } from 'jsails/kernel';

export const contact = definePlugin({
  name: 'contact',
  setup({ routes }) {
    routes.add({
      methods: ['POST'],
      path: '/contact',
      access: publicAccess('contact form'),
      body: { kind: 'form', maxBytes: 64 * 1024 },
      handler: async (context) => {
        const form = await context.body.form();
        const message = form.get('message');
        if (typeof message !== 'string' || message === '') {
          return new Response(null, { status: 422 });
        }
        return new Response(null, { status: 303, headers: { location: '/thanks' } });
      },
    });
  },
});
```

A route a non-browser client or another site must reach (a webhook, an OAuth
callback a provider posts, a device-flow poll) declares `credentials: []`: it
reads no credential, so the cross-site check has nothing to protect there.
`safeEqualStrings(a, b)` from `jsails/plugin-sdk` is the constant-time string
comparison the framework uses for every secret, and an actor's
`credential.kind` says whether a header token authenticated it:

```ts
import { isUser, type Actor } from 'jsails';
import { safeEqualStrings } from 'jsails/plugin-sdk';

export function viaHeaderCredential(actor: Actor): boolean {
  return isUser(actor) && actor.credential.kind === 'token';
}

export function signatureMatches(expected: string, supplied: string): boolean {
  return safeEqualStrings(expected, supplied);
}
```

## Security headers

Every framework response gets three headers unless the response already set
them:

| Header                   | Value                             |
| ------------------------ | --------------------------------- |
| `X-Content-Type-Options` | `nosniff`                         |
| `X-Frame-Options`        | `SAMEORIGIN`                      |
| `Referrer-Policy`        | `strict-origin-when-cross-origin` |

The Netlify, Vercel, and Cloudflare Pages configs in
[Deployment](/docs/deploy#static-hosts) carry the same set for a static
export. GitHub Pages cannot set response headers, so a site there goes without them; a
`Content-Security-Policy` can still be carried in a `<meta http-equiv>` tag. Two headers are deliberately not defaults:

- **`Content-Security-Policy`** depends on each app's scripts and styles; a
  generic policy would break inline ones. Set your own.
- **`Strict-Transport-Security`** belongs at the TLS-terminating proxy, which
  knows whether HTTPS is really in front of the app.

A route (a filesystem route, or one a plugin registers through `routes.add`
or `routes.mount`) that sets one of these headers keeps its value; the
framework never overwrites an explicit header.

## Signed URLs

`HmacUrlSigner` (`jsails/routing`, also on the root `jsails` entry) makes links
that work without a session and cannot be altered: an email confirmation, a
time-limited download, an unsubscribe link.

```ts
import { HmacUrlSigner } from 'jsails/routing';

const signer = new HmacUrlSigner({ key: process.env.URL_SIGNING_KEY! });

// Sign a path and its params; the link expires in 15 minutes by default.
const link = signer.sign('/api/downloads/42', { user: '7' }, 60 * 60 * 1000);
// "/api/downloads/42?user=7&signature=...&expires=..."
```

```ts
// api/downloads/[id].ts
import { Respond } from 'jsails/api';
import type { RequestContext } from 'jsails';

export async function GET(_request: Request, context: RequestContext) {
  const verified = signer.verify(context.url.pathname + context.url.search);
  if (verified === null) return Respond.json({ error: 'invalid_link' }, { status: 403 });
  const userId = verified.params.user; // read params only from the verified value
  // ...
}
```

- The key must be at least 32 characters; a shorter one throws a
  `SignedUrlError` (`invalid_key`). Keep it in the environment or encrypted
  credentials, and rotate it to revoke every outstanding link.
- `sign(path, params?, expiresInMs?)` takes a path without `?` or `#` and
  string, number, or boolean params. `signature` and `expires` are reserved
  names. `expiresInMs` defaults to 15 minutes; `0` signs a link that never
  expires. Bad input throws `SignedUrlError` (`invalid_path`, `invalid_param`,
  `invalid_expiry`) rather than producing a link that could never verify.
- `verify(url)` returns a frozen `{ path, params }` when the signature is valid
  and unexpired, and `null` otherwise. It never throws. Pass it the path and
  query exactly as requested (`context.url.pathname + context.url.search`),
  not an absolute URL: the signature covers the path, not the host.
- A URL that repeats a query key is refused. Read parameters from
  `verified.params`, never by parsing the request URL again: those are the only
  values the signature covers, and extra query keys added to a link change the
  signature and fail verification.
- The signature covers the path, the params, and the expiry under a
  domain-separated HMAC-SHA256. It provides integrity, not secrecy: anyone who
  holds the link can read its params.

## Next steps

- [Forms and Uploads](/docs/forms) — reading and validating request bodies.
- [Authentication](/docs/auth) — sign-in, the authenticator, and API tokens.
- [Encryption](/docs/encryption) — encrypted attributes and credentials.
