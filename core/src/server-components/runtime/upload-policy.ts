/**
 * What the runtime lets a component upload: the limits every upload runs
 * under, whose upload it is, and the decision a ticket request gets.
 *
 * A component opts in with `uploads` on its definition, and its limits narrow
 * the runtime's. Anonymous uploads take two opt-ins: the component's
 * `uploads.anonymous`, and the app's quota for them, which bounds one client
 * address and all of them together. A component that opts in while the app
 * sets no quota is refused when the runtime is built; whether `authorize` lets
 * a visitor in is only known per request, so every other combination is
 * answered `forbidden` when a ticket is asked for.
 */

import { defineErrors, type ErrorRegistry } from '../../errors/registry.js';
import type { ClientAddress } from '../../security/request-origin.js';
import type { ServerComponentDefinition } from '../component.js';
import type { ComponentUploadTicketRequest } from '../protocol.js';
import { CONTENT_TYPE_PATTERN } from '../reference-token.js';
import type { ComponentRegistry } from '../registry.js';
import type { ComponentSigner } from '../snapshot.js';
import { UploadError, type UploadOwner, type UploadQuota } from '../uploads.js';
import { uploadFailure, type UploadFailure } from './value-errors.js';

const COMPONENT_UPLOAD_ERRORS = {
  anonymous_quota_missing: {
    kind: 'invalid',
    message: 'server component {component} accepts anonymous uploads, but the app sets no quota',
    context: { component: 'identifier' },
    suggestion:
      'set uploads.anonymous { maxBytesPerClient, maxFilesPerClient, maxBytesTotal } on the server components plugin, or drop uploads.anonymous from the component',
  },
} as const;

/**
 * The upload policy's codes, `component_uploads.*`.
 *
 * @public
 */
export const ComponentUploadErrors: ErrorRegistry<
  'component_uploads',
  typeof COMPONENT_UPLOAD_ERRORS
> = defineErrors('component_uploads', COMPONENT_UPLOAD_ERRORS);

/** Namespaces the keyed tag of a client address from every subject's tag. */
const CLIENT_TAG_PREFIX = 'jsails.upload.client:';

/** The limits every upload of a runtime runs under. */
export interface UploadLimits {
  /** The most bytes one file may have. */
  readonly maxBytes: number;
  /** Lowercased media types a file may have. */
  readonly contentTypes: ReadonlySet<string>;
  /** Bytes per second a body must sustain over every window of the lane's `idleMs`. */
  readonly minBytesPerSecond: number;
  /** What one subject may hold. */
  readonly subjectQuota: UploadQuota;
  /** What one client address, and all of them, may hold; absent, anonymous uploads are refused. */
  readonly anonymousQuota: UploadQuota | undefined;
}

/** A ticket request the policy admits: the body it lets in, and the quota that applies. */
export type UploadDecision =
  | { readonly ok: true; readonly contentType: string; readonly quota: UploadQuota }
  | { readonly ok: false; readonly failure: UploadFailure };

/** Refuse a component that accepts anonymous uploads the app sets no quota for. */
export function assertAnonymousUploads(
  components: ComponentRegistry,
  anonymousQuota: UploadQuota | undefined,
): void {
  if (anonymousQuota !== undefined) return;
  for (const { id, definition } of components.entries()) {
    if (definition.uploads?.anonymous === true) {
      throw new ComponentUploadErrors.Error('anonymous_quota_missing', { component: id });
    }
  }
}

/**
 * Whose upload a request makes: its verified subject's, or without one its
 * client address's, named by a keyed tag so no address leaves the server. A
 * request with no resolved client shares the one `unknown` bucket.
 */
export function uploadOwnerOf(
  signer: ComponentSigner,
  subject: string | null,
  client: ClientAddress | undefined,
): UploadOwner {
  if (subject !== null) return `subject:${subject}`;
  const tag = signer.subjectFor(`${CLIENT_TAG_PREFIX}${client?.bucket ?? 'unknown'}`);
  if (tag === null) {
    throw new UploadError('unavailable', 'upload owner could not be derived');
  }
  return `client:${tag}`;
}

/** A media type as it is compared and stored: lowercased, or `undefined` when it is not one. */
export function normalizeContentType(value: string | null): string | undefined {
  if (value === null || !CONTENT_TYPE_PATTERN.test(value)) return undefined;
  return value.toLowerCase();
}

/** Decide a ticket request for an authorized component. */
export function decideUpload(
  component: ServerComponentDefinition<any>,
  subject: string | null,
  request: ComponentUploadTicketRequest,
  limits: UploadLimits,
): UploadDecision {
  const refuse = (...failure: Parameters<typeof uploadFailure>): UploadDecision => ({
    ok: false,
    failure: uploadFailure(...failure),
  });
  const policy = component.uploads;
  if (policy === undefined) {
    return refuse('forbidden', 'Component does not accept uploads');
  }
  const quota =
    subject !== null
      ? limits.subjectQuota
      : policy.anonymous === true
        ? limits.anonymousQuota
        : undefined;
  if (quota === undefined) {
    return refuse('forbidden', 'Component does not accept anonymous uploads');
  }
  // The reference enters the component's state as a client edit of the field.
  const writable: readonly string[] = component.writableKeys ?? [];
  if (!writable.includes(request.field)) {
    return refuse('forbidden', 'Field does not accept uploads');
  }
  const contentType = normalizeContentType(request.contentType);
  if (
    contentType === undefined ||
    !limits.contentTypes.has(contentType) ||
    (policy.contentTypes !== undefined &&
      !policy.contentTypes.some((allowed) => allowed.toLowerCase() === contentType))
  ) {
    return refuse('unsupported_content_type', 'Unsupported content type');
  }
  if (request.size > Math.min(limits.maxBytes, policy.maxBytes ?? limits.maxBytes)) {
    return refuse('too_large', 'Upload exceeds the maximum size');
  }
  return { ok: true, contentType, quota };
}
