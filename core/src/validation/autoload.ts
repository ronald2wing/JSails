/** The bare names `jsails/validation` and `jsails/zod` offer to project modules. */

import { autoloadNames, type AutoloadName } from '../contracts/autoload.js';

export const VALIDATION_AUTOLOAD: readonly AutoloadName[] = Object.freeze([
  ...autoloadNames('jsails/validation', 'both', ['validateFields']),
  ...autoloadNames('jsails/zod', 'server', [], ['z']),
]);
