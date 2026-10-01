/**
 * Server component runtime assembly: the transport half of the stateful
 * component story.
 *
 * `createServerComponentsRuntime({ components, signer, ... })` validates its
 * options once (the component registry, the signers, the frozen
 * {@link RuntimeLimits}) and returns a frozen handle: `render` runs the mount
 * pipeline (or the static fallback), and `routes` holds the transport handlers
 * (update, upload ticket, upload, download), each built by `componentRoute`,
 * so the only way to reach a handler is through the lane boundary.
 *
 * The runtime is stateless across requests: there is no persistent UI store and
 * every request reconstructs its verified state from the signed snapshot, so an
 * update is re-playable (at-least-once, never exactly-once, no atomic DB
 * rollback) and a handler must make its own persistence idempotent. `close()`
 * only flips a guard because the runtime owns no store, listener, or connection.
 *
 * Security posture:
 * - Authorization is default-deny and requires an exact `true`; a throwing
 *   authorize is a reported fault. There is no implicit role or sign-in
 *   identity and the runtime never fabricates one.
 * - Client edits may touch only `writableKeys`; actions run server-side and may
 *   change any schema-valid field. All validation is the strict state schema.
 * - Updates, upload tickets and uploads are refused cross-site by the access chain before
 *   the lane runs (their routes accept the session cookie); the snapshot's
 *   signed origin must also be the trusted origin.
 * - Errors never leak the key, state, token, session, or raw submitted values.
 */

import type { RequestContext } from '../../contracts/http.js';
import type { DownloadReferenceSigner } from '../downloads.js';
import { describeComponentRegistry, type ComponentRegistry } from '../registry.js';
import { DEFAULT_SNAPSHOT_TTL_MS, subjectIdOf, type ComponentSigner } from '../snapshot.js';
import {
  DEFAULT_UPLOAD_CONTENT_TYPES,
  DEFAULT_UPLOAD_MAX_BYTES,
  DEFAULT_UPLOAD_MIN_BYTES_PER_SECOND,
  DEFAULT_UPLOAD_SUBJECT_MAX_FILES,
  DEFAULT_UPLOAD_SUBJECT_QUOTA_BYTES,
  type UploadQuota,
  type UploadStore,
} from '../uploads.js';
import type { UploadReferenceSigner, UploadTicketSigner } from '../upload-tokens.js';
import {
  createAdmission,
  resolveRuntimeLimits,
  type RuntimeLimits,
  type RuntimeLimitsInput,
} from './admission.js';
import type { BoundaryDeps, ComponentRoute } from './boundary.js';
import { downloadRoute } from './download-transport.js';
import type { ServerComponentDefinition } from '../component.js';
import { authorizeComponent, mountAuthorized, mountComponent, withRenderSignal } from './mount.js';
import { renderStaticHtml } from './static-render.js';
import { updateRoute } from './update.js';
import { assertAnonymousUploads, type UploadLimits } from './upload-policy.js';
import {
  createUploadTransport,
  type ResolveUploadOptions,
  type ResolvedUpload,
} from './upload-transport.js';
import { ServerComponentRuntimeError } from './value-errors.js';
import { MAX_ROUTE_BODY_BYTES } from '../../server/route-limits.js';

/**
 * The upload transport of a runtime: its signers and the limits every upload
 * runs under.
 *
 * @public
 */
export interface ServerComponentsRuntimeUploads {
  /** Signs and verifies the references stored files are named by. */
  readonly signer: UploadReferenceSigner;
  /** Signs and verifies the tickets uploads are admitted with. */
  readonly tickets: UploadTicketSigner;
  /** Per-upload byte cap. Defaults to 10 MiB. */
  readonly maxBytes?: number;
  /** Content-type allowlist. Defaults to raster images plus PDF. */
  readonly contentTypes?: readonly string[];
  /** Bytes per second a body must sustain. Defaults to 1024. */
  readonly minBytesPerSecond?: number;
  /** What one subject may hold. Defaults to 100 MiB in 100 files. */
  readonly subjectQuota?: UploadQuota;
  /** What one client address, and all of them, may hold. Omitted refuses anonymous uploads. */
  readonly anonymousQuota?: UploadQuota;
}

