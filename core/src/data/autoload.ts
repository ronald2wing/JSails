/** The bare names `jsails/data` offers to project modules. */

import { autoloadNames, type AutoloadName } from '../contracts/autoload.js';

export const DATA_AUTOLOAD: readonly AutoloadName[] = autoloadNames('jsails/data', 'both', [
  'defineData',
  'defineDataList',
]);
