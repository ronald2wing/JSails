/** The bare names `jsails/cache` offers to project modules. */

import { autoloadNames, type AutoloadName } from '../contracts/autoload.js';

export const CACHE_AUTOLOAD: readonly AutoloadName[] = autoloadNames('jsails/cache', 'server', [
  'createCacheTags',
  'defineCache',
  'withLease',
]);