/** Options for {@link createServerComponentsRuntime}. */
export interface ServerComponentsRuntimeOptions {
  /** The application's components. The runtime reads, never mutates, them. */
  readonly components: ComponentRegistry;
  /** The signer used to mint and verify snapshot tokens. */
  readonly signer: ComponentSigner;
  /** The signer's sliding snapshot lifetime, exposed as `snapshotTtlMs`. Defaults to 1 hour. */
  readonly snapshotTtlMs?: number;
  /** Per-lane concurrency and deadline limits, validated over the defaults. */
  readonly limits?: RuntimeLimitsInput;
  /**
   * The store uploads are written to and downloads read from: an
   * {@link UploadStore}, or a factory resolving one from the request's
   * `storagePath` (the disk store is rooted per application, and the path is
   * only known at request time).
   */
  readonly store?: UploadStore | ((storagePath: string) => UploadStore);
  /**
   * Optional upload transport. `tickets` signs upload tickets and `signer`
   * upload references; the limits bound every upload. Only components that
   * declare `uploads` accept a file, and only those that declare
   * `uploads.anonymous` accept one from an anonymous visitor.
   */
  readonly uploads?: ServerComponentsRuntimeUploads;
  /** Optional download transport: `signer` mints and verifies download references. */
  readonly downloads?: {
    readonly signer: DownloadReferenceSigner;
  };
}

/** Options controlling a single `render` (mount). */
export interface ServerComponentRenderOptions {
  /** Render the component's static form (`static-render.ts`); nothing is signed. */
  readonly staticMode?: boolean;
}

/**
 * Options controlling one nested child render (`renderNested`).
 *
 * @public
 */
export interface ServerComponentChildRenderOptions {
  /** Render the component's static form (`static-render.ts`); nothing is signed. */
  readonly staticMode?: boolean;
  /**
   * The client already holds this child in its slot, with this component. When
   * the child's `authorize` allows, it is kept by reference: nothing about it
   * runs and nothing is rendered for it.
   */
  readonly held?: boolean;
}

/**
 * The outcome of a nested child render: kept by reference (the client's copy
 * stays), mounted (its HTML), or denied by its `authorize` (rendered as
 * nothing, so a child the viewer may no longer see is removed).
 *
 * @public
 */
export type ServerComponentChildRender =
  | { readonly kind: 'keep' }
  | { readonly kind: 'html'; readonly html: string }
  | { readonly kind: 'denied' };

/**
 * What one request's live renders mean for a response cache: the component
 * ids it mounted, and whether any of them is bound to a session subject (and
 * so must never be served to another visitor).
 *
 * @public
 */
export interface ServerComponentRenderMarks {
  readonly roots: readonly string[];
  readonly subjectBound: boolean;
}

/**
 * The transport handlers, one per endpoint; mount each at its protocol path.
 *
 * @public
 */
export interface ServerComponentRoutes {
  readonly update: ComponentRoute;
  readonly uploadTicket: ComponentRoute;
  readonly upload: ComponentRoute;
  readonly download: ComponentRoute;
  /** The largest request body the upload route reads: the file cap. */
  readonly uploadBodyBytes: number;
  /**
   * How long each route's lane lets a request run (its `totalMs`; the update
   * route serves the update and refresh lanes, so the longer of the two, and
   * an upload ticket runs on the update lane). A
   * request still running then is answered by the lane itself (`503
   * timeout`), so the HTTP route around it must allow at least this long.
   */
  readonly laneTotalMs: {
    readonly update: number;
    readonly uploadTicket: number;
    readonly upload: number;
    readonly download: number;
  };
}

/** The assembled runtime handle. */
export interface ServerComponentsRuntime {
  /** Render the component registered as `id`; a denying `authorize` throws `forbidden`. */
  render(
    id: string,
    context: RequestContext,
    options?: ServerComponentRenderOptions,
  ): Promise<string>;
  /** The id `definition` is registered under, or `undefined` (see `ComponentRegistry.idOf`). */
  idOf(definition: ServerComponentDefinition<any>): string | undefined;
  /** Render the component registered as `id` as a nested child (see {@link ServerComponentChildRender}). */
  renderChild(
    id: string,
    context: RequestContext,
    options?: ServerComponentChildRenderOptions,
  ): Promise<ServerComponentChildRender>;
  /** The transport handlers, each behind the lane boundary. */
  readonly routes: ServerComponentRoutes;
  /** The sliding snapshot lifetime: how long a mounted component stays updatable while idle. */
  readonly snapshotTtlMs: number;
  /** The validated limits every lane runs under. */
  readonly limits: RuntimeLimits;
  /** The marks this request's live renders left so far. */
  renderMarks(request: Request): ServerComponentRenderMarks;
  resolveUpload(reference: unknown, options: ResolveUploadOptions): ResolvedUpload;
  /**
   * Derive the subject tag for a raw subject id (delegates to the snapshot
   * signer). Exposed so callers can derive an `expectedSubject` for
   * {@link resolveUpload} without re-implementing the tag derivation.
   */
  subjectFor(subjectId: string | null): string | null;
  /**
   * Read-only summary of registered components for introspection. Returns
   * component ids, action names, and writable keys only — no state, schemas,
   * or signing details.
   */
  describe(): {
    readonly components: ReadonlyArray<{
      readonly name: string;
      readonly actions: readonly string[];
      readonly writableKeys: readonly string[];
    }>;
  };
  close(): void;
}

