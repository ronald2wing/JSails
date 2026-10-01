/**
 * Browser navigation runtime: Turbo Drive integration for islands.
 *
 * Turbo Drive owns all link interception and history — this module never
 * installs its own click handler, `history` manipulation, or router. It loads
 * `@hotwired/turbo` dynamically inside browser initialization (never at module
 * scope, so a Node/SSR import of this file does not crash on Turbo's top-level
 * `document`/`window` access), starts the shared Turbo session, and wires the
 * island manager (`islands.ts`) to Turbo's navigation lifecycle so islands are
 * hydrated once per element and torn down/restored before Turbo caches or swaps
 * the body.
 *
 * It also exposes two seams:
 *
 * - `morphComponent(target, html)` — renders a `<turbo-stream action="replace"
 *   method="morph">` message via `Turbo.renderStreamMessage` and awaits the
 *   actual morph (see {@link renderMorphAndAwait}), so the component binding
 *   layer can morph server-rendered content in place and know when it landed.
 *   A nested component wrapper the server kept by reference is left untouched
 *   by the morph (`turbo:before-morph-element`).
 * - `jsails:before-navigation` — a cancelable custom document event (plus an
 *   `onBeforeNavigation` callback) dispatched before a navigation commits, so a
 *   runtime can cancel stale in-flight actions.
 *
 * The component binding layer (`./bindings/`) is wired here: `startClient`
 * auto-enables it after navigation init, and the runtime disposes its
 * controllers before a Turbo navigation and rebinds them after a render/load.
 * Before it awaits anything (Turbo is a separate chunk), `start` installs the
 * eager trigger queue (`./trigger-queue.ts`), so a component click or submit
 * during startup is prevented and held, then replayed in order once the
 * bindings mount.
 */

import {
  createComponentBindings,
  keepsNestedWrapper,
  type ComponentBindings,
  type ComponentDocument,
} from './bindings/index.js';
import {
  createIslandRegistry,
  IslandManagerImpl,
  ISLAND_ATTRIBUTE,
  type IslandInput,
  type IslandManager,
  type IslandRegistry,
  type JsailsDocument,
  type JsailsEvent,
} from './islands.js';
import { type TurboStreamAction } from './streams.js';
import { createTriggerQueue, type TriggerQueue } from './trigger-queue.js';
import { JsailsError } from '../errors/jsails-error.js';

/** Custom document event dispatched before a navigation commits. */
export const JSAILS_BEFORE_NAVIGATION = 'jsails:before-navigation';

/** Generic text shown for a JSails-owned frame whose content is missing. */
export const FRAME_MISSING_MESSAGE = 'This content could not be loaded.';

/**
 * Native Turbo hover-prefetch passthrough marker. Turbo 8 enables hover
 * prefetch by default; setting this attribute to `"false"` on a link (or a
 * `<meta name="turbo-prefetch" content="false">` in the head) opts a link or
 * page out. JSails never reads or intercepts it — the constant is exported so
 * app templates can spell the attribute consistently.
 */
export const TURBO_PREFETCH_ATTRIBUTE = 'data-turbo-prefetch';

/**
 * Minimal structural view of the `@hotwired/turbo` module the runtime touches.
 * Declared locally (never imported) so no Turbo-native type leaks into the
 * public `.d.ts`.
 */
export interface TurboModule {
  start(): void;
  renderStreamMessage(message: string): void;
  /**
   * Turbo's own navigation helper, preserving the soft-navigation session.
   * Optional so minimal test doubles (and Turbo shims) need not implement it;
   * the caller guards with a `typeof visit === 'function'` check.
   */
  visit?(location: string): void;
}

/**
 * The slice of a Turbo `StreamElement` the runtime reads to match its own
 * stream message. `requestId` is the `request-id` attribute value.
 */
interface TurboStreamElement {
  readonly requestId: string | null;
}

/**
 * The `turbo:before-stream-render` event detail. `render` is Turbo's own
 * `StreamElement.renderElement`; wrapping it lets the runtime await the actual
 * morph instead of the (synchronous, enqueue-only) `renderStreamMessage`.
 */
