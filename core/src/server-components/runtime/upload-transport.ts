/**
 * The upload transport of the server-component runtime: the two routes an
 * upload takes, and the runtime's `resolveUpload`.
 *
 * The ticket route is a short JSON request on the `update` lane. It crosses
 * the boundary ({@link componentRoute}) with the component's snapshot, has the
 * upload decided (`upload-policy.ts`), reserves the declared bytes in the
 * store and answers a signed ticket. The body route is a raw `PUT` on the
 * `upload` lane whose credential is that ticket, in a header of its own: the
 * boundary decides on the header alone (signature, origin, subject, the
 * component's `authorize` again), so a refused request never has a byte of its
 * body read, and an unauthenticated sender can hold neither a slot nor a
 * stream.
 *
 * An admitted body streams straight into the store. It must keep arriving
 * (`idleMs`), fast enough (`minBytesPerSecond`), before the lane's deadline,
 * and end within the declared size; a body that does not is cut, and its
 * reservation and slot are released. Single use is the store's: a reservation
 * takes one write.
 */

import { Readable } from 'node:stream';

import { readJsonBody, isTooLarge } from '../../api/json-body.js';
import { isPlainObject } from '../../json/shape.js';
import { detach, escalate } from '../../support/detach.js';
import { withIdleTimeout, withMinThroughput } from '../../support/stream-timeouts.js';
import {
  COMPONENT_UPLOAD_TICKET_HEADER,
  type ComponentUploadResponse,
  type ComponentUploadTicketRequest,
  type ComponentUploadTicketResponse,
} from '../protocol.js';
import type { ComponentSigner } from '../snapshot.js';
import { UploadError, type UploadOwner, type UploadStore } from '../uploads.js';
import type {
  UploadReferenceClaims,
  UploadReferenceSigner,
  UploadTicketSigner,
} from '../upload-tokens.js';
import { acceptedSubjects } from './authorize.js';
import {
  componentRoute,
  failureResponse,
  jsonResponse,
  type AuthorizedComponentRequest,
  type BoundaryDeps,
  type ComponentRead,
  type ComponentRoute,
} from './boundary.js';
import { generateComponentId } from './lifecycle.js';
import {
  decideUpload,
  normalizeContentType,
  uploadOwnerOf,
  type UploadLimits,
} from './upload-policy.js';
import { ServerComponentRuntimeError, uploadFailure, uploadFailureOf } from './value-errors.js';

/** Options controlling a single `resolveUpload`. */
export interface ResolveUploadOptions {
  /** Component the reference must have been minted for. */
  readonly expectedComponent: string;
  /** Subject tag the reference must match (`undefined` skips the check). */
  readonly expectedSubject?: string | null;
  /**
   * Raw subject id (`subjectIdOf`, or `null` for anonymous) the reference must belong to.
   * Matched against every tag the snapshot signer derives for it, so a
   * reference minted under a retired key still resolves after a rotation.
   * Takes precedence over `expectedSubject`.
   */
  readonly expectedSubjectId?: string | null;
  /** Storage path used to resolve a lazy store factory. */
  readonly storagePath?: string;
}

/** A verified, opened-for-use upload reference. */
export interface ResolvedUpload {
  readonly id: string;
  readonly component: string;
  readonly subject: string | null;
  /** The scope the file is stored in. */
  readonly owner: UploadOwner;
  /** The state field the upload was made for. */
  readonly field: string;
  readonly size: number;
  readonly contentType: string;
  /** Open a read stream over the stored upload, or `null` when absent. */
  open(): Promise<Readable | null>;
  /** Delete the stored upload; absent is a no-op. */
  delete(): Promise<void>;
}

/** A store, or a factory resolving one from the request's storage path. */
export type UploadStoreSource = UploadStore | ((storagePath: string) => UploadStore);

/** The configured upload transport. */
interface UploadsConfig {
  readonly store: UploadStoreSource;
  readonly tickets: UploadTicketSigner;
  readonly references: UploadReferenceSigner;
  readonly limits: UploadLimits;
}

/**
 * Shared runtime state the transport reads. It never mutates any of it; the
 * `closed` guard is owned by the runtime and exposed through `isClosed`.
 */
interface UploadTransportDeps {
  readonly isClosed: () => boolean;
  readonly boundary: BoundaryDeps;
  readonly uploads: UploadsConfig | undefined;
  readonly signer: ComponentSigner;
}

