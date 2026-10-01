/** The bare names `jsails/api` offers to project modules. */

import { autoloadNames, type AutoloadName } from '../contracts/autoload.js';

export const API_AUTOLOAD: readonly AutoloadName[] = Object.freeze([
  ...autoloadNames('jsails/api', 'server', [
    'defineApi',
    'definePage',
    'publicAccess',
    'resourcePolicy',
  ]),
  ...autoloadNames('jsails/api', 'both', [
    'Respond',
    'defineSerializer',
    'paginate',
    'paginateArray',
  ]),
]);
