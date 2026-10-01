/**
 * The two requests of a server-component file upload: `requestUploadTicket`
 * asks for a ticket with `fetch`, and `sendUploadBody` puts the file under it
 * with `XMLHttpRequest`, because only XHR reports upload progress.
 *
 * Both classify their outcome and never reject; `upload-lane.ts` owns when they
 * run and what a newer file, a deadline or a disposal does to them. A failure
 * names one stable code: the server's, where it answered with one the caller
 * can act on, or the status it answered with (a proxy's 413 has no such body).
 *
 * Browser-safe and Node-import safe: the XHR surface is declared structurally
 * (no DOM lib) and never touched at import time.
 */

import { isPlainObject } from '../json/shape.js';
import {
  COMPONENT_UPLOAD_TICKET_HEADER,
  type ComponentUploadTicketRequest,
} from '../server-components/protocol.js';
import { MAX_UPLOAD_RESPONSE_BODY_LENGTH } from './decoding/limits.js';

/** A file the client can upload: a Blob carrying a readable name. */
export type ComponentUploadFile = Blob & { readonly name: string };

/** Progress on an in-flight upload. */
export interface ComponentUploadProgress {
  readonly lengthComputable: boolean;
  readonly loaded: number;
  readonly total: number;
}

/**
 * The slice of `XMLHttpRequest` the upload transport touches. A real
 * `XMLHttpRequest` satisfies every member; `upload.onprogress` carries the
 * upload progress events.
 */
export interface ComponentUploadXhr {
  readonly upload: {
    onprogress: ((event: ComponentUploadProgress) => void) | null;
  };
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  readonly status: number;
  readonly responseText: string;
  open(method: string, url: string): void;
  setRequestHeader(name: string, value: string): void;
  send(body: Blob): void;
  abort(): void;
}

/** Injectable XHR factory; defaults to the platform `XMLHttpRequest`. */
export type ComponentUploadXhrFactory = () => ComponentUploadXhr;

/** The slice of `fetch` a ticket is asked for with. */
export type ComponentUploadFetch = (
  input: string,
  init: {
    readonly method: 'POST';
    readonly headers: Record<string, string>;
    readonly body: string;
    readonly credentials: 'same-origin';
    readonly signal: AbortSignal;
  },
) => Promise<Response>;

/** Why an upload did not produce a reference. */
export type ComponentUploadFailure =
  | 'too_large'
  | 'unsupported_content_type'
  | 'quota_exceeded'
  | 'unavailable'
  | 'rate_limited'
  | 'timeout'
  | 'network'
  | 'upload_superseded'
  | 'disposed'
  | 'upload_failed';

/** The classified result of one request: the token it was answered with, or why not. */
export type ComponentUploadOutcome =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly failure: ComponentUploadFailure };

/** Outcomes that may differ when the same file is sent again. */
const RETRYABLE: ReadonlySet<ComponentUploadFailure> = new Set([
  'unavailable',
  'rate_limited',
  'timeout',
  'network',
]);

/** True when sending the same file again may succeed. */
export function isRetryableUploadFailure(failure: ComponentUploadFailure): boolean {
  return RETRYABLE.has(failure);
}

/** The server's codes that tell the caller something; any other is `upload_failed`. */
const SERVER_CODES: ReadonlySet<string> = new Set<ComponentUploadFailure>([
  'too_large',
  'unsupported_content_type',
  'quota_exceeded',
  'unavailable',
  'rate_limited',
  'timeout',
]);

/** What a status says when the body carries no code the caller knows. */
const STATUS_FAILURES: Readonly<Record<number, ComponentUploadFailure>> = {
  413: 'too_large',
  415: 'unsupported_content_type',
  429: 'rate_limited',
  502: 'unavailable',
  503: 'unavailable',
  504: 'unavailable',
};

const failed = (failure: ComponentUploadFailure): ComponentUploadOutcome => ({
  ok: false,
  failure,
});

/** Classify an answer whose success is a 201 carrying a non-empty string `member`. */
function classify(
  status: number,
  text: string,
  member: 'ticket' | 'reference',
): ComponentUploadOutcome {
  let body: unknown;
  if (text.length <= MAX_UPLOAD_RESPONSE_BODY_LENGTH) {
    try {
      body = JSON.parse(text);
    } catch {
      // Not our envelope: the status decides.
      body = undefined;
    }
  }
  const envelope = isPlainObject(body) ? body : {};
  if (status === 201) {
    const token = envelope[member];
    return typeof token === 'string' && token !== ''
      ? { ok: true, token }
      : failed('upload_failed');
  }
  const code = isPlainObject(envelope.error) ? envelope.error.code : undefined;
  if (typeof code === 'string' && SERVER_CODES.has(code)) {
    return failed(code as ComponentUploadFailure);
  }
  return failed(STATUS_FAILURES[status] ?? 'upload_failed');
}

/** The media type a file is ticketed and sent as: its own, without parameters. */
export function uploadContentType(file: Blob): string {
  const type = (file.type.split(';', 1)[0] ?? '').trim().toLowerCase();
  return type === '' ? 'application/octet-stream' : type;
}

/** Ask for a ticket. Never rejects; an abort settles it like a lost connection. */
export async function requestUploadTicket(
  fetch: ComponentUploadFetch,
  endpoint: string,
  request: ComponentUploadTicketRequest,
  signal: AbortSignal,
): Promise<ComponentUploadOutcome> {
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(request),
      credentials: 'same-origin',
      signal,
    });
    return classify(response.status, await response.text(), 'ticket');
  } catch {
    return failed('network');
  }
}

/** One body to send under a ticket. */
export interface ComponentUploadBody {
  readonly endpoint: string;
  readonly ticket: string;
  readonly contentType: string;
  readonly file: ComponentUploadFile;
  /** Receives each progress event; its own failure never disturbs the upload. */
  readonly onProgress: (progress: ComponentUploadProgress) => void;
}

/**
 * Send one body over `xhr` and settle exactly once: with the signed reference
 * on a 201 carrying `{ reference }`, otherwise with the failure. Never
 * rejects.
 */
export function sendUploadBody(
  xhr: ComponentUploadXhr,
  request: ComponentUploadBody,
): Promise<ComponentUploadOutcome> {
  return new Promise<ComponentUploadOutcome>((resolve) => {
    xhr.upload.onprogress = (progress) => {
      try {
        request.onProgress(progress);
      } catch {
        // The observer's own failure must not disturb the upload.
      }
    };
    xhr.onload = () => resolve(classify(xhr.status, xhr.responseText, 'reference'));
    xhr.onerror = () => resolve(failed('network'));
    xhr.onabort = () => resolve(failed('network'));
    try {
      xhr.open('PUT', request.endpoint);
      xhr.setRequestHeader('content-type', request.contentType);
      xhr.setRequestHeader('accept', 'application/json');
      xhr.setRequestHeader(COMPONENT_UPLOAD_TICKET_HEADER, request.ticket);
      xhr.send(request.file);
    } catch {
      resolve(failed('upload_failed'));
    }
  });
}
