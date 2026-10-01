/**
 * Actors for tests that bind state to a signed-in session: a user whose
 * credential has a chosen id, so two of them are the same person under two
 * different sessions.
 */

import type { UserPrincipal } from '../../src/security/principal.js';
import { createTestUser } from '../../src/testing/fixtures.js';

/** User `userId` signed in by the session cookie whose credential id is `sessionId`. */
export function userWithSession(sessionId: string, userId = 'u1'): UserPrincipal {
  return createTestUser({
    id: userId,
    credential: {
      kind: 'cookie',
      id: sessionId,
      issuedAt: 0,
      expiresAt: Date.UTC(2100, 0, 1),
      scopes: '*',
    },
  });
}
