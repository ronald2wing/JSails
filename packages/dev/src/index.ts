/**
 * `@jsails/dev`: the build-time project index of a JSails app.
 *
 * One scan of the app's convention and autoload directories
 * (`createProjectIndex`) feeds everything the build emits: the build manifest
 * the runtime loads instead of walking directories (`emitAppManifest`), the
 * route register that types `defineApi`/`definePage` paths
 * (`emitRouteRegister`), and the code index introspection reads
 * (`codeIndexOf`). `runBuildMeta` is the `jsails build:meta` step core's CLI
 * forwards to. A development dependency of the app: nothing here runs in a
 * served process.
 */

export { formatDiagnostic, runBuildMeta } from './build-meta.js';
export {
  codeIndexOf,
  emitAppManifest,
  emitRouteRegister,
  manifestSpecifier,
  MANIFEST_SOURCE,
  MODELS_REGISTRY_FILE,
  REGISTER_SOURCE,
} from './manifest/index.js';
export {
  createProjectIndex,
  type IndexChange,
  type IndexDiagnostic,
  type IndexedAutoloadModule,
  type IndexedComponentFile,
  type IndexedIsland,
  type IndexedNamedFile,
  type IndexedRouteFile,
  type IndexedSfcFile,
  type ProjectIndex,
  type ProjectSnapshot,
} from './project-index/index.js';
