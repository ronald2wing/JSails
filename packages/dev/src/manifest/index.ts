/**
 * What the build emits from a project snapshot: the application manifest the
 * runtime loads its modules from (`emitAppManifest`), the model registry
 * (`emitModelsRegistry`), the bare names with their providers (`emitSymbols`),
 * the route register that types `defineApi`/`definePage` patterns
 * (`emitRouteRegister`), and the code index the introspection tools read
 * (`codeIndexOf`). Each is a pure function of what the index found, so the same
 * tree always emits the same bytes.
 */

export { codeIndexOf } from './code-index.js';
export { emitAppManifest, MODELS_MODULE } from './emit-manifest.js';
export { emitModelsRegistry } from './emit-models.js';
export { emitRouteRegister, REGISTER_SOURCE } from './emit-register.js';
export { emitSymbols } from './emit-symbols.js';
export { PROJECT_SCHEME, projectSpecifier } from './specifiers.js';
