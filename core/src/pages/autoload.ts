/** The bare names `jsails/pages` offers to project modules. */

import { autoloadNames, type AutoloadName } from '../contracts/autoload.js';

export const PAGES_AUTOLOAD: readonly AutoloadName[] = autoloadNames('jsails/pages', 'server', [
  'reply',
  'revalidatePath',
  'revalidateTag',
]);
