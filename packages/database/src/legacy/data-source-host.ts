/**
 * A data source as the host of a legacy entity set. Apart from
 * `legacy-host.ts`, which the schema commands load, because it needs the
 * record layer.
 */

import { internalsOf, type JsailsDataSource } from '../record/data-source.js';
import { legacyHost, type LegacyHost } from './legacy-host.js';

/** The engine of `dataSource`, opened on first use, as a legacy host. */
export function dataSourceHost(dataSource: JsailsDataSource): LegacyHost {
  const internals = internalsOf(dataSource);
  return legacyHost(internals.config, () => internals.engine());
}