interface TurboBeforeStreamRenderDetail {
  readonly newStream: TurboStreamElement;
  /** Wrapped in place to observe the morph; Turbo reads it back after dispatch. */
  render: (stream: TurboStreamElement) => Promise<void>;
}

/** The browser scope the runtime operates against. */
export interface BrowserScope {
  readonly document: JsailsDocument;
  /**
   * Builds a cancelable custom event. The default scope uses the real
   * `CustomEvent` constructor; tests inject a structural double.
   */
  readonly createEvent: (
    type: string,
    detail?: unknown,
    options?: { cancelable?: boolean },
  ) => JsailsEvent;
}

/**
 * Default mapping from Turbo's navigation lifecycle events to the `jsails:*`
 * namespace the adapter re-dispatches. Every forwarded event carries the
 * original Turbo `detail` and is non-cancelable: the adapter observes the
 * lifecycle, it does not control it — canceling a Turbo action still goes
 * through Turbo's own (cancelable) event. The stream/morph events are
 * deliberately absent, since those belong to the runtime's morph mechanism
 * rather than the navigation lifecycle.
 */
export const TURBO_TO_JSAILS_EVENT_MAP: Readonly<Record<string, string>> = Object.freeze({
  'turbo:click': 'jsails:click',
  'turbo:before-visit': 'jsails:before-visit',
  'turbo:visit': 'jsails:visit',
  'turbo:before-cache': 'jsails:before-cache',
  'turbo:before-render': 'jsails:before-render',
  'turbo:before-frame-render': 'jsails:before-frame-render',
  'turbo:render': 'jsails:render',
  'turbo:load': 'jsails:load',
  'turbo:frame-load': 'jsails:frame-load',
  'turbo:frame-render': 'jsails:frame-render',
  'turbo:frame-missing': 'jsails:frame-missing',
  'turbo:before-fetch-request': 'jsails:before-fetch-request',
  'turbo:before-fetch-response': 'jsails:before-fetch-response',
  'turbo:fetch-request-error': 'jsails:fetch-request-error',
  'turbo:submit-start': 'jsails:submit-start',
  'turbo:submit-end': 'jsails:submit-end',
  'turbo:before-prefetch': 'jsails:before-prefetch',
  'turbo:reload': 'jsails:reload',
});

/** A bridge that forwards Turbo lifecycle events into the `jsails:*` namespace. */
export interface TurboEventAdapter {
  /** Remove every listener the adapter installed. Idempotent. */
  dispose(): void;
}

/**
 * Bridge Turbo's lifecycle events into the `jsails:*` namespace on
 * `scope.document`. Each mapped Turbo event is re-dispatched as its `jsails:*`
 * counterpart carrying the same `detail`, non-cancelable. The returned handle's
 * `dispose()` removes every installed listener; calling it twice is a no-op.
 */
export class TurboEventAdapterImpl implements TurboEventAdapter {
  #listeners: Array<[string, (event: JsailsEvent) => void]>;
  #scope: BrowserScope;

  constructor(
    scope: BrowserScope,
    eventMap: Readonly<Record<string, string>> = TURBO_TO_JSAILS_EVENT_MAP,
  ) {
    this.#scope = scope;
    this.#listeners = [];
    for (const [turboType, jsailsType] of Object.entries(eventMap)) {
      const handler = (event: JsailsEvent): void => {
        scope.document.dispatchEvent(
          scope.createEvent(jsailsType, event.detail, { cancelable: false }),
        );
      };
      scope.document.addEventListener(turboType, handler);
      this.#listeners.push([turboType, handler]);
    }
  }

  dispose(): void {
    for (const [type, handler] of this.#listeners) {
      this.#scope.document.removeEventListener(type, handler);
    }
    this.#listeners.length = 0;
  }
}

/** Stable machine codes carried by {@link ClientEnvironmentError}. */
export type ClientEnvironmentErrorCode = 'unavailable';

/** Raised when `startClient` runs without a browser document/event runtime. */
export class ClientEnvironmentError extends JsailsError {
  readonly code: ClientEnvironmentErrorCode = 'unavailable';
}

