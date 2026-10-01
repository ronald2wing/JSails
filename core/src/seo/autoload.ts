/** The bare names `jsails/seo` offers to project modules. */

import { autoloadNames, type AutoloadName } from '../contracts/autoload.js';

export const SEO_AUTOLOAD: readonly AutoloadName[] = autoloadNames('jsails/seo', 'server', [
  'defineMetadata',
  'fontFace',
  'imageAttrs',
  'jsonLd',
]);
