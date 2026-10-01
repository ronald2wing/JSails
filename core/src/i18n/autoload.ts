/** The bare name `jsails/i18n/server` offers to project modules. */

import { autoloadNames, type AutoloadName } from '../contracts/autoload.js';

export const I18N_AUTOLOAD: readonly AutoloadName[] = autoloadNames(
  'jsails/i18n/server',
  'server',
  ['I18n'],
);