/** Detail carried by the `jsails:before-navigation` hook. */
export interface BeforeNavigationDetail {
  /** Destination URL, when known from the preceding `turbo:visit`. */
  readonly url?: string;
  /** Visit action (`advance`/`replace`/`restore`), when known. */
  readonly action?: string;
  /** Turbo render method: `replace` or `morph`. */
  readonly renderMethod?: string;
  /** Whether this render is a cached preview restore. */
  readonly isPreview?: boolean;
}

/** Options for {@link morphComponent}. */
export interface MorphComponentOptions {
  /**
   * Turbo stream action. `replace` and `update` carry `method="morph"` so
   * Turbo morphs the element in place; the structural actions (`append`,
   * `prepend`, `remove`, `before`, `after`, `refresh`) are plain Turbo
   * Streams with no `method` attribute. Defaults to `replace`.
   */
  readonly action?: TurboStreamAction;
  /**
   * Bound on how long to wait for the morph to actually render before
   * rejecting. Defaults to {@link MORPH_RENDER_TIMEOUT_MS}.
   */
  readonly timeoutMs?: number;
}

/** Public options for {@link startClient}. */
export interface StartClientOptions {
  /**
   * Declarative island registration, merged with `registerIsland` calls: a
   * name -> component map, or a list of defined islands (`defineIsland`, every
   * compiled `.jsails` island) registered under their own ids.
   */
  readonly islands?: IslandInput;
  /** Optional lifecycle hook, in addition to the custom document event. */
  readonly onBeforeNavigation?: (detail: BeforeNavigationDetail) => void;
  /** Called instead of `console.warn` for non-fatal hydration failures. */
  readonly onError?: (error: unknown) => void;
  /**
   * Trusted http(s) origin bound into each component controller. Defaults to
   * the browser's `location.origin`; supply it explicitly behind a proxy.
   */
  readonly componentOrigin?: string;
  /** Fetch implementation forwarded to each component controller. */
  readonly componentFetch?: Parameters<typeof createComponentBindings>[0]['fetch'];
  /** How long a component's file upload may take: `idleMs` without progress, `totalMs` in all. */
  readonly uploadTimeouts?: Parameters<typeof createComponentBindings>[0]['uploadTimeouts'];
  /** Disable automatic component binding. Defaults to enabled. */
  readonly components?: boolean;
}

/** Internal options for the injectable runtime seam. */
interface ClientRuntimeOptions extends StartClientOptions {
  readonly scope: BrowserScope;
  /** Turbo loader; defaults to a real dynamic import of `@hotwired/turbo`. */
  readonly loadTurbo?: () => Promise<TurboModule> | TurboModule;
}

/** An assembled browser runtime: idempotent start, morphing, and teardown. */
interface ClientRuntime {
  readonly started: boolean;
  /** The component binding manager, or `null` when bindings are disabled. */
  readonly bindings: ComponentBindings | null;
  start(): Promise<void>;
  morphComponent(target: string, html: string, options?: MorphComponentOptions): Promise<void>;
  close(): void;
}

/**
 * Memoize an async loader. Concurrent callers share one in-flight promise; a
 * fulfilled load stays cached, while a rejected one drops the cache so the next
 * call retries. The rejection itself is never wrapped or replaced — every
 * caller awaiting the failed attempt sees the original error.
 *
 * Exported for the internal test seam only; deliberately absent from the client
 * barrel (`src/client/index.ts`).
 */
export function createCachedLoader<T>(load: () => Promise<T> | T): () => Promise<T> {
  let cached: Promise<T> | null = null;
  return () => {
    if (cached !== null) {
      return cached;
    }
    let pending: Promise<T>;
    try {
      // Normalize a synchronous loader; a sync throw becomes a rejection.
      pending = Promise.resolve(load());
    } catch (error) {
      pending = Promise.reject(error);
    }
    cached = pending;
    // Observe the rejection so dropping the cache never surfaces as an
    // unhandled rejection; `pending` still rejects to the callers.
    pending.catch(() => {
      if (cached === pending) {
        cached = null;
      }
    });
    return pending;
  };
}

/** Load the real Turbo module once; a failed attempt leaves the cache empty. */
const loadTurboOnce = createCachedLoader<TurboModule>(() => import('@hotwired/turbo'));
function defaultLoadTurbo(): Promise<TurboModule> {
  return loadTurboOnce();
}

