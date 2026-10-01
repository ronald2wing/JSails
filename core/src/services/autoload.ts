/** The bare names `jsails/services` offers to project modules. */

import { autoloadNames, type AutoloadName } from '../contracts/autoload.js';

export const SERVICES_AUTOLOAD: readonly AutoloadName[] = autoloadNames(
  'jsails/services',
  'server',
  ['defineService'],
  ['Service'],
);
