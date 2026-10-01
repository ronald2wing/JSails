/**
 * The admin actor and form guards: authorize the signed-in user the panel's
 * routes admit, and parse a form body into string fields and file parts.
 *
 * Every guard fails closed: anyone but an authorized user is `null`, and an
 * unparseable body is empty. Forbidden prototype keys are dropped from every
 * parsed body so a hostile field name can never reach a schema or a record.
 * A file input the user left untouched submits an empty, unnamed part; it is
 * dropped so it can never stand in for an upload.
 *
 * The panel's routes are registrar routes accepting the session cookie
 * alone, so core authenticates `context.actor` from it (a header token is
 * rejected 401 there), refuses an unsafe request from another origin, and
 * runs the routes' access (this check) before any handler or body byte; the
 * panel's `authorize` runs once per request and the access check and the
 * handler share its answer.
 */

import type { RequestContext } from 'jsails';
import { ValidationError } from 'jsails/api';
import { forbidden } from 'jsails/errors';
import type { RouteContext } from 'jsails/kernel';
import { isForbiddenKey, isRecord } from 'jsails/plugin-sdk';
import type { UserPrincipal } from 'jsails/security';

import { reportAdminError } from './error-report.js';
import type { AdminPanel } from './panel.js';

/**
 * The request's actor when the panel admits it: a user signed in through the
 * session cookie whom `panel.authorize` allowed with exactly `true`. Anyone
 * else, a truthy non-boolean, a throw, or a rejection is `null`.
 *
 * A token-authenticated user is refused before `authorize` runs: the panel is
 * a browser surface, and a token minted for the CLI or an integration must
 * never carry its holder's admin role into it, where the token would act with
 * none of the cookie's protections (an expiry that slides only with use, a
 * same-origin form).
 */
export function authorizedAdminActor(
  panel: AdminPanel,
  context: RequestContext,
): Promise<UserPrincipal | null> {
  let byRequest = authorizedActors.get(panel);
  if (byRequest === undefined) {
    byRequest = new WeakMap();
    authorizedActors.set(panel, byRequest);
  }
  let pending = byRequest.get(context.request);
  if (pending === undefined) {
    pending = authorizeAdminActor(panel, context);
    byRequest.set(context.request, pending);
  }
  return pending;
}

/**
 * The actor a panel route's access admitted: the access check authorized it
 * and this reads the same answer. A route reached without one (only a
 * handler called outside its route) is refused with core's 403.
 */
export async function admittedActor(
  panel: AdminPanel,
  context: RouteContext,
): Promise<UserPrincipal> {
  const actor = await authorizedAdminActor(panel, context);
  if (actor === null) throw forbidden();
  return actor;
}

/**
 * Each panel's answer for each request: a route's access check and its
 * handler share one `authorize` call (both entries go with their objects).
 */
const authorizedActors = new WeakMap<AdminPanel, WeakMap<Request, Promise<UserPrincipal | null>>>();

/** Authorize the actor of `context` (see {@link authorizedAdminActor}). */
async function authorizeAdminActor(
  panel: AdminPanel,
  context: RequestContext,
): Promise<UserPrincipal | null> {
  const { actor } = context;
  if (actor.kind !== 'user' || actor.credential.kind !== 'cookie') return null;
  try {
    if ((await panel.authorize(actor)) !== true) return null;
  } catch (error) {
    reportAdminError(panel, error, { surface: 'authorize' });
    return null;
  }
  return actor;
}

/** A file part from a parsed multipart body (structure only, no global File type). */
export interface UploadedFilePart {
  /** The uploaded file's basename. */
  readonly name: string;
  /** The uploaded file's MIME type as the client declared it (may be empty). */
  readonly type: string;
  /** The uploaded file's size in bytes, when the parser knows it. */
  readonly size?: number;
  /** Read the file's bytes. */
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** A parsed form body: the string fields plus any uploaded file parts. */
export interface ParsedFormBody {
  /** String-only field values, dangerous keys dropped. */
  readonly values: Record<string, string>;
  /** File parts keyed by field name; non-file values are never included. */
  readonly files: ReadonlyMap<string, UploadedFilePart>;
}

/**
 * Parse a urlencoded/multipart request body into string fields and file parts.
 * A body that cannot be parsed yields empty results; the dangerous
 * `__proto__`/`constructor`/`prototype` keys are always dropped.
 */
export async function readFormBodyAndFiles(request: Request): Promise<ParsedFormBody> {
  const contentType = request.headers.get('content-type') ?? '';

  let entries: IterableIterator<[string, unknown]>;
  try {
    if (contentType.toLowerCase().includes('multipart/form-data')) {
      const formData = await request.formData();
      entries = formData.entries();
    } else {
      entries = new URLSearchParams(await request.text()).entries();
    }
  } catch {
    return { values: {}, files: new Map() };
  }
  return parsedEntries(entries);
}

/**
 * Read a route's form body (`ctx.body.form()`, bounded by the route's
 * declared body cap) into string fields and file parts. A body that is not a
 * form, or cannot be parsed, yields empty results; any other failure (a body
 * past the route's cap, answered 413) propagates, so the handler never acts
 * on a form it did not receive.
 */
export async function readRouteForm(context: RouteContext): Promise<ParsedFormBody> {
  let form: FormData;
  try {
    form = await context.body.form();
  } catch (error) {
    if (error instanceof ValidationError) return { values: {}, files: new Map() };
    throw error;
  }
  return parsedEntries(form.entries());
}

/** Form entries as string fields and file parts, dangerous keys and untouched file inputs dropped. */
function parsedEntries(entries: IterableIterator<[string, unknown]>): ParsedFormBody {
  const values: Record<string, string> = {};
  const files = new Map<string, UploadedFilePart>();
  for (const [key, value] of entries) {
    if (isForbiddenKey(key)) {
      continue;
    }
    if (typeof value === 'string') {
      values[key] = value;
    } else if (isFilePart(value) && !isUntouchedFileInput(value)) {
      files.set(key, value);
    }
  }
  return { values, files };
}

/** Detect a File-like value by its `arrayBuffer` method (never `instanceof File`). */
function isFilePart(value: unknown): value is UploadedFilePart {
  return isRecord(value) && typeof value['arrayBuffer'] === 'function';
}

/**
 * A browser submits an untouched `<input type=file>` as a part with an empty
 * filename and no bytes. It carries no upload, so it is not a file part.
 */
function isUntouchedFileInput(part: UploadedFilePart): boolean {
  return part.name === '' && (part.size === undefined || part.size === 0);
}
