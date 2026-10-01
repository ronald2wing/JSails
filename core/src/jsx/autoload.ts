/** The bare names `jsails/render-to-string` offers to project modules. */

import { autoloadNames, type AutoloadName } from '../contracts/autoload.js';

export const JSX_AUTOLOAD: readonly AutoloadName[] = autoloadNames(
  'jsails/render-to-string',
  'server',
  ['renderToString'],
);