/** The upload half of the assembled runtime handle. */
interface UploadTransport {
  readonly ticketRoute: ComponentRoute;
  readonly route: ComponentRoute;
  resolveUpload(reference: unknown, options: ResolveUploadOptions): ResolvedUpload;
}

/** Upper bound on the snapshot in a ticket request, matching the update payload's. */
const MAX_TICKET_SNAPSHOT_LENGTH = 64 * 1024;

/** Upper bound on the other strings in a ticket request. */
const MAX_TICKET_STRING_LENGTH = 255;

/** The members of a ticket request; any other is refused. */
const TICKET_REQUEST_KEYS: ReadonlySet<string> = new Set([
  'snapshot',
  'field',
  'size',
  'contentType',
]);

/**
 * How long past the lane's deadline a write keeps its reservation: the
 * deadline cuts the body, and what is left is closing and committing the file.
 */
const WRITE_LEASE_MARGIN_MS = 60_000;

const NOT_CONFIGURED = uploadFailure('unavailable', 'Uploads are not configured');

/**
 * Resolve the store an upload or download uses: the configured store, or the
 * factory's store for the request's storage path. An empty or missing path is
 * refused rather than handed to the factory, which would root the store
 * relative to the process's working directory.
 */
export function resolveUploadStore(
  store: UploadStoreSource | undefined,
  storagePath: string | undefined,
): UploadStore {
  if (store === undefined) {
    throw new ServerComponentRuntimeError('unavailable', 'uploads are not configured');
  }
  if (typeof store !== 'function') {
    return store;
  }
  if (typeof storagePath !== 'string' || storagePath === '') {
    throw new ServerComponentRuntimeError('unavailable', 'upload storage path is unavailable');
  }
  return store(storagePath);
}

/** A ticket request's body, or `undefined` when it is not one. */
function parseTicketRequest(payload: unknown): ComponentUploadTicketRequest | undefined {
  if (!isPlainObject(payload)) return undefined;
  if (Object.keys(payload).some((key) => !TICKET_REQUEST_KEYS.has(key))) return undefined;
  const { snapshot, field, size, contentType } = payload;
  const isShort = (value: unknown, max: number): value is string =>
    typeof value === 'string' && value !== '' && value.length <= max;
  if (
    !isShort(snapshot, MAX_TICKET_SNAPSHOT_LENGTH) ||
    !isShort(field, MAX_TICKET_STRING_LENGTH) ||
    !isShort(contentType, MAX_TICKET_STRING_LENGTH) ||
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size < 0
  ) {
    return undefined;
  }
  return { snapshot, field, size, contentType };
}

/** The length a request declares for its body, when it declares one. */
function declaredLength(request: Request): number | undefined {
  const value = request.headers.get('content-length');
  return value === null || !/^\d+$/.test(value) ? undefined : Number(value);
}

/** What a failure to read the body means to the sender. */
function bodyError(error: unknown, signal: AbortSignal): UploadError {
  if (error instanceof UploadError) return error;
  if (isTooLarge(error)) return new UploadError('too_large', 'upload exceeds the maximum size');
  return signal.aborted
    ? new UploadError('timeout', 'upload did not arrive in time')
    : new UploadError('invalid_input', 'upload body could not be read');
}

/** The body of an admitted upload as the store reads it, cut when it stalls or trickles. */
function boundedBody(
  authorized: AuthorizedComponentRequest<'upload-ticket', null>,
  minBytesPerSecond: number,
): Readable {
  const { request, signal, idleMs, report } = authorized;
  const body = request.body as ReadableStream<Uint8Array> | null;
  if (body === null) return Readable.from([], { objectMode: false });
  const timeout = (): Error => new UploadError('timeout', 'upload did not arrive in time');
  const bounded = withMinThroughput(withIdleTimeout(body, { idleMs, timeout, report, signal }), {
    minBytesPerSecond,
    windowMs: idleMs,
    timeout,
    report,
  });
  return readableOf(bounded, (error) => bodyError(error, signal), report);
}

/**
 * `body` as a Node stream, failing with what `toError` makes of a failed read.
 * Destroying it cancels the body at once, also while a read waits for the
 * sender; an async iterator would first wait for that read to settle.
 */
