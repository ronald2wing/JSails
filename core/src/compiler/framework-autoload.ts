/**
 * The framework's bare names: every subpath's `autoload.ts` list, in one array.
 *
 * Read by the build's symbol table (`@jsails/dev`), which adds the plugins'
 * and the project's names and refuses a name with two providers.
 */

import { API_AUTOLOAD } from '../api/autoload.js';
import { CACHE_AUTOLOAD } from '../cache/autoload.js';
import { CLIENT_AUTOLOAD } from '../client/autoload.js';
import type { AutoloadName } from '../contracts/autoload.js';
import { DATA_AUTOLOAD } from '../data/autoload.js';
import { EXTENSIONS_AUTOLOAD } from '../extensions/autoload.js';
import { I18N_AUTOLOAD } from '../i18n/autoload.js';
import { JSX_AUTOLOAD } from '../jsx/autoload.js';
import { PAGES_AUTOLOAD } from '../pages/autoload.js';
import { SEO_AUTOLOAD } from '../seo/autoload.js';
import { SERVER_COMPONENTS_AUTOLOAD } from '../server-components/autoload.js';
import { SERVICES_AUTOLOAD } from '../services/autoload.js';
import { SUPPORT_AUTOLOAD } from '../support/autoload.js';
import { VALIDATION_AUTOLOAD } from '../validation/autoload.js';

/** Every bare name the framework offers, in catalog order. */
export const FRAMEWORK_AUTOLOAD: readonly AutoloadName[] = Object.freeze([
  ...API_AUTOLOAD,
  ...CACHE_AUTOLOAD,
  ...CLIENT_AUTOLOAD,
  ...DATA_AUTOLOAD,
  ...EXTENSIONS_AUTOLOAD,
  ...I18N_AUTOLOAD,
  ...JSX_AUTOLOAD,
  ...PAGES_AUTOLOAD,
  ...SEO_AUTOLOAD,
  ...SERVER_COMPONENTS_AUTOLOAD,
  ...SERVICES_AUTOLOAD,
  ...SUPPORT_AUTOLOAD,
  ...VALIDATION_AUTOLOAD,
]);
