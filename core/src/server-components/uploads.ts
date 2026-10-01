/**
 * The contract of server-component file uploads: the error class, the upload
 * owner, the {@link UploadStore} an upload is staged in, the defaults, and the
 * state shape an upload reference occupies.
 *
 * An upload has two requests. The first asks for a ticket: the runtime decides
 * the component's policy, the size and the type, and reserves the declared
 * bytes in the store (`reserve`). The second sends the bytes under the ticket
 * (`put`, then `commit`), and is answered with a signed reference an action
 * resolves. The store is a staging area: an action that keeps an upload copies
 * it to permanent storage before the retention window ends.
 *
 * The runtime decides every limit; a store enforces the numbers it is handed.
 * Nothing here trusts client-claimed metadata: the size in a reference is the
 * number of bytes written to the store, and the owner is derived from the
 * verified snapshot and the client address the server resolved. Errors are
 * value-free and never echo a path, key, id, or underlying filesystem cause.
 */

import type { Readable } from 'node:stream';

import { z } from 'zod';

import { JsailsError } from '../errors/jsails-error.js';
import { UPLOAD_REFERENCE_KEY, type UploadReference } from './protocol.js';

/** Raised for every upload failure. `code` is a stable machine value; messages are value-free. */
export class UploadError extends JsailsError {
  constructor(
    readonly code: UploadErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/** Stable machine codes carried on an {@link UploadError}. */
export type UploadErrorCode =
  | 'invalid_reference'
  | 'too_large'
  | 'unsupported_content_type'
  | 'not_found'
  | 'invalid_input'
  | 'io_failed'
  | 'quota_exceeded'
  | 'conflict'
  | 'timeout'
  | 'unavailable';

/** Default per-upload byte cap (10 MiB). */
export const DEFAULT_UPLOAD_MAX_BYTES: number = 10 * 1024 * 1024;

/** Default content-type allowlist: raster images plus PDF (SVG is deliberately excluded). */
export const DEFAULT_UPLOAD_CONTENT_TYPES: readonly string[] = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'application/pdf',
]);

/** Lifetime of an upload ticket: long enough to start sending, no longer. */
export const UPLOAD_TICKET_TTL_MS: number = 60_000;

/**
 * Default lifetime of a signed upload reference, and the floor for a store's
 * retention: a shorter retention would delete files that still-valid
 * references name.
 */
export const DEFAULT_UPLOAD_REFERENCE_TTL_MS: number = 60 * 60 * 1000;

/**
 * Default retention of a staged upload: the reference lifetime plus a margin
 * for an action that resolved the reference just before it expired. Past it no
 * reference can name the file any more, so it is garbage.
 */
export const DEFAULT_UPLOAD_RETENTION_MS: number = DEFAULT_UPLOAD_REFERENCE_TTL_MS + 15 * 60 * 1000;

/** Default byte quota of one subject. */
export const DEFAULT_UPLOAD_SUBJECT_QUOTA_BYTES: number = 100 * 1024 * 1024;

/** Default file-count quota of one subject. */
export const DEFAULT_UPLOAD_SUBJECT_MAX_FILES = 100;

/** Default floor on how fast an upload body must arrive, in bytes per second. */
export const DEFAULT_UPLOAD_MIN_BYTES_PER_SECOND = 1024;

/** Upper bound on a reference token string length accepted by {@link uploadRefSchema}. */
const MAX_UPLOAD_REFERENCE_LENGTH = 4096;

// ---------------------------------------------------------------------------
// Owner
// ---------------------------------------------------------------------------

/**
 * Whose quota an upload counts against and whose scope it is stored in: a
 * subject's tag, or an anonymous visitor's, named by a keyed tag of
 * their client address bucket.
 */
export type UploadOwner = `subject:${string}` | `client:${string}`;

const OWNER_PATTERN = /^(?:subject|client):[A-Za-z0-9_-]{1,128}$/;

/** True for a well-formed {@link UploadOwner}. */
export function isUploadOwner(value: unknown): value is UploadOwner {
  return typeof value === 'string' && OWNER_PATTERN.test(value);
}

/** Validate a signed token's owner claim. */
export function validateUploadOwner(value: unknown, fail: () => never): UploadOwner {
  if (!isUploadOwner(value)) {
    fail();
  }
  return value;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/** What an owner, and every anonymous owner together, may hold in the store. */
export interface UploadQuota {
  /** Bytes the owner may hold, reserved ones included. */
  readonly maxBytes: number;
  /** Uploads the owner may hold, reserved ones included. */
  readonly maxFiles: number;
  /**
   * Bytes all `client:` owners together may hold. Each upload counts as at
   * least 4 KiB, so the ceiling bounds how many files there are as well.
   */
  readonly maxBytesTotal?: number;
}

/** Input to {@link UploadStore.reserve}. */
export interface UploadReservation {
  readonly id: string;
  readonly owner: UploadOwner;
  /** Bytes to set aside. */
  readonly bytes: number;
  readonly quota: UploadQuota;
  /** Milliseconds after which the reservation, unused, no longer counts. */
  readonly lifetimeMs: number;
}

/** Input to {@link UploadStore.put}. */
export interface UploadWrite {
  readonly id: string;
  readonly owner: UploadOwner;
  /** Bytes after which the write fails `too_large`; at most what was reserved. */
  readonly maxBytes: number;
  /** Milliseconds the write may hold its reservation before it counts as abandoned. */
  readonly leaseMs: number;
  readonly stream: Readable;
}

/**
 * A staging store scoped by {@link UploadOwner}. Ids are server-generated; one
 * owner can never reach another's uploads. Implementations own their
 * persistence, their path safety, and the quota accounting: what an owner
 * holds is its stored files, the uploads being written, and the reservations
 * that have not expired.
 */
export interface UploadStore {
  /** Set bytes aside for an upload, or fail `quota_exceeded`. */
  reserve(reservation: UploadReservation): Promise<void>;
  /**
   * Stream the bytes of a reserved upload, returning its measured size. A
   * reservation takes one write: any later one fails `conflict`, whether the
   * first is running, done, or its file already deleted. A write that fails
   * leaves nothing behind, its reservation included.
   */
  put(write: UploadWrite): Promise<{ size: number }>;
  /** Keep a written upload, charged at its measured `size`, for the retention window. */
  commit(id: string, owner: UploadOwner, size: number): Promise<void>;
  /** Give up a reservation or a written, uncommitted upload. Absent is a no-op. */
  release(id: string, owner: UploadOwner): Promise<void>;
  /** Open a read stream over a stored upload, or `null` when absent. */
  open(id: string, owner: UploadOwner): Promise<Readable | null>;
  /** Delete a stored upload. Absent is a no-op. */
  delete(id: string, owner: UploadOwner): Promise<void>;
}

// ---------------------------------------------------------------------------
// Reference schema (the state shape an upload field occupies)
// ---------------------------------------------------------------------------

/**
 * The Zod schema an upload reference occupies in a component `stateSchema`:
 * `{ __upload: string }`, `.strict()`. Use it on a field that holds a signed
 * upload reference (e.g. `avatar: uploadRefSchema()`); the runtime never parses
 * this schema itself — it is the author's declaration of the state shape.
 */
export function uploadRefSchema(): z.ZodType<UploadReference> {
  return z
    .object({ [UPLOAD_REFERENCE_KEY]: z.string().min(1).max(MAX_UPLOAD_REFERENCE_LENGTH) })
    .strict();
}