function assertRegistry(components: ComponentRegistry): void {
  if (
    components === null ||
    typeof components !== 'object' ||
    typeof components.get !== 'function' ||
    typeof components.entries !== 'function'
  ) {
    throw new TypeError('components must be a component registry');
  }
}

function assertSigner(signer: ComponentSigner): void {
  if (
    signer === null ||
    typeof signer !== 'object' ||
    typeof signer.subjectFor !== 'function' ||
    typeof signer.sign !== 'function' ||
    typeof signer.verify !== 'function'
  ) {
    throw new TypeError('signer must expose subjectFor, sign, and verify');
  }
}

function hasSignAndVerify(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { sign?: unknown }).sign === 'function' &&
    typeof (value as { verify?: unknown }).verify === 'function'
  );
}

/** Every method of an {@link UploadStore}. */
const STORE_METHODS = [
  'reserve',
  'put',
  'commit',
  'release',
  'open',
  'delete',
] as const satisfies readonly (keyof UploadStore)[];

function assertPositiveInteger(value: unknown, name: string, max = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isSafeInteger(value) || (value as number) <= 0 || (value as number) > max) {
    throw new TypeError(
      max === Number.MAX_SAFE_INTEGER
        ? `${name} must be a positive integer`
        : `${name} must be a positive integer of at most ${max} bytes`,
    );
  }
}

function assertQuota(quota: UploadQuota | undefined, name: string): void {
  if (quota === undefined) return;
  assertPositiveInteger(quota.maxBytes, `${name}.maxBytes`);
  assertPositiveInteger(quota.maxFiles, `${name}.maxFiles`);
  if (quota.maxBytesTotal !== undefined) {
    assertPositiveInteger(quota.maxBytesTotal, `${name}.maxBytesTotal`);
  }
}

/** The upload limits in force, or `undefined` when uploads are not configured. */
function resolveUploadLimits(
  uploads: ServerComponentsRuntimeUploads | undefined,
): UploadLimits | undefined {
  if (uploads === undefined) return undefined;
  return Object.freeze({
    maxBytes: uploads.maxBytes ?? DEFAULT_UPLOAD_MAX_BYTES,
    contentTypes: new Set(
      (uploads.contentTypes ?? DEFAULT_UPLOAD_CONTENT_TYPES).map((type) => type.toLowerCase()),
    ),
    minBytesPerSecond: uploads.minBytesPerSecond ?? DEFAULT_UPLOAD_MIN_BYTES_PER_SECOND,
    subjectQuota: uploads.subjectQuota ?? {
      maxBytes: DEFAULT_UPLOAD_SUBJECT_QUOTA_BYTES,
      maxFiles: DEFAULT_UPLOAD_SUBJECT_MAX_FILES,
    },
    anonymousQuota: uploads.anonymousQuota,
  });
}

function assertTransports(options: ServerComponentsRuntimeOptions): void {
  const store = options.store;
  if (
    store !== undefined &&
    typeof store !== 'function' &&
    (store === null ||
      typeof store !== 'object' ||
      STORE_METHODS.some((method) => typeof store[method] !== 'function'))
  ) {
    throw new TypeError('store must be an upload store or a store factory');
  }
  const uploads = options.uploads;
  if (uploads !== undefined) {
    if (uploads === null || !hasSignAndVerify(uploads.signer)) {
      throw new TypeError('uploads must provide a reference signer');
    }
    if (!hasSignAndVerify(uploads.tickets)) {
      throw new TypeError('uploads must provide a ticket signer');
    }
    if (store === undefined) {
      throw new TypeError('uploads require a store');
    }
    if (uploads.maxBytes !== undefined) {
      assertPositiveInteger(uploads.maxBytes, 'uploads.maxBytes', MAX_ROUTE_BODY_BYTES);
    }
    if (uploads.minBytesPerSecond !== undefined) {
      assertPositiveInteger(uploads.minBytesPerSecond, 'uploads.minBytesPerSecond');
    }
    assertQuota(uploads.subjectQuota, 'uploads.subjectQuota');
    assertQuota(uploads.anonymousQuota, 'uploads.anonymousQuota');
  }
  if (options.downloads !== undefined) {
    if (options.downloads === null || !hasSignAndVerify(options.downloads.signer)) {
      throw new TypeError('downloads must provide a reference signer');
    }
    if (store === undefined) {
      throw new TypeError('downloads require a store');
    }
  }
}

