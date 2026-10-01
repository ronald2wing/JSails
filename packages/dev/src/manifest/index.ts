/**
 * What the build emits from a project snapshot: the application manifest the
 * runtime loads its modules from (`emitAppManifest`), the route register that
 * types `defineApi`/`definePage` patterns (`emitRouteRegister`), and the code
 * index the introspection tools read (`codeIndexOf`). Each is a pure function
 * of the snapshot, so the same tree always emits the same bytes.
 */

export { codeIndexOf } from './code-index.js';
export {
  emitAppManifest,
  manifestSpecifier,
  MANIFEST_SOURCE,
  MODELS_REGISTRY_FILE,
} from './emit-manifest.js';
export { emitRouteRegister, REGISTER_SOURCE } from './emit-register.js';
