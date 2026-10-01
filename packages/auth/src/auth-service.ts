/**
 * The auth service: the contract the `auth` plugin provides under
 * `authServiceToken`, and the token itself.
 *
 * `authPlugin` provides an {@link AuthService} during setup; any extension
 * declared later can consume it through `requires: [authServiceToken]` and
 * `services.get(authServiceToken)` (a page reaching Better Auth's own API,
 * such as the device-approval page). Who a request acts for is not here: the
 * plugin's authenticator, under core's `authenticatorToken`, turns the
 * request's credential into `context.actor`.
 *
 * The module carries only the token (a plain object) and a type-only import,
 * so importing it never pulls Better Auth, Kysely, `mysql2`, or any ORM/HTTP
 * runtime into a consumer that only needs the token.
 */

import { createServiceToken, type ServiceToken } from 'jsails/extensions';
import type { Auth } from './better-auth.js';

/**
 * The service the `auth` plugin provides: its lazily built Better Auth instance.
 *
 * @public
 */
export interface AuthService {
  /** The plugin's memoized Better Auth instance, built on first call. */
  readonly getAuth: () => Auth;
}

/**
 * Opaque token for the {@link AuthService}, shared by the provider
 * (`authPlugin`) and its consumers.
 *
 * @public
 */
export const authServiceToken: ServiceToken<AuthService> =
  createServiceToken<AuthService>('auth.service');
