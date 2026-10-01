---
title: Server Components
order: 9
section: Building
---

# Server Components

JSails' server-component system takes a Livewire-like approach to interactive UI. `jsails/server-components` provides this surface for JSails pages.
A server component is **stateless on the server**: its state travels to the
client inside a signed snapshot and back on every update, so the server keeps no
session-side UI store. The subpath is **server-only** — it imports `node:crypto`
and Preact — and it is mounted through an extension plugin.

## Defining a component

Define a component with `defineServerComponent` and its actions with
`defineAction`. A component's **id** is its path under `components/` without
the extension, each segment kebab-cased: `components/task-list.tsx` is
`task-list`, `components/admin/UserCard.tsx` is `admin/user-card`, and
`components/card/card.tsx` is `card/card`. A `.jsails` component kept as a
folder (`components/card/card.jsails`, see
[One file or a folder](/docs/view#one-file-or-a-folder)) is named by its
component path, `components/card.jsails`, so its id is `card`. The id is what the
runtime signs into every snapshot and download link and looks the component up
by. The build assigns it (`jsails build` lists every component in the
application manifest under its id), so a definition never names itself: one
that passes `name` is refused with `invalid_definition`. Two files with one id
(`components/task-list.tsx` and `components/taskList.tsx`) fail the build,
naming both.

```tsx
// components/task-list.tsx  (app-owned; server-only module)
import { z } from 'zod'; // third-party packages stay explicit imports
// `defineAction` and `defineServerComponent` are installed as globals.

const stateSchema = z
  .object({ title: z.string().max(120), tasks: z.array(z.string().min(1)).max(50) })
  .strict();

export const taskList = defineServerComponent<z.infer<typeof stateSchema>>({
  stateSchema,
  writableKeys: ['title'], // only the bound input is client-writable
  initialState: () => ({ title: '', tasks: [] }),
  authorize: (context) => context.actor.kind === 'user', // default-deny; exact true
  actions: {
    add: defineAction({
      input: z.object({}), // explicit args, separate from bound state
      run(state) {
        const parsed = z
          .object({ title: z.string().trim().min(1) })
          .safeParse({ title: state.title });
        if (!parsed.success) throw parsed.error; // mapped to a 422 field error
        state.tasks.push(parsed.data.title);
        state.title = '';
      },
    }),
  },
  render(state, { bind, submit, errors }) {
    return (
      <form {...submit('add')}>
        <input {...bind('title')} />
        {errors.title ? <p role="alert">{errors.title}</p> : null}
        <button type="submit">Add</button>
      </form>
    );
  },
  // Static export renders only this: no state, no signing, no actions.
  staticFallback: () => <p>The live task list is unavailable in the static export.</p>,
});
```

Components are persisted and validated against `stateSchema`, a Zod object forced
to `.strict()`. It is the single source of truth for stored state.

## The authoring surface: `defineComponent`

`defineServerComponent` is the lower-level primitive; most components are better
authored with `defineComponent`, the friendly surface that lowers onto it. It
takes the same options plus three authoring additions: `actions` split by
capability, `derived` view values, and a `style` contract.

```tsx
// components/task-list.tsx  (app-owned; server-only module)
import { z } from 'zod';

const stateSchema = z
  .object({ title: z.string().max(120), tasks: z.array(z.string().min(1)).max(50) })
  .strict();

const style = defineStyle({
  form: 'flex items-start gap-2',
  input: 'input input-bordered w-full',
  submit: 'btn btn-primary',
});

export const taskList = defineComponent<z.infer<typeof stateSchema>>({
  stateSchema,
  style,
  writableKeys: ['title'],
  initialState: () => ({ title: '', tasks: [] }),
  authorize: (context) => context.actor.kind === 'user',
  actions: {
    add: serverAction({
      input: z.object({}),
      run(state) {
        const title = state.title.trim();
        if (title === '') throw new z.ZodError([]);
        state.tasks.push(title);
        state.title = '';
      },
    }),
  },
  derived: {
    count: (state) => state.tasks.length, // never persisted, never writable
  },
  render(state, { bind, submit, derived }) {
    const count = derived('count') as number;
    return (
      <form class={style.slot('form')} {...submit('add')}>
        <input class={style.slot('input')} {...bind('title')} />
        <button class={style.slot('submit')} type="submit">
          Add ({count})
        </button>
      </form>
    );
  },
  staticFallback: () => <p>The live task list is unavailable in the static export.</p>,
});
```

The three artifacts — **model** (`stateSchema` + `actions` + `derived`), **view**
(`render`), and **style** (`defineStyle`) — may live in one file or be split
across several; both are first-class. A **client-safe vs server-only** seam is
mandatory only when a component carries server-only code (see below).

### `defineLiveComponent` — the schema-first form

`defineComponent<State>({ … })` needs its state type spelled out: inside one
options object, TypeScript checks `serverAction({ run(state) { … } })` before
it has inferred the state from `stateSchema`. `defineLiveComponent(stateSchema)(options)`
takes the schema first, so the state type is fixed
before the options are checked, and nothing needs a type argument: `run(state,
args)`, every `derived` function and `render` are typed from the schema, and
`render`'s tools know the component's own actions and derived values.

```tsx
// components/counter.tsx  (app-owned; server-only module)
import { z } from 'zod';

export const counter = defineLiveComponent(
  z.object({ count: z.number().int() }).strict(),
)({
  initialState: () => ({ count: 0 }),
  authorize: () => true, // a public demo; default-deny requires exactly true
  actions: {
    add: serverAction({
      input: z.object({ by: z.number().int() }),
      run(state, { by }) {
        state.count += by;
      },
    }),
  },
  derived: { double: (state) => state.count * 2 },
  render(state, { call, derived }) {
    const double = derived('double'); // number
    return (
      <p>
        {state.count} ({double}) <button {...call('add', { by: 1 })}>+1</button>
      </p>
    );
  },
  staticFallback: () => <p>The counter works when the site is served.</p>,
});
```

`call('ad')`, `call('add', { step: 1 })` and `derived('triple')` are type
errors. `ServerComponentRenderTools<State, Actions, Computed>` carries the
same typing for any definition that states its actions; its defaults accept
any action name and any JSON args, as an untyped definition always has. A
`.jsails` live component ([Components](/docs/components#live-components))
compiles to this form.

### `localAction` vs `serverAction` — the capability split

An action is one of two kinds, and the choice is enforced by the type system:

- `serverAction({ input?, authorize?, run(state, args, context) })` — round-trips
  through the signed snapshot, with the cross-site check, authorize, and schema validation. Its
  `run` may perform I/O and change any schema-valid field.
- `localAction({ input?, run(state, args) })` — **pure and client-runnable**: it
  receives no `context`, returns synchronously, and cannot itself perform a
  persisted write. Use it for immediate, client-only reactions.

Because `localAction` has no `context` and no async body, a persisted write is
unreachable from one — the boundary is expressed in the signature, not in a
convention. `defineComponent` lowers both kinds onto the runtime's action shape,
tagged with `kind: 'local' | 'server'`.

### `derived` view values

`derived` maps names to `(state, context)` functions that recompute a read-only
view value at render time. Expose them through `tools.derived(name)`; they are
never persisted and never client-writable. `derived` is the authoring alias for
the runtime's `computed` (the name avoids a collision with `@preact/signals`'
own `computed`).

### `defineStyle` — a named-slot style contract

Class strings belong in a style contract, not inline in the view. `defineStyle`
takes a flat map of slot name to class string and returns a frozen contract;
`render` dereferences `style.slot(name)` instead of threading raw class lists.
A name that is not a declared slot is rejected — the guard checks the
view↔style boundary, not the class strings themselves.

### Client-safe vs server-only

A component with no server actions is client-safe and may live in a single file.
When a component carries server-only code, you have two seams:

- **Split the file.** Put the server-only half in `task-list.server.ts` and
  import it behind the seam. The build asserts that no such module reaches the client bundle, naming the import
  chain when it does. This is the strongest guarantee: the module is refused
  outright.
- **Mark the whole file.** A file-level `'use server'` prologue makes the
  module server code in its entirety. Its client form is rebuilt from scratch:
  every top-level function (exported or not, block- or expression-bodied,
  including `export default` arrows and functions exported through
  `export { f as g }`) becomes a throwing stub under its original export name,
  and everything else — imports, constants, helpers' bodies, side effects — is
  dropped. A file-level module may export **only functions** (and types): an
  exported constant, object, class, or enum, or a re-export of another module,
  fails the build, because no stub can stand in for a value.

`jsails()` applies both to the client bundle of every app. The transform is
**fail-closed**: a `'use server'` directive
anywhere but the first statement of a module and an export it cannot stub both
fail the build rather than silently shipping server code. That includes a
**function-level** directive (`'use server'` as the first statement of one
function in an ordinary module): stubbing that one body would leave the
module's imports, constants, and helpers in the client bundle, so the build
stops and asks you to move the function into a `'use server'` module. The
default include list covers `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`,
`.mjs`, and `.cjs`, and the server-only rule matches `*.server.*` in every one
of those extensions. It skips `node_modules` and never parses a module that
does not contain the text `use server`.

**Source maps.** A bundler embeds each module's *original* text in a source
map's `sourcesContent`, so a published client map would carry the very bodies
the transform removed. A client build that emits source maps with embedded
sources after stripping any module therefore fails; set `build.sourcemap: false`
(the default) or `build.rolldownOptions.output.sourcemapExcludeSources: true`.

**What the directive does and does not do.** It lets server-only code live in a
single file and strips it from the client chunk — nothing more. It adds **no**
new way to submit an action and **no** new network surface: a client still
mutates state only through the signed-snapshot update endpoint
(`submit(action)`), and the throwing stub exists so a module is safe to _import_,
never so the function is _callable_. The browser never calls an action's `run`.

## `writableKeys` — what the client may edit

`writableKeys` names **only** the top-level fields a client update may set
(default: none; every entry must be a real top-level field). This restricts
_client_ edits only: actions run server-side and may change **any** schema-valid
field regardless of `writableKeys`. In `task-list`, the bound `title` input is
editable, while `tasks` is mutated only by the `add` action.

## `authorize` and action `input`

`authorize(context)` is **required** and default-deny — only an exact `true`
allows, and a truthy non-boolean denies (`403 forbidden`). A throw or a
rejection is a **fault**, not a denial: the request is answered
`503 unavailable` and the error is reported to the app's `onError` (as a
`component_authorize.component_failed` error whose `cause` is what the callback
threw), so a policy store outage is visible instead of reading as an access
refusal. An action may add its own `authorize(context, state, input)`; a throw
there is reported the same way, as `component_authorize.action_failed`.

An action's `input` is a Zod schema for a **separate args object**, parsed and
passed to `run(state, args, context)` — it is never derived from an assumed
`FormData` shape. `task-list` declares `input: z.object({})`, while the trimmed
title is validated from bound state inside `run`.

## Rendering with `bind`, `call`, `submit`

`render(state, tools)` receives three helpers that return attribute maps to
spread onto elements:

- `bind(name)` — two-way bind a state field to a control.
- `call(action, args?)` — a client action round-trip.
- `submit(action, args?)` — spread onto a `<form>`; submitting it dispatches
  the action. It pins `method="dialog"`, so the form cannot navigate before (or
  without) the client script: a dialog-method form outside a `<dialog>` submits
  nowhere. It also pins `data-turbo="false"`, so Turbo never claims it. The
  render checks the result: a bound form whose `method` is overridden after the
  spread, or that sets an `action`, fails the render (`invalid_definition`).
  So does a submitter with `formaction` or a non-dialog `formmethod` anywhere
  but inside an unbound form of the same render: such a submitter overrides
  whichever form owns it, and outside one (in a nested child, which may sit
  inside its parent's bound form) or with a `form` attribute (which names an
  id anywhere in the page) its owner could be a bound form. A root is checked
  with its nested children's HTML in place.
- `poll({ intervalMs, whenHidden?, whenOffline? })` — spread onto the root to
  re-render from the server on a timer (see [Polling](#polling)).
- `loadingTarget(selector?)` — while an update is in flight the client sets
  `data-jsails-loading` on the element the selector names inside the
  component, or, without a selector, on the element the attributes are spread
  on (a button that shows its own spinner).

`bind(name, options?)` takes how the client reads the control's value:
`debounceMs` delays the edit's sync, `trim` trims a text value, `number` reads
a text that is a finite number as that number (any other text stays text), and
`lazy` takes the value when the control commits it (`change`) instead of on
every `input`. Until then the typed text lives only in the control, and a
render the user did not trigger (a poll, a debounce flush, a refresh) keeps
it. They apply in the browser only; the server validates whatever arrives
against `stateSchema`.

The runtime owns serialization and transport; `render` returns Preact VNodes.

### Before the client loads

A server-rendered page is interactive before its script has run. The client
entry installs one capturing document listener for `click` and `submit` before
it awaits anything, so every component trigger (a bound form's submit, a
`call` or `sort` click) has its default prevented at once and waits, in a
bounded queue of 16, until the component bindings mount; then the held
triggers run in the order they happened. A trigger whose element left the page
meanwhile is dropped. The default of a component trigger is always prevented,
in the capture phase and also when its confirm is cancelled or its `.once` is
spent, so a JSails trigger never falls through to a navigation. The trigger
itself is dispatched when its event bubbles back to the document, after the
listeners on its element and form: one of those that stops propagation vetoes
it, which is how a form-level submit guard (such as the rich-text editor's,
which saves before it lets the submit through) holds a submit and resubmits
it. A trigger marked `.capture` is dispatched in the capture phase instead,
before any listener below can stop it.

### Widgets and `formdata`

A submit builds the form's `FormData` (`new FormData(form)`), which fires the
form's `formdata` event. A bound element that is not a native control (an
`input`, `select`, or `textarea`) is a widget host: on submit, the single string
entry its widget wrote under the host's `data-jsails-model` name joins the
update like a native control's value. The host may itself be an island, as an
editor is: its ownership is decided from its parent, so its own island marker
does not hide it, while a bound element inside another island or an ignored
subtree is never read. Native controls keep their typed reads, and a form entry
with no widget host behind it never becomes a state edit.

```tsx
// components/post-editor.tsx
import { z } from 'zod';

const stateSchema = z.object({ title: z.string().max(120), body: z.string() }).strict();

export const postEditor = defineServerComponent<z.infer<typeof stateSchema>>({
  stateSchema,
  writableKeys: ['title', 'body'],
  initialState: () => ({ title: '', body: '' }),
  authorize: (context) => context.actor.kind === 'user',
  actions: { save: defineAction({ input: z.object({}), run() {} }) },
  render(_state, { bind, submit }) {
    return (
      <form {...submit('save')}>
        <input {...bind('title')} />
        {/* The editor island writes the document on the form's `formdata` event. */}
        <div data-jsails-model="body" data-jsails-island="rich-text" />
        <button type="submit">Save</button>
      </form>
    );
  },
  staticFallback: () => <p>Editing is unavailable in the static export.</p>,
});
```

### Polling

```tsx
// components/build-status.tsx
import { z } from 'zod';

const stateSchema = z.object({ build: z.string().max(40) }).strict();

export const buildStatus = defineServerComponent<z.infer<typeof stateSchema>>({
  stateSchema,
  initialState: () => ({ build: 'main' }),
  authorize: () => true,
  actions: {},
  render(state, { poll }) {
    // Re-rendered from the server every 30 s while the tab is visible and online.
    return <section {...poll({ intervalMs: 30_000 })}>Watching {state.build}</section>;
  },
  staticFallback: () => <p>Build status is unavailable in the static export.</p>,
});
```

Each tick is a `$refresh` on the `refresh` lane, answered `unchanged` in a few
dozen bytes when nothing would change. The client:

- spreads every delay by up to 10% either way, so pages opened together never
  tick in step;
- pauses while the tab is hidden and while the browser is offline (the
  defaults; `whenHidden: 'continue'` and `whenOffline: 'continue'` keep it
  ticking), and on return refreshes at once when a tick came due meanwhile;
- after consecutive failures backs off exponentially (doubling from the
  interval, capped at 5 minutes), and waits at least the `Retry-After` a 429 or
  503 named; a success restores the interval.

`intervalMs` is a whole number of milliseconds from 250 to 86 400 000 (one
day): a browser timer longer than about 24.8 days fires at once, so a longer
interval would refresh back to back. The same marker drives a client island's
`$refresh` handler through `pollAttrs` (see [Client & Islands](/docs/client)).

The same markers work in a pure island: `useIslandDirectives` from `jsails/client`
resolves them to local handlers instead of server actions, so one markup serves
both a static export and a server-rendered app. See
[Client & Islands](/docs/client#the-toolset-one-authoring-model-for-islands-and-server-components)
for the full marker table.

## Lifecycle hooks

Optional hooks are awaited in order:

- `hydrate(state, context)` — after a snapshot is verified and before any client
  edit, for server-side rehydration.
- `updating(state, context)` — before client edits; may throw a value-free error
  to reject the update.
- `updated(state, context)` — after a successful update or action, before the
  re-render.
- `mount(context)` — once, on the first live server render.

Hooks receive the mutable server-side state and may mutate it in place. `mount`
is the exception: it receives only the context.

## Computed properties

`computed` maps names to `(state, context)` functions that derive a read-only
view value at render time (a Promise result is awaited). Expose them to `render`
through `tools.computed(name)` — memoized per render. Computed values are never
persisted and never client-writable, and a name that collides with a top-level
state field is rejected at definition time. `defineComponent` authors the same
thing under the `derived` key with `tools.derived(name)` (see above).

## Signed, stateless snapshots

An update verifies the snapshot **before** the component is looked up: an
HMAC-SHA256 signature, an expiry, a hashed subject binding, and a trusted origin.
The update endpoint accepts the session cookie, so the access chain has
already refused a request whose `Origin` is not the app's own (or that sends
no `Origin` and no `Sec-Fetch-Site: same-origin`), signed in or anonymous;
there is no CSRF token. The runtime then re-runs the component
`authorize` for the **current** request, applies client edits under
`writableKeys`, validates the strict state, runs at most one allowlisted action,
re-validates the whole state, and answers with the update protocol described
below. A `ZodError` thrown from `run` becomes a `422` with field errors and
repopulated values. A snapshot token (like an upload or download reference) has
exactly one accepted spelling: a re-encoded segment that decodes to the same
bytes is rejected, so the raw token string can serve as a cache, dedupe, or
audit key.

Component state is public. The token is integrity-protected but not encrypted, so anyone who holds it can read it. Never place credentials or secrets in component state. There is **no exactly-once processing, no replay prevention,
and no atomic DB rollback**: a valid token can be replayed until it expires and
every request reconstructs state from it, so a handler must make its own
persistence idempotent. This is a deliberately reduced feature set compared to a full Livewire-style library.

### Lifetime and key rotation

A snapshot has two lifetimes. `snapshotTtlMs` (default 1 hour) is sliding: each
update re-signs the token with a later expiry. `snapshotMaxAgeMs` (default 24
hours) is absolute: the token records when the component was mounted
(`issuedAt`), and no update can extend it past mount + max age, so a stolen
token cannot be kept alive by replaying refreshes. The token carries no update
counter. An update re-signs it only when the state changed, when more than half
of its sliding lifetime is spent (`ComponentSigner.renewalDue`), or when its
subject was tagged under a retired key; otherwise the reply hands back the
presented token byte for byte, so a component that polls for hours renews its
token about once per half TTL rather than on every poll.

Once the server rejects an expired snapshot, the browser client reloads the page
to mount a fresh one. A rejected snapshot that has not reached its expiry still
blocks the component, so a bad key cannot cause a reload loop.

To rotate the signing key, set the new key as `signingKey` (or
`JSAILS_COMPONENT_SECRET`) and move the old one to `previousSigningKeys`, or to
the comma-separated `JSAILS_COMPONENT_PREVIOUS_SECRETS`. A token signed with a
previous key still verifies, and its next update re-signs it with the current
key. Once `snapshotMaxAgeMs` has passed, no live token uses the old key and you
can remove it. Signing and subject binding use separate keys derived from the
secret for each purpose.

A download link is served only while the component it was minted for still
exists and its `authorize` still admits the request, so revoking access also
stops links handed out before. A factory upload store that resolves no storage
path for the request answers `503` instead of reading from a default store.

Previous keys also verify upload references (valid for 1 hour) and download
links (valid for 5 minutes) minted before the rotation. Such an upload keeps the
subject tag it was minted with, so `resolveUpload` still finds it for the same
subject, and `download(upload, …)` of that handle links to it.

Instances whose clocks disagree still accept each other's credentials:
`clockToleranceMs` (default 60 seconds) is allowed on every check, so a snapshot
whose `issuedAt` is up to that far in the future verifies, and a snapshot,
upload reference, or download link is still accepted up to that long past its
expiry.

A custom `ComponentSigner` implements `renewalDue(snapshot)` beside `sign`,
`verify`, and `subjectFor`: it returns `true` when a re-sign would extend the
verified token's expiry and is worth doing now. A custom `ComponentSigner` may
leave `issuedAt` out of the payload its `verify` returns (the field is optional on `SnapshotPayload`). The runtime then passes no
`issuedAt` to that signer's `sign` on the next update, so enforcing an absolute
lifetime is up to the signer. A signer that supports rotation can implement
`subjectsFor(id)`, which returns the subject tag under each accepted key,
current first. Without it, only `subjectFor` is checked.

### The update protocol

`POST /_jsails/components/update` speaks protocol version 2 (the types are
exported from `jsails/server-components`: `ComponentUpdateRequest` and the
`ComponentUpdateResponse` union). A request states what the client holds:

```json
{
  "v": 2,
  "sequence": 7,
  "snapshot": "<token>",
  "updates": { "title": "Groceries" },
  "action": { "name": "add", "args": {} },
  "have": {
    "render": "<render tag>",
    "slots": [{ "slot": "k:main", "component": "card" }]
  }
}
```

`have.render` is the render tag of the DOM the client shows, carried on the
root as `data-jsails-component-render`. It is an opaque hash over the
component id, the instance id, the canonical state, the root's markup with
every nested child left out, and the list of nested `(slot, component)` pairs.
`have.slots` lists the nested children directly inside the root (see below).

Every reply carries `kind` and echoes `sequence`:

| `kind` | Status | Meaning |
| --- | --- | --- |
| `unchanged` | 200 | The render would carry the client's tag, every nested child was kept, no client edit was applied, and the action raised no effect. Nothing is morphed. `snapshot` is present only when the token was re-signed. |
| `render` | 200 | `snapshot`, `html`, `render` (the new tag), and optional `effects`: `redirect`, `download`, and `refresh` (kept children to refresh). The client morphs the HTML, then applies the effects. |
| `invalid` | 422 | `errors`, and `html` and `render` for the re-render that keeps the submitted values. The token is unchanged. |
| `error` | 4xx/5xx | `error: { code, message }`, value-free. |
| `protocol_mismatch` | 400 | The request did not say `v: 2`; `v` is the version the server speaks. The browser client reloads the page once (guarded per minute in `sessionStorage`), then blocks. |

An idle poll is answered `unchanged` in a few dozen bytes, with no re-sign.
A refusal answered before the body is read cannot know the request's sequence
and carries `sequence: 0`, which no request uses.

### Client resilience

The browser controller limits each update request to `requestTimeoutMs`
(default 30 s). If an action fails with an unknown outcome (a network error, a
timeout, or a 502/503/504 from a proxy), it is never re-sent. The controller
rejects that action and the work queued behind it with a `retryable` error and
keeps the unsent edits, but the component stays usable. A 429 is a retryable
`rate_limited` refusal (the request was not applied), and a 429 or 503 carries
the wait its `Retry-After` named as `retryAfterMs`. Only an idempotent
`refresh` is retried automatically: twice, after 500 ms and then 1 s, or after
the `Retry-After` when that is longer (the runtime's own busy answers name
1 s). A named wait over 5 s would hold every interaction queued behind the
refresh, so that refresh fails with its `retryAfterMs` instead. A poll's
refresh is never retried this way: the poll loop owns its backoff and honours
the `Retry-After` itself. Any other unexpected response still blocks the
component, which then shows a fixed message.

## The transport endpoints and their lanes

The HTTP layer mounts four endpoints, but **only when an extension registered
a runtime**: `POST /_jsails/components/update`,
`POST /_jsails/components/upload-ticket`, `PUT /_jsails/components/upload`,
and `GET /_jsails/components/download`. Each is a route the runtime builds with
`componentRoute`, and only such a route can be mounted, so every request passes
the same boundary before any component code runs:

1. the access chain's cross-site check: an update, ticket or upload must send
   the app's exact `Origin` (or `Sec-Fetch-Site: same-origin` without one),
   or it is refused `403 access.cross_site` before the runtime sees it; an
   update, ticket or upload from a caller without a session is then charged to core's
   `anonymous-write` rate limit for its address (`429 rate_limited` past it;
   see [Rate limits](/docs/security#rate-limits));
2. the runtime is open;
3. the request is read under the lane's deadline;
4. the credential (a snapshot, an upload ticket, or a download link) verifies, and the origin
   signed into it is the trusted origin;
5. the component it names is registered (`404 unknown_component`);
6. it was minted for the current subject (the signed-in user and the
   credential they signed in with; anonymous for everyone else);
7. a download navigation's `Sec-Fetch-Site` is `same-origin` or `none`;
8. a concurrency slot is free (`503 unavailable` otherwise);
9. the component's `authorize` allows, against the page and route params the
   credential was minted on;
10. the handler runs.

Every request belongs to one **lane**: `update` (an action, a client edit, or
an upload ticket),
`refresh` (a `$refresh` poll, kept apart so polling components cannot starve
user actions), `upload`, and `download`. Each lane has its own limits, set
through the plugin's `limits` option:

| Lane | `maxConcurrent` | `maxConcurrentPerPrincipal` | `totalMs` | `idleMs` |
| --- | --- | --- | --- | --- |
| `update` | 64 | 4 | 30 s | 10 s |
| `refresh` | 64 | 4 | 15 s | 10 s |
| `upload` | 16 | 2 | 5 min | 30 s |
| `download` | 32 | 4 | 10 min | 30 s |

```js
import { serverComponentsPlugin } from 'jsails/server-components';

serverComponentsPlugin({ limits: { upload: { maxConcurrent: 4, totalMs: 60_000 } } });
```

A principal is the subject (the user actor's id and credential id), or for
an anonymous request the client's address bucket. A lowered `maxConcurrent` narrows the default per-principal cap
with it; an explicit per-principal cap above the lane total, an unknown lane or
field, and a value that is not a positive integer are refused when the plugin is
built, with a `component_limits.*` error (`ComponentLimitsErrors`) that names
the lane and field but never the value.

A request still running at `totalMs` is answered `503 timeout` and its
`context.signal` aborts. The lane's `totalMs` governs, not the app's
`server.handlerTimeoutMs`: each transport route's HTTP deadline is its lane's
`totalMs` (the longer of `update` and `refresh` for the update route) plus the
app's deadline, which bounds the actor and scopes resolved before the lane
runs (none when the app's is `0`). An upload's body transfer counts against
the lane's `totalMs` only. Its slot stays taken until the handler actually
finishes, so a handler that ignores the signal still counts against the lane.
A streamed download keeps its slot until the stream ends, is cancelled, goes
`idleMs` without progress, or reaches `totalMs`. A `429` or `503` answer
carries `retry-after: 1`. Every refusal is value-free: it never echoes the
token, the key, the state, or the error behind a fault.

## Static export

A static export cannot sign or update a component, so it renders the
component's **static form** instead, inside a wrapper that carries the
component-name attributes but **no** snapshot or live id:

- `staticFallback(context)` (in a `.jsails` component, `<template static>`)
  renders without state, without the signing key, and without actions.
- `staticRender: 'initial'` renders the component's own `render` over
  `initialState(context)` — the export shows what a first visit shows — with
  inert tools: `bind` gives the field's value without the model marker,
  `submit` gives a form that cannot navigate (`method="dialog"`), and every
  other tool returns no marker. Action names and args are still validated,
  and a bound form must stay inert exactly as in a served render (no
  `method` override, no `action`, no `formaction`/`formmethod` submitter
  that could land on it). It renders only when `authorize(context)` returns
  exactly `true` for the static context, whose actor is anonymous; otherwise the
  export fails with `component_static.initial_denied`. Neither the `mount`
  hook nor URL seeding runs. The two forms are exclusive.

A `renderNested` child of a static form renders its own static form, inline,
and the chain stops at the same depth as a served one.

A component with neither form fails closed: `component_static.missing_fallback`.
Any other failure of a static form — a throwing `authorize`, `initialState`,
`render` or `staticFallback`, a bound form that could navigate, a nested
chain past its depth — is `component_static.render_failed`, with the failure
as its cause. The page that renders the component fails the build as
`PageRenderError('invalid_route')` naming the route, with the refusal as its
cause — the page's error boundary does not render in its place, and nothing
is written.

## Registering with `serverComponentsPlugin`

Register components through the `serverComponentsPlugin` extension. Without a
`components` option, the plugin registers the components the application
manifest lists (`dist/manifest.js`, which `jsails build` writes, one entry per
file under `components/`), so an app never lists its components by hand. The manifest is
read from the app root, the app config's directory, not the working directory,
so `--config` pointing at a project from elsewhere finds its components, and
`jsails describe` lists them without setting the app up. An explicit
`components` map registers each definition under its key.
Each application builds its own registry; nothing is registered into shared
module state.

```js
// jsails.app.js  (app-owned; compiled ESM)
import { serverComponentsPlugin } from 'jsails/server-components';

export default {
  rootDir: '.',
  extensions: [
    // The key is not hardcoded: explicit signingKey / JSAILS_COMPONENT_SECRET,
    // or an ephemeral key only in development/test, else a live render fails.
    serverComponentsPlugin(),
  ],
};
```

An explicit `components` map (a plain object keyed by component id; arrays are
rejected) replaces the generated list, for out-of-tree or test wiring. The
registry is checked when it is built: a malformed id, a value that is not a
component, and two components under one id each fail with a
`component_registry.*` error instead of letting one component take over the
other's snapshots. For a runtime assembled by hand with
`createServerComponentsRuntime`,
`createComponentRegistry(await loadManifestComponents(await project.manifest()))`
builds the same registry from a manifest's components (or pass your own
`{ id, definition }` list); the runtime's `routes` hold the three transport
handlers.

Signing-key precedence is resolved **lazily**, only when a live render or update
signs or verifies: explicit `signingKey` → `JSAILS_COMPONENT_SECRET` → a fresh
random key **only** when `NODE_ENV` is exactly `development` or `test` →
otherwise a `ServerComponentError`. A standalone `jsails serve` outside those
modes must configure the key; the framework ships **no fake identity or auth
kit**. The starter's `task-list` is an explicitly public, **transient** demo
whose policy is `authorize: () => true`; replacing that with a real check on
`context.actor`
is the app's job.

## File uploads

Uploads are off until the plugin passes an `uploads` options object, and then
only a component that declares an `uploads` policy accepts a file, for one of
its `writableKeys`.

```tsx
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

import {
  defineAction,
  defineServerComponent,
  resolveUpload,
  uploadRefSchema,
} from 'jsails/server-components';
import { z } from 'zod';

const stateSchema = z.object({ avatar: uploadRefSchema().optional() }).strict();

export default defineServerComponent<z.infer<typeof stateSchema>>({
  stateSchema,
  writableKeys: ['avatar'],
  uploads: { maxBytes: 512 * 1024, contentTypes: ['image/png', 'image/jpeg'] },
  initialState: () => ({}),
  authorize: ({ actor }) => actor.kind === 'user',
  actions: {
    save: defineAction({
      input: z.object({}),
      async run(state, _input, context) {
        if (state.avatar === undefined) return;
        const upload = resolveUpload(state.avatar.__upload, 'avatar-form', context);
        const staged = await upload.open();
        // A staged upload is swept: an action that keeps one copies it.
        if (staged !== null) await pipeline(staged, createWriteStream(`avatars/${randomUUID()}`));
        await upload.delete();
        delete state.avatar;
      },
    }),
  },
  render(_state, { submit }) {
    return (
      <form {...submit('save')}>
        <input type="file" accept="image/png,image/jpeg" data-jsails-model="avatar" />
        <button type="submit">Save</button>
      </form>
    );
  },
});
```

```js
import { serverComponentsPlugin } from 'jsails/server-components';

serverComponentsPlugin({
  uploads: { maxBytes: 5 * 1024 * 1024, maxBytesPerSubject: 50 * 1024 * 1024 },
});
```

The client runtime uploads a file when it is chosen, in two requests:

1. **A ticket.** `POST /_jsails/components/upload-ticket` sends `{ snapshot,
   field, size, contentType }` as JSON, on the `update` lane. The boundary
   authorizes the snapshot; then the component's policy, the field, the size
   and the type are decided and `size` bytes are reserved against the caller's
   quota. The answer is `201 { ticket, expiresInMs }`: a signed token that
   admits one body of that type, at most that long, within 60 seconds.
2. **The body.** `PUT /_jsails/components/upload` sends the file's bytes with
   its `Content-Type` and the ticket in `X-JSails-Upload-Ticket`, on the
   `upload` lane. The ticket passes the same boundary as a snapshot, so origin,
   subject and `authorize` are checked again before a byte is read. The answer
   is `201 { reference }`, which the client puts in the field as
   `{ __upload: reference }`.

A proxy in front of the app has to pass that request header on; the header is at
most about 5.5 KiB, since a page's path and route params are part of a ticket.

What a refusal means:

| Status | Code | When |
| --- | --- | --- |
| 403 | `forbidden` | The component has no `uploads` policy, the field is not writable, `authorize` refuses, or the visitor is not signed in and the component is not opted in |
| 413 | `too_large` | The declared size, or the body, is over the cap |
| 413 | `quota_exceeded` | The caller's quota, or the one over all anonymous visitors, is used up |
| 415 | `unsupported_content_type` | The type is not accepted, or the body's is not the ticket's |
| 403 | `invalid_ticket` | The ticket is missing its signature, expired, or another subject's |
| 409 | `conflict` | The ticket was used before |
| 503 | `timeout` | The body stalled, trickled, or ran past the lane's `totalMs` |
| 503 | `unavailable` | No slot is free, or the store failed |

- **Size and type.** The component's `maxBytes` and `contentTypes` narrow the
  plugin's `maxBytes` (default 10 MiB) and its allowlist (raster images and
  PDF). A declared size or `Content-Length` over the cap is refused before the
  body is read, and a longer body is cut where the cap is reached. The type is
  the one the browser declares: check the bytes when it matters.
- **One body per ticket.** A second `PUT` under a ticket gets `409 conflict`,
  in any process that shares the storage, even when the first one's file has
  been deleted since. A body refused before it was read (a wrong type, a
  declared length over the cap) leaves the ticket usable.
- **Slow bodies are cut.** A body whose bytes stop for the lane's `idleMs`
  (default 30 s), that sustains less than `minBytesPerSecond` (default 1024)
  over any window of `idleMs`, or that is still running at `totalMs` (default
  5 min) is cut. Its slot and its reservation are given back.
- **Concurrency.** The `upload` lane admits `maxConcurrent` bodies (default 16)
  at once and `maxConcurrentPerPrincipal` (default 2) for one subject or
  address bucket; past either, `503 unavailable`, before the body is read and
  with the ticket still usable. The browser client runs two uploads at once over
  all the components of a page, and sends a body answered `unavailable` again
  under its ticket for about 40 s before the upload fails.
- **Quotas.** A subject holds at most `maxBytesPerSubject` (default 100 MiB)
  in `maxFilesPerSubject` files (default 100). Staged files, bodies being
  received and unused tickets all count; an unused ticket's bytes come back
  when it expires.
- **Anonymous uploads are refused unless both sides opt in.** The plugin sets a
  quota, and the component sets `anonymous: true`:

  ```js
  import { serverComponentsPlugin } from 'jsails/server-components';

  serverComponentsPlugin({
    uploads: {
      anonymous: {
        maxBytesPerClient: 5 * 1024 * 1024,
        maxFilesPerClient: 5,
        maxBytesTotal: 500 * 1024 * 1024,
      },
    },
  });
  ```

  Each client address (an IPv4 address or an IPv6 /64) has a quota of its own,
  so one visitor cannot use up another's, and `maxBytesTotal` bounds all of
  them together; a file counts as at least 4 KiB there. Behind a proxy this
  needs `server.trustedProxies`, or every visitor shares the proxy's address. A
  component that opts in without the plugin's quota fails the start with
  `component_uploads.anonymous_quota_missing`.
- **Retention.** A staged upload is deleted after `retentionMs` (default
  1 h 15 min, just past the reference lifetime), by a periodic sweep and when
  its owner uploads again. `retentionMs` cannot be set below the 1-hour
  reference lifetime (a `TypeError`), because the sweep would then delete files
  that valid references still name. An action that keeps a file must copy it
  to permanent storage before then.

In the browser an upload runs beside the component's actions: neither waits for
the other, and choosing another file for a field replaces the upload in
progress. The input carries `data-jsails-uploading` meanwhile. A **form's
submit waits** for the uploads of the file inputs in it, so its action has their
references, and is dropped when one fails; the input then shows why. An action
triggered with `call` does not wait. An upload that makes no progress for 45 s,
or takes 10 min, fails as a retryable `timeout`; set
`startClient({ uploadTimeouts: { idleMs, totalMs } })` for other limits.

Uploads are staged on disk under `storage/component-uploads`; processes that
share that directory share the quotas and the single use of a ticket.

## File downloads

Downloads are off until the plugin passes a `downloads` options object
(`{ ttlMs? }`, the link lifetime, default 5 minutes). An action then returns
`download(upload, { filename })` for an upload it resolved (or
`download(id, { filename, contentType })` for a file of the current subject, by
its id in the store), and the update response carries a signed link to `GET /_jsails/components/download`.
The link carries the same claims as the snapshot it was minted from (component,
subject, origin, page), so the download lane re-runs the component's
`authorize` against that page's route params: a link for one record cannot be
used once the policy no longer admits it. Because the link travels in a URL, its
signed claims are capped at 8 KiB; an action whose page path and route params
would exceed that fails (500, reported) instead of returning a link that could
never be served.

## Rendering from a page

Render a component from a page's `load` with `renderServerComponent(name,
context)` (a Preact VNode) or `renderServerComponentHtml(name, context)` (a raw
string).

```tsx
// pages/tasks.tsx  (app-owned page)
import type { RequestContext } from 'jsails';
import { renderServerComponent } from 'jsails/server-components';

export async function load(context: RequestContext) {
  return { taskList: await renderServerComponent('task-list', context) };
}
export default function Tasks({ taskList }: { taskList: unknown }) {
  return <main>{taskList}</main>;
}
```

`mountLive(definition, context)` renders a definition you hold, under its
registered name: `await mountLive(counter, context)` is
`await renderServerComponent('counter', context)` with the name taken from the
definition, and it is what a compiled `.jsails` page calls for a live tag.

## Live components in `.jsails`

A `.jsails` file under `components/` is a live component. `defineLive({ … })`
in `<script>` is its definition (every option but `name`, which comes from the
path, and `render`/`staticFallback`, which come from the template blocks);
`<script setup>` and `<template>` are its `render`, and `<template static>`
its static fallback. As a folder (`components/task-list/task-list.jsails`
with `task-list.ts`), the `defineLive` call is in `task-list.ts`; see
[One file or a folder](/docs/view#one-file-or-a-folder).

```html
<script lang="ts">
/** Demo task list: server state, two actions, and a static-export fallback. */
import { z } from 'zod';

defineLive({
  stateSchema: z
    .object({ title: z.string().max(120), tasks: z.array(z.string().min(1)).max(50) })
    .strict(),
  initialState: () => ({ title: '', tasks: [] }),
  writableKeys: ['title'],
  authorize: () => true,
  actions: {
    add: serverAction({
      input: z.object({}),
      run(state) {
        const { title } = z.object({ title: z.string().min(1) }).parse({ title: state.title });
        state.tasks.push(title);
        state.title = '';
      },
    }),
    remove: serverAction({
      input: z.object({ index: z.number().int().min(0) }),
      run(state, { index }) {
        state.tasks.splice(index, 1);
      },
    }),
  },
  derived: { count: (state) => state.tasks.length },
});
</script>

<template>
  <form @submit="add">
    <input js-model.trim="title" placeholder="New task" />
    <button js-loading>Add</button>
  </form>
  <p js-if="errors.title">{{ errors.title }}</p>
  <ul js-if="tasks.length > 0">
    <li js-for="(task, index) in tasks" :key="task">
      {{ task }}
      <button @click="remove({ index })" js-confirm="'Remove it?'">Remove</button>
    </li>
  </ul>
  <p js-else>No tasks yet.</p>
  <p>{{ count }} {{ count === 1 ? 'task' : 'tasks' }}</p>
</template>

<template static>
  <p>The task list works when the site is served.</p>
</template>
```

- **Names.** A free name in the template or `<script setup>` is a state field
  (`tasks`, `title`); `errors`, `values` and `context` are the render tools',
  and each key of `derived` is its value. `defineLive`'s argument is an object
  literal with static keys, and `derived` an object literal, because the
  compiler reads them. The static form names only `context`, imports and
  catalog names (`sfc.static_unbound`).
- **Actions.** `@click`, `@submit` (on a `<form>`) and `@intersect` name an
  action, alone or with one argument (`remove({ index })`); `.prevent`,
  `.once` and `.capture` are the modifiers. An action name the component does
  not declare is a TypeScript error at the attribute; so are wrong args.
- **Directives.** `js-model` (with `.trim`, `.number`, `.lazy`, on an
  `<input>`, `<select>` or `<textarea>`), `js-confirm`, `js-loading` (the
  element itself is the indicator), `js-poll`, `js-sort`, `js-ref` and
  `js-ignore` lower onto the render tools. `js-show` and `js-text` on a bare
  state field also carry the client marker, so a local edit updates them
  before the server answers (`js-show` toggles `hidden`).

A page, a layout or the not-found page renders a live component by its tag,
resolved from the catalog or imported in `<script>`: `<TaskList />`. Mounting
is async (authorize, initial state, a signed snapshot) and a page renders its
tree in one pass, so the compiler hoists each mount into the page function,
under the same `js-if`/`js-else-if` conditions the template puts around the
tag, and renders the result in the tag's place. Each condition runs once
before the template and once in it, so a condition around a live tag must not
have side effects; a component the template does not render is not mounted.
A live tag takes no attributes or children (`sfc.live_props_unsupported`),
cannot sit inside a `js-for`, a scoped slot or a `<slot>` fallback
(`sfc.live_tag_position`), and renders only in those three kinds
(`sfc.live_outside_page`).

## Nested components

`defineNestedComponent` / `renderNested` let a parent render independently
authorized, stateful children, each with its own signed snapshot and component
id. Child state is fully independent: every render and update
goes through the child's own `mount` → `sign` → `verify` lifecycle, with its
own `authorize` and `writableKeys`, and a parent snapshot never contains child
state. `MAX_NESTING_DEPTH` (8) bounds the depth of a chain of `renderNested`
calls. The depth follows the async render, so a component that renders itself,
directly or through other components, fails with a `too_deep`
`NestedComponentError` instead of recursing without end.
`NestedComponentError` is also raised when a component is not found, or when a
child's own signature or security check fails.

```tsx
async render(state, { context }) {
  const card = defineNestedComponent({ name: 'section', component: 'card', key: 'main' });
  return (
    <div>
      {await renderNested(card, context)}
      {await renderNested('task-list', context)}
    </div>
  );
}
```

### Child identity across a parent update

A parent never re-derives its children, and no child token travels with the
parent's request. Each child's wrapper carries its slot,
`data-jsails-nested-slot` (`k:<key>` for a child with a `key`, or
`p:<component>:<n>` for the n-th unkeyed child of that component in the
parent's render), its component id, `data-jsails-nested-component`, and an id
derived from the parent instance and the slot, so a morph pairs the old and
new wrapper of a slot exactly. The `(slot, component)` pair is the child's
identity.

On a parent update the client reports the children it holds in `have.slots`.
For each `renderNested` call:

- A child the client holds in that slot with the same component is **kept by
  reference** when its `authorize` returns exactly `true` for the current
  request. Nothing else of it runs: no `initialState`, `mount`, hooks, or
  render. Its wrapper carries a keep marker (`<template
  data-jsails-nested-keep>`) instead of HTML, and the client leaves the
  wrapper as it is, so the child keeps its DOM, its controller and token, its
  typed values, and its validation errors.
- Any other child (not held, held with another component, or under a key that
  changed) is mounted fresh.
- A child whose `authorize` returns anything but exactly `true` renders
  nothing (`renderNested` returns `null`), so a child the viewer may no longer
  see disappears from the parent. A throwing `authorize` is a fault.
- A held slot the render does not produce is ignored, and rendering one key
  twice in a render fails with a `duplicate_slot` `NestedComponentError`. A
  slot or a component id longer than `MAX_SLOT_LENGTH` (256 characters; a long
  `key`, for example) fails with `invalid_config`, because the client could
  not report it back.

A reply that mounted any child fresh is a `render`, never `unchanged`: the
fresh child is markup the client does not have. The client leaves a child out
of `have.slots` when its controller is blocked, so the parent's next update
replaces it. A child inside a client island or a `data-jsails-ignore` subtree
is never reported, so it is mounted again, and its parent re-rendered, on
every update of that parent; keep nested server components out of those
subtrees.

`have.slots` is held hints, never authority: the server trusts nothing about
a child from it beyond the pair, and a kept child is authorized like any
other. The JSON encoding of `have.slots` is capped at `MAX_HAVE_SLOTS_BYTES`
(32 KiB, room for about 700 typical entries); each slot and component id is at
most `MAX_SLOT_LENGTH` (256) characters. The client refuses to send an update
over the cap and blocks with `too_many_children`, and the server answers such
a request `400 too_many_children`. A 422 re-render keeps held children the
same way.

Give a child a `key` when its position can change between renders (a list
that reorders or filters), so it keeps its identity rather than its
neighbour's.

#### Refreshing children from a parent action

A kept child is not re-rendered, so a parent action that changed data a child
shows asks the client to refresh it. An action's `run` receives a
`ServerComponentActionContext`, the request context plus two calls:

```tsx
// One of a parent component's `actions`.
declare function archiveAll(listId: string): Promise<void>;

export const archive = defineAction<{ listId: string }>({
  async run(state, _input, context) {
    await archiveAll(state.listId);
    context.refreshChild('main'); // the child rendered with key 'main'
    context.refreshChildren(); // or every child this render keeps
  },
});
```

The reply's `effects.refresh` lists the named slots this render kept, in
render order (a child mounted by the same render is already fresh, and a name
that matches no kept child is dropped). The client refreshes each one through
the child's own controller and token.

After the parent's HTML is morphed in, the client reconciles the nested roots:
a kept child keeps its binding and client state, a new child is bound from its
markers, a removed one is disposed, and a child swapped for another instance
is rebound. A keep marker that still lands in the DOM (the child went away
while the request was in flight) makes the parent re-render once in full.
Nested islands whose name and props did not change keep their state across the
morph; only a changed island is torn down and re-hydrated.

## Form objects

`defineForm` wraps a Zod object schema and provides typed field access,
`fill` / `validate` / `reset` helpers, and `toState` / `fromState` JSON
round-trip methods compatible with the server-component snapshot protocol. A
`FormObject` is a plain object created inside a component action or lifecycle
hook; `FormDefinitionError` is raised for an invalid schema or for any option
other than `schema` and `initial`. `fromState(state)` replaces every value, so a
key the state omits is cleared rather than kept from before.

`fill(partial)` keeps only declared fields whose value passes that field's
schema, and stores the parsed value (so a `z.coerce` field stores the coerced
value). Undeclared keys, including `__proto__`, `constructor`, and
`prototype`, are dropped, as they are from `initial`. A declared value its
schema rejects is not stored: the field keeps its previous value, and
`validate()` reports a value-free error for it until a valid `fill`, `reset()`,
or `fromState()` replaces it. So `values()` and `toState()` never hold an
undeclared key or a rejected value, and a rejected fill never lets `validate()`
pass on the value it replaced.

```ts
const form = defineForm({ schema: z.object({ email: z.string().email() }) })();
form.fill({ email: 'not-an-email', extra: 1 });
form.toState(); // {} (the rejected email and the undeclared key are not kept)
form.validate(); // { ok: false, errors: { email: '...' } }
```

## Next steps

- [Client & Islands](/docs/client) — islands, Turbo navigation, and hydration in the browser.
- [Routing](/docs/routing) — pages, API routes, and layouts.