function readableOf(
  body: ReadableStream<Uint8Array>,
  toError: (error: unknown) => Error,
  report: (error: unknown) => void,
): Readable {
  const reader = body.getReader();
  /** The body ended or failed, so there is nothing left to cancel. */
  let settled = false;
  const pull = async (stream: Readable): Promise<void> => {
    try {
      const { done, value } = await reader.read();
      settled ||= done;
      if (stream.destroyed) return;
      stream.push(done ? null : Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    } catch (error) {
      settled = true;
      stream.destroy(toError(error));
    }
  };
  return new Readable({
    read() {
      detach(pull(this), escalate);
    },
    destroy(error, callback) {
      if (settled) {
        callback(error);
        return;
      }
      const cancelled = reader.cancel().catch(report);
      detach(
        cancelled.then(() => callback(error)),
        escalate,
      );
    },
  });
}

/**
 * Run a lane step, answering an {@link UploadError} with its code. One that is
 * the server's doing (a store that fails) is reported as well.
 */
async function answering(
  report: (error: unknown) => void,
  step: () => Promise<Response>,
): Promise<Response> {
  try {
    return await step();
  } catch (error) {
    if (!(error instanceof UploadError)) throw error;
    const failure = uploadFailureOf(error);
    if (failure.status >= 500 && error.code !== 'timeout') report(error);
    return failureResponse(failure);
  }
}

/** Build the upload routes and `resolveUpload`; both fail closed when uploads are not configured. */
export function createUploadTransport(deps: UploadTransportDeps): UploadTransport {
  const { uploads, boundary } = deps;

  /** The request's store, or an `unavailable` failure when there is none. */
  function storeFor(config: UploadsConfig, storagePath: string | undefined): UploadStore {
    try {
      return resolveUploadStore(config.store, storagePath);
    } catch (error) {
      throw new UploadError('unavailable', 'upload storage is unavailable', { cause: error });
    }
  }

  async function readTicketRequest(
    request: Request,
  ): Promise<ComponentRead<ComponentUploadTicketRequest>> {
    if (uploads === undefined) return { ok: false, failure: NOT_CONFIGURED };
    const malformed = {
      ok: false,
      failure: uploadFailure('invalid_request', 'Invalid upload ticket request'),
    } as const;
    let payload: unknown;
    try {
      payload = await readJsonBody(request);
    } catch {
      return malformed;
    }
    const input = parseTicketRequest(payload);
    return input === undefined ? malformed : { ok: true, token: input.snapshot, input };
  }

  /** Decide an authorized ticket request, reserve its bytes and sign its ticket. */
  async function issueTicket(
    config: UploadsConfig,
    authorized: AuthorizedComponentRequest<'snapshot', ComponentUploadTicketRequest>,
  ): Promise<Response> {
    const { input, context, credential, component, componentId } = authorized;
    const subject = deps.signer.subjectFor(authorized.subjectId);
    const decision = decideUpload(component, subject, input, config.limits);
    if (!decision.ok) return failureResponse(decision.failure);
    const store = storeFor(config, context.storagePath);
    const owner = uploadOwnerOf(deps.signer, subject, context.client);
    const uploadId = generateComponentId();
    // Signed before the bytes are reserved: a ticket that cannot be minted
    // holds no quota, and the reservation outlives the ticket it was made for.
    const ticket = config.tickets.sign({
      uploadId,
      component: componentId,
      subject,
      origin: credential.origin,
      page: credential.page,
      owner,
      field: input.field,
      maxBytes: input.size,
      contentType: decision.contentType,
    });
    await store.reserve({
      id: uploadId,
      owner,
      bytes: input.size,
      quota: decision.quota,
      lifetimeMs: config.tickets.validMs,
    });
    const answer: ComponentUploadTicketResponse = { ticket, expiresInMs: config.tickets.ttlMs };
    return jsonResponse(201, answer);
  }

  async function readUpload(request: Request): Promise<ComponentRead<null>> {
    if (uploads === undefined) return { ok: false, failure: NOT_CONFIGURED };
    const ticket = request.headers.get(COMPONENT_UPLOAD_TICKET_HEADER);
    if (ticket === null || ticket === '') {
      return { ok: false, failure: uploadFailure('invalid_request', 'Upload has no ticket') };
    }
    return { ok: true, token: ticket, input: null };
  }

  /** Store the body an authorized ticket admits and answer its signed reference. */
  async function storeUpload(
    config: UploadsConfig,
    authorized: AuthorizedComponentRequest<'upload-ticket', null>,
  ): Promise<Response> {
    const { request, credential: ticket, signal, report } = authorized;
    const { uploadId: id, owner, maxBytes, contentType } = ticket;
    // Both refusals read nothing and claim nothing, so the ticket still works.
    if (normalizeContentType(request.headers.get('content-type')) !== contentType) {
      return failureResponse(
        uploadFailure('unsupported_content_type', 'Content type is not the ticketed one'),
      );
    }
    if ((declaredLength(request) ?? 0) > maxBytes) {
      return failureResponse(uploadFailure('too_large', 'Upload exceeds its declared size'));
    }
    const store = storeFor(config, authorized.context.storagePath);
    const { size } = await store.put({
      id,
      owner,
      maxBytes,
      leaseMs: boundary.limits.upload.totalMs + WRITE_LEASE_MARGIN_MS,
      stream: boundedBody(authorized, config.limits.minBytesPerSecond),
    });
    try {
      // Past the deadline the request was already answered, so nobody would
      // ever hold the reference of a file that kept its quota.
      if (signal.aborted) throw new UploadError('timeout', 'upload did not finish in time');
      const reference = config.references.sign({
        uploadId: id,
        component: authorized.componentId,
        subject: ticket.subject,
        owner,
        field: ticket.field,
        size,
        contentType,
      });
      await store.commit(id, owner, size);
      const answer: ComponentUploadResponse = { reference };
      return jsonResponse(201, answer);
    } catch (error) {
      // Best effort: what cannot be released now is swept once its lease ends.
      await store.release(id, owner).catch(report);
      throw error;
    }
  }

  const ticketRoute = componentRoute<'snapshot', ComponentUploadTicketRequest>(
    {
      credential: 'snapshot',
      lane: 'update',
      read: readTicketRequest,
      handle: (authorized) =>
        uploads === undefined
          ? Promise.resolve(failureResponse(NOT_CONFIGURED))
          : answering(authorized.report, () => issueTicket(uploads, authorized)),
    },
    boundary,
  );

  const route = componentRoute<'upload-ticket', null>(
    {
      credential: 'upload-ticket',
      lane: 'upload',
      read: readUpload,
      handle: (authorized) =>
        uploads === undefined
          ? Promise.resolve(failureResponse(NOT_CONFIGURED))
          : answering(authorized.report, () => storeUpload(uploads, authorized)),
    },
    boundary,
  );

  function resolveUpload(reference: unknown, options: ResolveUploadOptions): ResolvedUpload {
    if (deps.isClosed()) {
      throw new ServerComponentRuntimeError('closed', 'server components runtime is closed');
    }
    if (uploads === undefined) {
      throw new ServerComponentRuntimeError('unavailable', 'uploads are not configured');
    }
    if (typeof reference !== 'string') {
      throw new UploadError('invalid_reference', 'Invalid upload reference');
    }
    let claims: UploadReferenceClaims;
    try {
      claims = uploads.references.verify(reference);
    } catch (error) {
      if (error instanceof UploadError) throw error;
      throw new UploadError('invalid_reference', 'Invalid upload reference');
    }
    if (claims.component !== options.expectedComponent) {
      throw new UploadError(
        'invalid_reference',
        'Upload reference does not match the expected component',
      );
    }
    if (
      options.expectedSubjectId !== undefined
        ? !acceptedSubjects(deps.signer, options.expectedSubjectId).includes(claims.subject)
        : options.expectedSubject !== undefined && options.expectedSubject !== claims.subject
    ) {
      throw new UploadError(
        'invalid_reference',
        'Upload reference does not match the expected subject',
      );
    }
    const store = resolveUploadStore(uploads.store, options.storagePath);
    return {
      id: claims.uploadId,
      component: claims.component,
      subject: claims.subject,
      owner: claims.owner,
      field: claims.field,
      size: claims.size,
      contentType: claims.contentType,
      open: () => store.open(claims.uploadId, claims.owner),
      delete: () => store.delete(claims.uploadId, claims.owner),
    };
  }

  return { ticketRoute, route, resolveUpload };
}
