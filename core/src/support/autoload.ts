/** The bare names `jsails/support` offers to project modules. */

import { autoloadNames, type AutoloadName } from '../contracts/autoload.js';

export const SUPPORT_AUTOLOAD: readonly AutoloadName[] = autoloadNames('jsails/support', 'both', [
  'Arr',
  'Async',
  'Encoding',
  'Num',
  'Str',
  'Time',
  'Url',
]);
