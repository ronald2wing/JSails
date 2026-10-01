/**
 * The two signed tokens of an upload: the ticket that admits one body, and the
 * reference that names the stored file afterwards.
 *
 * Both are reference tokens (`reference-token.ts`) over the snapshot signer's
 * master key, each under its own HMAC domain, so neither can be forged from
 * the other, from a snapshot, or from a download reference. They are integrity
 * protection, not encryption.
 *
 * A ticket travels in a request header. Its payload is capped at 4 KiB (about
 * 5.5 KiB of token), so it fits the 8 KiB header line common proxies allow.
 */

import { isForbiddenKey } from '../json/shape.js';
import {
  createReferenceSigner,
  validateReferenceComponent,
  validateReferenceContentType,
  validateReferenceOrigin,
  validateReferencePage,
  validateReferenceSegment,
  validateReferenceSubject,
  type ReferencePage,
} from './reference-token.js';
import {
  DEFAULT_UPLOAD_REFERENCE_TTL_MS,
  UPLOAD_TICKET_TTL_MS,
  UploadError,
  validateUploadOwner,
  type UploadOwner,
} from './uploads.js';

/** Upper bound on a serialized ticket payload, in bytes (it travels in a header). */
const MAX_TICKET_BYTES = 4 * 1024;

/** Upper bound on a serialized reference payload, in bytes (claims are tiny). */
const MAX_REFERENCE_BYTES = 8 * 1024;

/** HMAC key-derivation domain of upload tickets. */
const TICKET_KEY_CONTEXT = 'jsails.upload.ticket.v1';

/** HMAC key-derivation domain of upload references. */
const REFERENCE_KEY_CONTEXT = 'jsails.upload.reference.v2';

/** Upper bound on the length of a field name in a token. */
const MAX_FIELD_LENGTH = 255;

/** Options for {@link createUploadTicketSigner}. */
export interface UploadTicketSignerOptions {
  /** Master signing key (>= 32 bytes). Shared with the snapshot signer. */
  readonly key: string | Uint8Array;
  /** Retired master keys accepted by `verify` only. */
  readonly previousKeys?: readonly (string | Uint8Array)[];
  /** Time source returning epoch milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Milliseconds a token stays valid past its expiry, for clock skew. Defaults to 0. */
  readonly clockToleranceMs?: number;
}

/** Options for {@link createUploadReferenceSigner}. */
export interface UploadReferenceSignerOptions extends UploadTicketSignerOptions {
  /** Reference lifetime in milliseconds. Must be a positive finite number. */
  readonly ttlMs?: number;
}

function validateByteCount(value: unknown, fail: () => never): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail();
  }
  return value;
}

function validateField(value: unknown, fail: () => never): string {
  if (
    typeof value !== 'string' ||
    value === '' ||
    value.length > MAX_FIELD_LENGTH ||
    isForbiddenKey(value)
  ) {
    fail();
  }
  return value;
}

// ---------------------------------------------------------------------------
// Tickets
// ---------------------------------------------------------------------------

/**
 * Verified claims carried in an upload ticket: the credential envelope every
 * component lane shares, copied from the authorized snapshot it was minted
 * for, and the one body it admits.
 *
 * @public
 */
export interface UploadTicketClaims {
  readonly v: 1;
  readonly uploadId: string;
  readonly component: string;
  readonly subject: string | null;
  readonly origin: string;
  readonly page: ReferencePage;
  readonly expiresAt: number;
  /** Whose quota the upload counts against and whose scope it is stored in. */
  readonly owner: UploadOwner;
  /** The state field the upload is for. */
  readonly field: string;
  /** The declared size: the most bytes the body may have. */
  readonly maxBytes: number;
  readonly contentType: string;
}

/** Everything a caller supplies to `sign`; `v` and `expiresAt` are computed. */
type UploadTicketClaimsInput = Omit<UploadTicketClaims, 'v' | 'expiresAt'>;

/**
 * Signs and verifies upload tickets.
 *
 * @public
 */
export interface UploadTicketSigner {
  /** Milliseconds from minting to the ticket's expiry. */
  readonly ttlMs: number;
  /** Milliseconds from minting until `verify` refuses it, the clock tolerance included. */
  readonly validMs: number;
  sign(claims: UploadTicketClaimsInput): string;
  verify(token: string): UploadTicketClaims;
}

/** How long a ticket verifies for, given the clock tolerance it is verified with. */
export function ticketLifetime(clockToleranceMs = 0): {
  readonly ttlMs: number;
  readonly validMs: number;
} {
  return { ttlMs: UPLOAD_TICKET_TTL_MS, validMs: UPLOAD_TICKET_TTL_MS + clockToleranceMs };
}

/** Create an upload-ticket signer over a master key of at least 32 bytes. */
export function createUploadTicketSigner(options: UploadTicketSignerOptions): UploadTicketSigner {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createUploadTicketSigner requires an options object');
  }
  const signer = createReferenceSigner<UploadTicketClaimsInput>({
    ...options,
    ttlMs: UPLOAD_TICKET_TTL_MS,
    context: TICKET_KEY_CONTEXT,
    maxPayloadBytes: MAX_TICKET_BYTES,
    label: 'Upload ticket',
    claims: {
      uploadId: validateReferenceSegment,
      component: validateReferenceComponent,
      subject: validateReferenceSubject,
      origin: validateReferenceOrigin,
      page: validateReferencePage,
      owner: validateUploadOwner,
      field: validateField,
      maxBytes: validateByteCount,
      contentType: validateReferenceContentType,
    },
    makeError: (failure, message) => new UploadError(failure, message),
  });
  return Object.freeze({ ...ticketLifetime(options.clockToleranceMs), ...signer });
}

// ---------------------------------------------------------------------------
// References
// ---------------------------------------------------------------------------

/** Verified claims carried in a signed upload reference. */
export interface UploadReferenceClaims {
  readonly v: 1;
  readonly uploadId: string;
  readonly component: string;
  readonly subject: string | null;
  readonly expiresAt: number;
  /** The scope the file is stored in. */
  readonly owner: UploadOwner;
  /** The state field the upload was made for. */
  readonly field: string;
  readonly size: number;
  readonly contentType: string;
}

/** Everything a caller supplies to `sign`; `v` and `expiresAt` are computed. */
type UploadReferenceClaimsInput = Omit<UploadReferenceClaims, 'v' | 'expiresAt'>;

/** A configured upload-reference signer: signs and verifies reference tokens. */
export interface UploadReferenceSigner {
  sign(claims: UploadReferenceClaimsInput): string;
  verify(token: string): UploadReferenceClaims;
}

/**
 * Create an upload-reference signer over a master key. The key is required and
 * must be at least 32 bytes; `ttlMs` bounds the reference lifetime.
 */
export function createUploadReferenceSigner(
  options: UploadReferenceSignerOptions,
): UploadReferenceSigner {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createUploadReferenceSigner requires an options object');
  }
  return createReferenceSigner<UploadReferenceClaimsInput>({
    ...options,
    ttlMs: options.ttlMs ?? DEFAULT_UPLOAD_REFERENCE_TTL_MS,
    context: REFERENCE_KEY_CONTEXT,
    maxPayloadBytes: MAX_REFERENCE_BYTES,
    label: 'Upload',
    claims: {
      uploadId: validateReferenceSegment,
      component: validateReferenceComponent,
      subject: validateReferenceSubject,
      owner: validateUploadOwner,
      field: validateField,
      size: validateByteCount,
      contentType: validateReferenceContentType,
    },
    makeError: (failure, message) => new UploadError(failure, message),
  });
}
