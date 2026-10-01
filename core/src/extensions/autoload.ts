/** The bare names `jsails/extensions` offers to project modules. */

import { autoloadNames, type AutoloadName } from '../contracts/autoload.js';

export const EXTENSIONS_AUTOLOAD: readonly AutoloadName[] = autoloadNames(
  'jsails/extensions',
  'both',
  ['createServiceToken', 'defineEvent', 'defineOperation', 'definePlugin'],
);
