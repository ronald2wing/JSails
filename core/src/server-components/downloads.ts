/**
 * Server-side file downloads for server components (server-only).
 *
 * This module mirrors the upload-reference pattern: an action returns a
 * `download(file, opts)` declaration; the runtime mints a signed, owner-scoped,
 * expiring reference; the client navigates to a GET endpoint that streams the
 * stored file back with `Content-Disposition: attachment`.
 *
 * The signer is purpose-separated from the upload/snapshot signers via a
 * distinct HMAC domain (`'jsails/download-reference'`), so a upload or snapshot
 * token can never be replayed as a download.
 *
 * The read half reuses `UploadStore.open` — no new store type.
 */

import {
  CONTENT_TYPE_PATTERN,
  SAFE_SEGMENT_PATTERN,
  createReferenceSigner,
  validateReferenceComponent,
  validateReferenceContentType,
  validateReferenceOrigin,
  validateReferencePage,
  validateReferenceSegment,
  validateReferenceSubject,
  type ReferencePage,
} from './reference-token.js';
import { isUploadOwner, validateUploadOwner, type UploadOwner } from './uploads.js';
import { JsailsError } from '../errors/jsails-error.js';

/** Raised for every download failure. `code` is a stable machine value; messages are value-free. */
export class DownloadError extends JsailsError {
  constructor(
    readonly code: DownloadErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/** Stable machine codes carried on a {@link DownloadError}. */
export type DownloadErrorCode = 'invalid_input' | 'invalid_reference' | 'not_found' | 'io_failed';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** HMAC key-derivation domain separating download references from uploads/snapshots. */
const REFERENCE_KEY_CONTEXT = 'jsails/download-reference';

/** Default lifetime of a signed download reference (5 minutes). */
const DEFAULT_DOWNLOAD_REFERENCE_TTL_MS = 300_000;

/**
 * Upper bound on a serialized reference payload, in bytes. The page provenance
 * (path and route params) dominates; the other claims are tiny. The token
 * travels in the download URL's query string, so with the request's other
 * headers it must stay well inside Node's default 16 KiB header limit: 8 KiB
 * of payload is about 11 KiB of token.
 */
const MAX_REFERENCE_BYTES = 8 * 1024;

/** A filename is a non-empty string with no control chars, whitespace, or quotes. */
const SAFE_FILENAME_PATTERN = /^[^\x00-\x1f\x7f"'\s]+$/;

// ---------------------------------------------------------------------------
// Download declaration
// ---------------------------------------------------------------------------

/**
 * The value a server-component action returns to signal a file download.
 * A structural discriminator (`__jsailsDownload === true`) matches the pattern
 * of `isRedirect` and the other reserved-key guards in this framework.
 */
export interface ServerComponentDownload {
  readonly __jsailsDownload: true;
  /** The stored file id to stream back to the client. */
  readonly id: string;
  /** Whose file it is; omitted, the caller the action ran for. */
  readonly owner?: UploadOwner;
  /** The filename presented to the client via `Content-Disposition`. */
  readonly filename: string;
  /** The content type sent in the `Content-Type` response header. */
  readonly contentType: string;
}

/**
 * Structural guard: the value is a {@link ServerComponentDownload} produced by
 * {@link download}. Read-only detection, never a spoofing boundary — the
 * runtime's input is the action's own return value (trusted producer code).
 */
export function isDownload(value: unknown): value is ServerComponentDownload {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  return (value as { __jsailsDownload?: unknown }).__jsailsDownload === true;
}

/** Options for {@link download}. */
export interface DownloadOptions {
  /** Display filename in the `Content-Disposition` header. Defaults to `id`. */
  readonly filename?: string;
  /**
   * Media type in the `Content-Type` header. Defaults to the upload's own, or
   * `application/octet-stream` for a plain id.
   */
  readonly contentType?: string;
}

/**
 * A stored file an action can send: what `resolveUpload` returned.
 *
 * @public
 */
export interface DownloadSource {
  readonly id: string;
  readonly owner: UploadOwner;
  readonly contentType: string;
}

function assertSafeSegment(value: string, what: string): void {
  if (!SAFE_SEGMENT_PATTERN.test(value)) {
    throw new DownloadError('invalid_input', `Invalid download ${what}`);
  }
}

function assertSafeFilename(value: string): void {
  if (typeof value !== 'string' || !SAFE_FILENAME_PATTERN.test(value)) {
    throw new DownloadError('invalid_input', 'Invalid download filename');
  }
}

function assertSafeContentType(value: string): void {
  if (typeof value !== 'string' || !CONTENT_TYPE_PATTERN.test(value)) {
    throw new DownloadError('invalid_input', 'Invalid download content type');
  }
}

/**
 * Signal a file download from a server-component action.
 *
 * `file` is a resolved upload, or the id of one the caller of the action
 * uploaded. A resolved upload is found whoever it is stored for; an id only
 * among the caller's own, under their current subject or client address.
 * `filename` is the display name sent via `Content-Disposition`; it must be a
 * non-empty string with no control characters, whitespace, or quotes (CR/LF are
 * injection vectors in header values). `contentType` must match a safe media-type
 * pattern.
 *
 * Throws a value-free {@link DownloadError} (`invalid_input`) on bad input.
 */
export function download(
  file: string | DownloadSource,
  options: DownloadOptions = {},
): ServerComponentDownload {
  const { id, owner, ...source } =
    typeof file === 'string'
      ? { id: file, owner: undefined, contentType: 'application/octet-stream' }
      : file;
  assertSafeSegment(id, 'id');
  if (owner !== undefined && !isUploadOwner(owner)) {
    throw new DownloadError('invalid_input', 'Invalid download owner');
  }
  const filename = options.filename ?? id;
  assertSafeFilename(filename);
  const contentType = options.contentType ?? source.contentType;
  assertSafeContentType(contentType);
  return {
    __jsailsDownload: true,
    id,
    ...(owner === undefined ? {} : { owner }),
    filename,
    contentType,
  };
}

// ---------------------------------------------------------------------------
// Signed download references
// ---------------------------------------------------------------------------

/**
 * Verified claims carried in a signed download reference. Besides the file it
 * names, a reference carries the credential envelope every component lane
 * shares (`component`, `subject`, `origin`, `page`, `expiresAt`), copied from
 * the authorized update that minted it, so the download lane re-authorizes the
 * component against the same page and route params as that update.
 */
export interface DownloadReferenceClaims {
  readonly v: 1;
  readonly downloadId: string;
  /** The scope the file is stored in. */
  readonly owner: UploadOwner;
  readonly component: string;
  readonly subject: string | null;
  readonly origin: string;
  readonly page: ReferencePage;
  readonly expiresAt: number;
  readonly filename: string;
  readonly contentType: string;
}

/** Everything a caller supplies to `sign`; `v` and `expiresAt` are computed. */
type DownloadReferenceClaimsInput = Omit<DownloadReferenceClaims, 'v' | 'expiresAt'>;

/** A configured download-reference signer: signs and verifies reference tokens. */
export interface DownloadReferenceSigner {
  sign(claims: DownloadReferenceClaimsInput): string;
  verify(token: string): DownloadReferenceClaims;
}

/** Options for {@link createDownloadReferenceSigner}. */
interface DownloadReferenceSignerOptions {
  /** Master signing key (>= 32 bytes). Shared with the snapshot/upload signers. */
  readonly key: string | Uint8Array;
  /**
   * Retired master keys accepted by `verify` only, so references minted before
   * a key rotation stay valid until they expire.
   */
  readonly previousKeys?: readonly (string | Uint8Array)[];
  /** Time source returning epoch milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Reference lifetime in milliseconds. Must be a positive finite number. */
  readonly ttlMs?: number;
  /** Milliseconds a reference stays valid past its expiry, for clock skew. Defaults to 0. */
  readonly clockToleranceMs?: number;
}

function validateFilename(value: unknown, fail: () => never): string {
  if (typeof value !== 'string' || !SAFE_FILENAME_PATTERN.test(value)) {
    fail();
  }
  return value;
}

/**
 * Create a download-reference signer over a master key. The key is required and
 * must be at least 32 bytes; `ttlMs` bounds the reference lifetime. Returns a
 * frozen handle exposing {@link DownloadReferenceSigner.sign} and `verify`.
 *
 * The HMAC domain is separated from the snapshot and upload signers via a
 * distinct context string (`'jsails/download-reference'`), so a snapshot or
 * upload token can never be replayed as a download reference without the master
 * key.
 */
export function createDownloadReferenceSigner(
  options: DownloadReferenceSignerOptions,
): DownloadReferenceSigner {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createDownloadReferenceSigner requires an options object');
  }
  return createReferenceSigner<DownloadReferenceClaimsInput>({
    key: options.key,
    ...(options.previousKeys === undefined ? {} : { previousKeys: options.previousKeys }),
    now: options.now,
    ttlMs: options.ttlMs ?? DEFAULT_DOWNLOAD_REFERENCE_TTL_MS,
    ...(options.clockToleranceMs === undefined
      ? {}
      : { clockToleranceMs: options.clockToleranceMs }),
    context: REFERENCE_KEY_CONTEXT,
    maxPayloadBytes: MAX_REFERENCE_BYTES,
    label: 'Download',
    claims: {
      downloadId: validateReferenceSegment,
      owner: validateUploadOwner,
      component: validateReferenceComponent,
      subject: validateReferenceSubject,
      origin: validateReferenceOrigin,
      page: validateReferencePage,
      filename: validateFilename,
      contentType: validateReferenceContentType,
    },
    makeError: (failure, message) => new DownloadError(failure, message),
  });
}

/** Exported for use by the runtime and HTTP layer. */
export const DOWNLOAD_REFERENCE_TTL_MS: typeof DEFAULT_DOWNLOAD_REFERENCE_TTL_MS =
  DEFAULT_DOWNLOAD_REFERENCE_TTL_MS;