/**
 * Assemble a server-components runtime over a component registry and a
 * snapshot signer. The runtime is inert: it opens no listener, holds no store,
 * and runs no component callback until a render or a request arrives.
 */
export function createServerComponentsRuntime(
  options: ServerComponentsRuntimeOptions,
): ServerComponentsRuntime {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createServerComponentsRuntime requires an options object');
  }
  const registry = options.components;
  assertRegistry(registry);
  const signer = options.signer;
  assertSigner(signer);
  assertTransports(options);
  const limits = resolveRuntimeLimits(options.limits);
  const downloadSigner = options.downloads?.signer;
  const ticketSigner = options.uploads?.tickets;
  const uploadLimits = resolveUploadLimits(options.uploads);
  assertAnonymousUploads(registry, uploadLimits?.anonymousQuota);

  let closed = false;
  const isClosed = (): boolean => closed;
  const boundary: BoundaryDeps = {
    isClosed,
    registry,
    signer,
    limits,
    admission: createAdmission(limits),
    verifyTicket: ticketSigner === undefined ? undefined : (token) => ticketSigner.verify(token),
    verifyDownload:
      downloadSigner === undefined ? undefined : (token) => downloadSigner.verify(token),
  };

  const uploadTransport = createUploadTransport({
    isClosed,
    boundary,
    uploads:
      options.uploads === undefined || options.store === undefined || uploadLimits === undefined
        ? undefined
        : {
            store: options.store,
            tickets: options.uploads.tickets,
            references: options.uploads.signer,
            limits: uploadLimits,
          },
    signer,
  });

  const routes: ServerComponentRoutes = Object.freeze({
    update: updateRoute({ boundary, signer, downloadSigner }),
    uploadTicket: uploadTransport.ticketRoute,
    upload: uploadTransport.route,
    uploadBodyBytes: uploadLimits?.maxBytes ?? DEFAULT_UPLOAD_MAX_BYTES,
    laneTotalMs: Object.freeze({
      update: Math.max(limits.update.totalMs, limits.refresh.totalMs),
      uploadTicket: limits.update.totalMs,
      upload: limits.upload.totalMs,
      download: limits.download.totalMs,
    }),
    download: downloadRoute({
      boundary,
      store: downloadSigner === undefined ? undefined : options.store,
    }),
  });

  // Marks are kept per request object: a nested child rendered during its
  // parent's render shares the request, so one request's roots accumulate.
  const marks = new WeakMap<Request, { roots: string[]; subjectBound: boolean }>();
  const mark = (context: RequestContext, id: string): void => {
    let entry = marks.get(context.request);
    if (entry === undefined) {
      entry = { roots: [], subjectBound: false };
      marks.set(context.request, entry);
    }
    entry.roots.push(id);
    entry.subjectBound ||= signer.subjectFor(subjectIdOf(context.actor)) !== null;
  };

  const lookup = (id: string): ServerComponentDefinition<any> => {
    if (closed) {
      throw new ServerComponentRuntimeError('closed', 'server components runtime is closed');
    }
    const component = registry.get(id);
    if (component === undefined) {
      throw new ServerComponentRuntimeError('not_found', 'unknown server component');
    }
    return component;
  };

  return Object.freeze({
    async render(id, context, renderOptions = {}) {
      const component = lookup(id);
      if (renderOptions.staticMode === true) {
        return renderStaticHtml(id, component, context);
      }
      const html = await mountComponent(id, component, context, signer);
      mark(context, id);
      return html;
    },
    idOf: (definition) => registry.idOf(definition),
    async renderChild(id, requestContext, childOptions = {}) {
      const component = lookup(id);
      if (childOptions.staticMode === true) {
        return { kind: 'html', html: await renderStaticHtml(id, component, requestContext) };
      }
      const context = withRenderSignal(requestContext);
      if (!(await authorizeComponent(id, component, context))) {
        return { kind: 'denied' };
      }
      if (childOptions.held === true) {
        return { kind: 'keep' };
      }
      const html = await mountAuthorized(id, component, context, signer);
      mark(context, id);
      return { kind: 'html', html };
    },
    routes,
    snapshotTtlMs: options.snapshotTtlMs ?? DEFAULT_SNAPSHOT_TTL_MS,
    limits,
    renderMarks(request) {
      const entry = marks.get(request);
      return Object.freeze({
        roots: Object.freeze([...(entry?.roots ?? [])]),
        subjectBound: entry?.subjectBound ?? false,
      });
    },
    resolveUpload: uploadTransport.resolveUpload,
    subjectFor: (subjectId) => signer.subjectFor(subjectId),
    describe() {
      return Object.freeze({ components: describeComponentRegistry(registry) });
    },
    close() {
      closed = true;
    },
  } satisfies ServerComponentsRuntime);
}
