/**
 * Value-free error and response builders for the server-component runtime.
 *
 * Every message here is a stable, hardcoded string: none interpolates a
 * submitted value, a token, state, or a session, so a client can never learn
 * anything about the verified snapshot or the request by triggering an error.
 * The Zod-issue mapping reduces a schema error to field-level messages without
 * echoing the raw input that produced it.
 */

import type { ZodIssue } from 'zod';

import { valueAtPath } from '../../json/shape.js';

import type { ComponentUploadErrorCode } from '../protocol.js';
import type { ComponentUpdateErrorCode, ComponentUpdateResponse } from '../../wire/protocol.js';
import type { UploadError, UploadErrorCode } from '../uploads.js';
import { JsailsError } from '../../errors/jsails-error.js';

/** Stable codes carried by a {@link ServerComponentRuntimeError}. */
export type ServerComponentRuntimeErrorCode =
  | 'invalid_input'
  | 'invalid_definition'
  | 'invalid_state'
  | 'forbidden'
  | 'not_found'
  | 'closed'
  | 'unavailable'
  | 'mount_failed';

/** Raised for render-time failures (denied, unknown, closed). Value-free. */
export class ServerComponentRuntimeError extends JsailsError {
  constructor(
    readonly code: ServerComponentRuntimeErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/** The HTTP-facing result of an update: a status plus a serializable body. */
export interface ServerComponentUpdateResult {
  readonly status: number;
  readonly body: ComponentUpdateResponse;
}

// ---------------------------------------------------------------------------
// Zod issue mapping (value-free, stable messages; never echoes raw input)
// ---------------------------------------------------------------------------

function typeMessage(expected: string): string {
  switch (expected) {
    case 'string':
      return 'Expected a string';
    case 'number':
      return 'Expected a number';
    case 'int':
    case 'integer':
    case 'safeint':
      return 'Expected an integer';
    case 'boolean':
      return 'Expected a boolean';
    case 'object':
    case 'record':
      return 'Expected an object';
    case 'array':
    case 'tuple':
      return 'Expected an array';
    default:
      return 'Expected a valid value';
  }
}

function boundMessage(origin: string, bound: number | bigint, kind: 'min' | 'max'): string {
  const qualifier = kind === 'max' ? 'at most' : 'at least';
  switch (origin) {
    case 'string':
      return `Must be ${qualifier} ${bound} characters`;
    case 'number':
    case 'int':
    case 'integer':
    case 'safeint':
    case 'bigint':
      return `Must be ${qualifier} ${bound}`;
    case 'array':
    case 'set':
      return `Must have ${qualifier} ${bound} items`;
    default:
      return 'Invalid value';
  }
}

function describeZodIssue(issue: ZodIssue, input: unknown): string {
  switch (issue.code) {
    case 'invalid_type': {
      const received = valueAtPath(input, issue.path);
      if (received === undefined) {
        return 'This field is required';
      }
      if (received === null) {
        return 'Value must not be null';
      }
      return typeMessage(issue.expected);
    }
    case 'too_small':
      return boundMessage(issue.origin, issue.minimum, 'min');
    case 'too_big':
      return boundMessage(issue.origin, issue.maximum, 'max');
    case 'unrecognized_keys':
      return 'Unknown field';
    default:
      return 'Invalid value';
  }
}

export function zodIssuesToFieldErrors(
  issues: readonly ZodIssue[],
  input: unknown,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const issue of issues) {
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) {
        const path = [...issue.path, key].map(String).join('.');
        errors[path] = 'Unknown field';
      }
      continue;
    }
    const path = issue.path.map(String).join('.');
    errors[path === '' ? 'form' : path] = describeZodIssue(issue, input);
  }
  return errors;
}

/** Build a non-validation error response with a stable code and value-free message. */
export function errorResult(
  sequence: number,
  code: ComponentUpdateErrorCode,
  message: string,
): ServerComponentUpdateResult {
  return { status: statusFor(code), body: { kind: 'error', sequence, error: { code, message } } };
}

/** Map an error code to its HTTP status. */
function statusFor(code: ComponentUpdateErrorCode): number {
  switch (code) {
    case 'invalid_request':
    case 'too_many_children':
      return 400;
    case 'origin_mismatch':
    case 'invalid_snapshot':
    case 'forbidden':
      return 403;
    case 'unknown_component':
      return 404;
    case 'rate_limited':
      return 429;
    case 'unavailable':
    case 'timeout':
      return 503;
    case 'internal_error':
      return 500;
  }
}

/** What a refused upload or ticket answers: a status and a value-free code and message. */
export interface UploadFailure {
  readonly status: number;
  readonly code: ComponentUploadErrorCode;
  readonly message: string;
}

/** The failure answered for an upload code. */
export function uploadFailure(code: ComponentUploadErrorCode, message: string): UploadFailure {
  return { status: uploadStatusFor(code), code, message };
}

/** Map an upload error code to its HTTP status. */
function uploadStatusFor(code: ComponentUploadErrorCode): number {
  switch (code) {
    case 'invalid_request':
      return 400;
    case 'origin_mismatch':
    case 'invalid_snapshot':
    case 'invalid_ticket':
    case 'forbidden':
      return 403;
    case 'unknown_component':
      return 404;
    case 'conflict':
      return 409;
    case 'too_large':
    case 'quota_exceeded':
      return 413;
    case 'unsupported_content_type':
      return 415;
    case 'rate_limited':
      return 429;
    case 'unavailable':
    case 'timeout':
      return 503;
    case 'internal_error':
      return 500;
  }
}

/** The failure answered for a store's or signer's {@link UploadError}. */
export function uploadFailureOf(error: UploadError): UploadFailure {
  const mapping: Record<UploadErrorCode, ComponentUploadErrorCode> = {
    invalid_reference: 'invalid_request',
    too_large: 'too_large',
    unsupported_content_type: 'unsupported_content_type',
    not_found: 'internal_error',
    invalid_input: 'invalid_request',
    io_failed: 'unavailable',
    quota_exceeded: 'quota_exceeded',
    conflict: 'conflict',
    timeout: 'timeout',
    unavailable: 'unavailable',
  };
  return uploadFailure(mapping[error.code], error.message);
}