function defaultScope(): BrowserScope {
  const g = globalThis as {
    document?: JsailsDocument;
    CustomEvent?: new <T>(type: string, init?: { detail?: T; cancelable?: boolean }) => JsailsEvent;
  };
  const document = g.document;
  if (document === undefined) {
    throw new ClientEnvironmentError(
      'startClient requires a browser document; call it from client code',
    );
  }
  const CustomEvent = g.CustomEvent;
  return {
    document,
    createEvent(type, detail, options) {
      if (typeof CustomEvent !== 'function') {
        throw new ClientEnvironmentError('CustomEvent constructor is unavailable');
      }
      return new CustomEvent(type, {
        detail,
        cancelable: options?.cancelable ?? true,
      });
    },
  };
}

/** Build a Turbo `<turbo-stream>` message for a target and HTML string. */
function buildMorphMessage(
  target: string,
  html: string,
  action: TurboStreamAction,
  requestId: string,
): string {
  if (typeof target !== 'string' || target.trim() === '' || /[\s"<>]/.test(target)) {
    throw new TypeError('morph target must be a non-empty element id without whitespace or quotes');
  }
  if (action !== 'remove' && action !== 'refresh' && typeof html !== 'string') {
    throw new TypeError('morph html must be a string');
  }
  const isMorph = action === 'replace' || action === 'update';
  const methodAttr = isMorph ? ` method="morph"` : '';
  if (action === 'remove' || action === 'refresh') {
    return `<turbo-stream action="${action}" target="${target}" request-id="${requestId}"></turbo-stream>`;
  }
  return (
    `<turbo-stream action="${action}" target="${target}"${methodAttr} ` +
    `request-id="${requestId}">` +
    `<template>${html}</template></turbo-stream>`
  );
}

/** Default bound on how long to wait for a morph stream to actually render. */
export const MORPH_RENDER_TIMEOUT_MS = 10_000;

/** Monotonic id source for owned morph stream messages. */
let morphRequestCounter = 0;

function nextMorphRequestId(): string {
  morphRequestCounter += 1;
  return `jsails-morph-${morphRequestCounter}`;
}

/** One morph render: where to apply it, what to apply, and how long to wait. */
interface MorphRenderRequest {
  readonly doc: JsailsDocument;
  readonly turbo: TurboModule;
  readonly target: string;
  readonly html: string;
  readonly action: TurboStreamAction;
  readonly timeoutMs: number;
}

/**
 * Render a morph stream message and await the actual DOM morph.
 *
 * `Turbo.renderStreamMessage` is synchronous and only enqueues the stream
 * element; the morph itself runs later in the element's `connectedCallback`.
 * Turbo dispatches a cancelable `turbo:before-stream-render` event whose
 * `detail.render` performs the morph, so this installs a one-shot listener,
 * matches the stream by its owned `request-id`, wraps `detail.render`, and
 * resolves when that promise settles. A bounded timeout and a `finally`
 * cleanup guarantee the listener is removed and the promise always settles.
 */
async function renderMorphAndAwait(request: MorphRenderRequest): Promise<void> {
  const { doc, turbo, target, html, action, timeoutMs } = request;
  const requestId = nextMorphRequestId();
  const message = buildMorphMessage(target, html, action, requestId);

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      doc.removeEventListener('turbo:before-stream-render', onBeforeStreamRender);
    };

    const settle = (error?: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    };

    const onBeforeStreamRender = (event: JsailsEvent): void => {
      const detail = event.detail as TurboBeforeStreamRenderDetail | undefined;
      if (detail === undefined || detail.newStream.requestId !== requestId) {
        return;
      }
      // Take ownership of this stream's render so the morph is awaited rather
      // than fire-and-forget. Turbo's own listener still runs; this wrapper
      // only observes the returned promise.
      const originalRender = detail.render;
      detail.render = (stream) => {
        const rendered = originalRender(stream);
        Promise.resolve(rendered).then(
          () => settle(),
          (error: unknown) => settle(error),
        );
        return rendered;
      };
    };

    doc.addEventListener('turbo:before-stream-render', onBeforeStreamRender);
    timer = setTimeout(() => {
      settle(new Error('timed out waiting for the morph stream to render'));
    }, timeoutMs);

    try {
      turbo.renderStreamMessage(message);
    } catch (error) {
      settle(error);
    }
  });
}

