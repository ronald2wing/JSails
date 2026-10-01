/** The bare names `jsails/server-components` offers to project modules. */

import { autoloadNames, type AutoloadName } from '../contracts/autoload.js';

export const SERVER_COMPONENTS_AUTOLOAD: readonly AutoloadName[] = autoloadNames(
  'jsails/server-components',
  'server',
  [
    'defineAction',
    'defineComponent',
    'defineForm',
    'defineLiveComponent',
    'defineNestedComponent',
    'defineServerComponent',
    'defineStyle',
    'download',
    'redirect',
    'serverAction',
  ],
);
