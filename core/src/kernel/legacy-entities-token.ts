/**
 * The token a {@link LegacyEntities} set is provided under. It lives in the
 * kernel, apart from the set, so the data layer's plugin names it without
 * loading TypeORM.
 */

import { createServiceToken, type ServiceToken } from '../extensions/services.js';
import type { LegacyEntities } from '../database/legacy/legacy-entities.js';

/**
 * The token every {@link LegacyEntities} set is provided under.
 *
 * @public
 */
export const legacyEntitiesToken: ServiceToken<LegacyEntities> =
  createServiceToken<LegacyEntities>('database.legacyEntities');