/** Resolve the browser origin for component controllers, or `null`. */
function defaultComponentOrigin(): string | null {
  const location = (globalThis as { location?: { origin?: string } }).location;
  const origin = location?.origin;
  return typeof origin === 'string' && origin !== '' ? origin : null;
}

/** Assemble a runtime over an injected scope and (optional) Turbo loader. */
export class ClientRuntimeImpl implements ClientRuntime {
  #scope: BrowserScope;
  #loadTurbo: () => Promise<TurboModule> | TurboModule;
  #registry: IslandRegistry;
  #manager: IslandManager;
  #onBeforeNavigation: ((detail: BeforeNavigationDetail) => void) | undefined;
  #onError: ((error: unknown) => void) | undefined;
  #componentOrigin: string | undefined;
  #componentFetch: Parameters<typeof createComponentBindings>[0]['fetch'];
  #uploadTimeouts: Parameters<typeof createComponentBindings>[0]['uploadTimeouts'];
  #componentsEnabled: boolean;

  #started = false;
  #closed = false;
  #wired = false;
  #turbo: TurboModule | null = null;
  #listeners: Array<[string, (event: JsailsEvent) => void]> = [];
  #turboEventAdapter: TurboEventAdapter | null = null;
  #lastVisit: { url?: string; action?: string } = {};

  // The binding manager is created lazily on `start` so a Node import never
  // touches `location`, and only when the caller left bindings enabled and an
  // origin is resolvable.
  #bindings: ComponentBindings | null = null;
  // The eager trigger queue, installed at the start of `start` under the same
  // conditions as the bindings, which open it once they mount.
  #triggers: TriggerQueue | null = null;

