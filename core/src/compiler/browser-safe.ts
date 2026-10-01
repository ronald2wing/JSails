/**
 * The public subpaths a client bundle may import.
 *
 * Browser safety is a decision, not a property of the import graph: a module
 * that reaches only isomorphic packages may still be server code by intent.
 * The set is therefore named here, a subpath absent from it is server, and
 * the import-graph gate proves that each named subpath's closure bundles. A
 * bare name may be written in client code only when its module is listed here
 * or is a client package.
 */
export const BROWSER_SAFE_SUBPATHS: ReadonlySet<string> = new Set([
  'jsails/api',
  'jsails/broadcast/client',
  'jsails/client',
  'jsails/client/model',
  'jsails/data',
  'jsails/extensions',
  'jsails/http',
  'jsails/i18n',
  'jsails/signals',
  'jsails/support',
  'jsails/validation',
  'jsails/view',
]);
