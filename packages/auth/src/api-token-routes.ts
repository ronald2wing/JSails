/**
 * The `/api/tokens` route handlers the `auth` plugin registers when
 * `apiTokens.enabled` is set.
 *
 * Token management requires a user signed in through the browser: the routes
 * accept the session cookie alone (a token presented to them is rejected
 * 401 by core), and the service admits only a cookie-authenticated actor, so
 * a leaked token cannot list or mint further tokens for its user. Accepting
 * the cookie, the routes get core's cross-site check before a handler runs.
 * Every failure is answered with core's problem document
 * (`application/problem+json`: `type`, `title`, `status`, `detail`, `code`).
 */

import type { RequestContext } from 'jsails';
import { jsonError } from 'jsails/api';
import { isRecord } from 'jsails/plugin-sdk';

import {
  ApiTokenError,
  type ApiTokenService,
  type CreateApiTokenInput,
} from './api-token-service.js';
import { jsonResponse } from './routes.js';

/** The `/api/tokens` handlers, registered by the plugin when enabled. */
export interface ApiTokenHandlers {
  create(context: RequestContext): Promise<Response>;
  list(context: RequestContext): Promise<Response>;
  remove(context: RequestContext, id: string): Promise<Response>;
}

/** Create the `/api/tokens` route handlers over `service`. */
export function createApiTokenHandlers(service: ApiTokenService): ApiTokenHandlers {
  return {
    async create(context) {
      try {
        const input = await readCreateInput(context.request);
        return jsonResponse(await service.createApiToken(context, input), 201);
      } catch (error) {
        return toApiTokenErrorResponse(error);
      }
    },

    async list(context) {
      try {
        return jsonResponse(await service.listApiTokens(context));
      } catch (error) {
        return toApiTokenErrorResponse(error);
      }
    },

    async remove(context, id) {
      try {
        const revoked = await service.revokeApiToken(context, id);
        return revoked
          ? jsonResponse({ revoked: true })
          : jsonError(404, 'not_found', 'token not found');
      } catch (error) {
        return toApiTokenErrorResponse(error);
      }
    },
  };
}

/** Parse the JSON `{ name, expiresInDays? }` body, or throw `invalid_body`. */
async function readCreateInput(request: Request): Promise<CreateApiTokenInput> {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    throw new ApiTokenError('invalid_body', 'request body must be valid JSON', 400);
  }
  if (!isRecord(parsed)) {
    throw new ApiTokenError('invalid_body', 'request body must be a JSON object', 400);
  }
  if (typeof parsed.name !== 'string') {
    throw new ApiTokenError('invalid_name', 'token name is required', 400);
  }
  const { expiresInDays } = parsed;
  if (expiresInDays === undefined) {
    return { name: parsed.name };
  }
  if (typeof expiresInDays !== 'number') {
    throw new ApiTokenError('invalid_expiry', 'expiresInDays must be a number of days', 400);
  }
  return { name: parsed.name, expiresInDays };
}

/** Map a thrown error to a value-free JSON response. */
function toApiTokenErrorResponse(error: unknown): Response {
  if (error instanceof ApiTokenError) {
    return jsonError(error.status, error.code, error.message);
  }
  return jsonError(500, 'internal_error', 'the token request could not be completed');
}