  constructor(options: ClientRuntimeOptions) {
    const {
      scope,
      loadTurbo = defaultLoadTurbo,
      islands,
      onBeforeNavigation,
      onError,
      componentOrigin,
      componentFetch,
      uploadTimeouts,
      components = true,
    } = options;

    this.#scope = scope;
    this.#loadTurbo = loadTurbo;
    this.#onBeforeNavigation = onBeforeNavigation;
    this.#onError = onError;
    this.#componentOrigin = componentOrigin;
    this.#componentFetch = componentFetch;
    this.#uploadTimeouts = uploadTimeouts;
    this.#componentsEnabled = components;

    this.#registry = createIslandRegistry(islands);
    this.#manager = new IslandManagerImpl({
      document: scope.document,
      registry: this.#registry,
      // Only forward a reporter when the caller supplied one; otherwise leave it
      // undefined so the manager's default `console.warn` reporting applies.
      onError:
        onError === undefined
          ? undefined
          : (error: unknown) => {
              onError(error);
            },
    });

    this.#wireListeners();
  }

  /** The origin component controllers bind to, or `null` when bindings stay off. */
  #bindingOrigin(): string | null {
    if (!this.#componentsEnabled) {
      return null;
    }
    return this.#componentOrigin ?? defaultComponentOrigin();
  }

  /** Install the eager trigger queue when component bindings will run. */
  #installTriggers(): void {
    if (this.#triggers !== null || this.#bindingOrigin() === null) {
      return;
    }
    this.#triggers = createTriggerQueue(this.#scope.document);
  }

  #ensureBindings(): ComponentBindings | null {
    if (this.#bindings !== null) {
      return this.#bindings;
    }
    const origin = this.#bindingOrigin();
    if (origin === null) {
      return null;
    }
    this.#bindings = createComponentBindings({
      document: this.#scope.document as ComponentDocument,
      ...(this.#triggers === null ? {} : { triggers: this.#triggers }),
      morph: (target, html) => this.morphComponent(target, html),
      islands: this.#manager,
      origin,
      // Navigate via Turbo.visit when available, preserving the soft-navigation
      // session (no full page load). Falls back to location.assign when Turbo
      // hasn't loaded yet (shouldn't happen — bindings are created after start).
      navigate: (url) => {
        if (this.#turbo !== null && typeof this.#turbo.visit === 'function') {
          this.#turbo.visit(url);
        } else {
          const loc = (globalThis as { location?: { assign?: (url: string) => void } }).location;
          if (typeof loc?.assign === 'function') {
            loc.assign(url);
          }
        }
      },
      ...(this.#componentFetch === undefined ? {} : { fetch: this.#componentFetch }),
      ...(this.#uploadTimeouts === undefined ? {} : { uploadTimeouts: this.#uploadTimeouts }),
      ...(this.#onError === undefined ? {} : { onError: (error) => this.#onError!(error) }),
    });
    return this.#bindings;
  }

  #on(type: string, handler: (event: JsailsEvent) => void): void {
    this.#scope.document.addEventListener(type, handler);
    this.#listeners.push([type, handler]);
  }

  #notifyBeforeNavigation(detail: BeforeNavigationDetail): void {
    this.#onBeforeNavigation?.(detail);
    this.#scope.document.dispatchEvent(
      this.#scope.createEvent(JSAILS_BEFORE_NAVIGATION, detail, { cancelable: true }),
    );
  }

  /** Refresh the island and component sets: drop removed, then bind new markup. */
  #refresh(): void {
    this.#manager.collectRemoved();
    this.#manager.mountAll();
    this.#bindings?.collectRemoved();
    this.#bindings?.mountAll();
  }

  #refreshFrame(event: JsailsEvent): void {
    const frame = event.target;
    if (frame !== null) {
      this.#manager.mountWithin(frame);
    }
  }

  /**
   * Intercept a missing frame that JSails owns: mark the event handled (so
   * Turbo does not throw its uncaught `TurboFrameMissingError`) and show a
   * generic message. The raw server response is never read into the DOM.
   */
  #handleFrameMissing(event: JsailsEvent): void {
    const frame = event.target;
    if (frame === null || !frame.hasAttribute(ISLAND_ATTRIBUTE)) {
      return;
    }
    event.preventDefault();
    frame.textContent = FRAME_MISSING_MESSAGE;
  }

  /**
   * Register the Turbo lifecycle wiring exactly once. Done eagerly at
   * construction (existing consumers inspect the wiring without starting) and
   * re-done by `start` after a failed attempt has torn the listeners down.
   */
  #wireListeners(): void {
    if (this.#wired) {
      return;
    }
    this.#wired = true;

    this.#on('turbo:before-cache', () => {
      // Abort in-flight component work before Turbo snapshots the DOM, so a
      // cached page never carries a controller whose request is still pending.
      this.#bindings?.disposeAll();
      this.#manager.unmountNonPermanent();
    });

    this.#on('turbo:visit', (event) => {
      const detail = event.detail as { url?: string; action?: string } | undefined;
      this.#lastVisit = { url: detail?.url, action: detail?.action };
    });

    this.#on('turbo:before-render', (event) => {
      // Idempotent safety net: covers paths where `turbo:before-cache` did not
      // run (e.g. a page-refresh morph), so no non-permanent root stays mounted
      // and no component request stays in flight across a render Turbo owns.
      this.#bindings?.disposeAll();
      this.#manager.unmountNonPermanent();
      const detail = event.detail as { renderMethod?: string; isPreview?: boolean } | undefined;
      this.#notifyBeforeNavigation({
        url: this.#lastVisit.url,
        action: this.#lastVisit.action,
        renderMethod: detail?.renderMethod,
        isPreview: detail?.isPreview,
      });
    });

    this.#on('turbo:render', () => {
      this.#refresh();
    });

    this.#on('turbo:load', () => {
      this.#refresh();
    });

    this.#on('turbo:frame-load', (event) => this.#refreshFrame(event));

    this.#on('turbo:frame-render', (event) => this.#refreshFrame(event));

    this.#on('turbo:frame-missing', (event) => this.#handleFrameMissing(event));

    // A nested server component the parent's update kept by reference arrives
    // as its wrapper holding a keep marker; the morph must leave the wrapper
    // (the child's DOM, controller, and typed values) exactly as it is.
    this.#on('turbo:before-morph-element', (event) => {
      const detail = event.detail as { currentElement?: unknown; newElement?: unknown } | undefined;
      if (keepsNestedWrapper(detail?.currentElement, detail?.newElement)) {
        event.preventDefault();
      }
    });

    // Forward the full Turbo lifecycle into the `jsails:*` namespace last, so
    // the runtime's own handlers remain the first listener on any shared event.
    this.#turboEventAdapter = new TurboEventAdapterImpl(this.#scope);
  }

  /**
   * Tear down everything a (possibly partially constructed) runtime owns:
   * dispose live component controllers, unmount islands hydrated before the
   * failure, remove every document listener, and drop the Turbo reference. It
   * clears `started` so a failed `start` can be retried on the same runtime;
   * `close` calls it after marking the runtime permanently closed.
   */
  #teardown(): void {
    this.#bindings?.disposeAll();
    this.#bindings = null;
    this.#triggers?.dispose();
    this.#triggers = null;
    this.#turboEventAdapter?.dispose();
    this.#turboEventAdapter = null;
    this.#manager.unmountNonPermanent();
    for (const [type, handler] of this.#listeners) {
      this.#scope.document.removeEventListener(type, handler);
    }
    this.#listeners.length = 0;
    this.#wired = false;
    this.#turbo = null;
    this.#started = false;
  }

  get started(): boolean {
    return this.#started;
  }

  get bindings(): ComponentBindings | null {
    return this.#bindings;
  }

  async start(): Promise<void> {
    if (this.#started || this.#closed) {
      return;
    }
    this.#started = true;
    // Re-arm the lifecycle wiring if a previous failed attempt tore it down.
    this.#wireListeners();
    // Synchronously, before the first await: a trigger fired while Turbo loads
    // is held for the bindings instead of reaching the browser default.
    this.#installTriggers();
    try {
      this.#turbo = await this.#loadTurbo();
      this.#turbo.start();
      // Initial hydration: also serves a plain static page with no Turbo
      // navigation (the same public API hydrates initial island markup).
      this.#manager.mountAll();
      // Bindings are enabled after navigation init, so the delegated handlers
      // and the initial component roots are live before the first interaction.
      this.#ensureBindings()?.mountAll();
    } catch (error) {
      // A failed startup must not leak listeners, island roots, or component
      // controllers, and must leave the runtime retryable. Preserve the
      // original error (never wrap it) and never assume a global Turbo
      // engine can be uninstalled.
      this.#teardown();
      throw error;
    }
  }

  async morphComponent(
    target: string,
    html: string,
    options: MorphComponentOptions = {},
  ): Promise<void> {
    const action = options.action ?? 'replace';
    const timeoutMs = options.timeoutMs ?? MORPH_RENDER_TIMEOUT_MS;
    const active = this.#turbo ?? (await this.#loadTurbo());
    await renderMorphAndAwait({
      doc: this.#scope.document,
      turbo: active,
      target,
      html,
      action,
      timeoutMs,
    });
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#teardown();
  }
}

let startPromise: Promise<void> | null = null;

/**
 * Start the browser runtime: dynamically load Turbo, start the shared session,
 * register any `islands`, hydrate the initial island markup, and auto-enable
 * the component bindings (unless `components: false`).
 *
 * Idempotent: repeated calls (sequential or concurrent) resolve the same
 * startup, and a second call after a successful start is a no-op. A failed
 * start clears the guard so a corrected call can retry.
 */
export function startClient(options: StartClientOptions = {}): Promise<void> {
  if (startPromise !== null) {
    return startPromise;
  }
  startPromise = (async () => {
    const runtime = new ClientRuntimeImpl({ ...options, scope: defaultScope() });
    await runtime.start();
  })().catch((error: unknown) => {
    startPromise = null;
    throw error;
  });
  return startPromise;
}

/**
 * Morph server-rendered content into `target` in place, via a Turbo stream
 * message, and resolve once the morph has actually rendered. See
 * {@link MorphComponentOptions} for `update` vs `replace` semantics.
 */
export async function morphComponent(
  target: string,
  html: string,
  options: MorphComponentOptions = {},
): Promise<void> {
  const action = options.action ?? 'replace';
  const timeoutMs = options.timeoutMs ?? MORPH_RENDER_TIMEOUT_MS;
  const turbo = await defaultLoadTurbo();
  const scope = defaultScope();
  await renderMorphAndAwait({ doc: scope.document, turbo, target, html, action, timeoutMs });
}
