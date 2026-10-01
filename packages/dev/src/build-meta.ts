/**
 * `jsails build:meta`, the pre-`tsc` generation step: index the project once,
 * refuse it when the index reports an error, and write what the app's `tsc`
 * and the runtime read.
 *
 * Core's `build:meta` command resolves this package from the project root and
 * calls {@link runBuildMeta}. Every error diagnostic is printed, each naming
 * its files (a duplicate route or component id names both), and the step
 * exits 1 before writing anything, so a tree with a conflict never leaves a
 * manifest that half describes it. On success it writes, under `.jsails/`,
 * each file whose text changed:
 *
 * - `manifest.ts` — the build manifest (`emitAppManifest`);
 * - `register.d.ts` — the route register (`emitRouteRegister`);
 * - `index.json` — the code index introspection reads;
 * - `models.registry.ts` — the model registry (core's emitter);
 * - the symbol artifacts and shim tree (core's writer).
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { loadBuildToolkit, type BuildMetaRunner } from 'jsails/build';

import { codeIndexOf } from './manifest/code-index.js';
import {
  emitAppManifest,
  MANIFEST_SOURCE,
  MODELS_REGISTRY_FILE,
} from './manifest/emit-manifest.js';
import { emitRouteRegister, REGISTER_SOURCE } from './manifest/emit-register.js';
import { createProjectIndex, type IndexDiagnostic } from './project-index/project-index.js';

/**
 * One diagnostic as a line: `file:line:column: severity code: message`.
 *
 * @internal
 */
export function formatDiagnostic(diagnostic: IndexDiagnostic): string {
  const position =
    diagnostic.line === undefined ? '' : `:${diagnostic.line}:${diagnostic.column ?? 1}`;
  return `${diagnostic.files[0] ?? '.'}${position}: ${diagnostic.severity} ${diagnostic.code}: ${diagnostic.message}`;
}

/**
 * Run the step for the project at `options.rootDir`; resolves its exit code.
 *
 * @internal
 */
export const runBuildMeta: BuildMetaRunner = async (options) => {
  const toolkit = await loadBuildToolkit();
  const index = await createProjectIndex(options.rootDir);
  const snapshot = index.snapshot();
  for (const diagnostic of snapshot.diagnostics) {
    options.stderr(`build:meta: ${formatDiagnostic(diagnostic)}`);
  }
  const errors = snapshot.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
  if (errors.length > 0) {
    options.stderr(`build:meta: ${errors.length} error(s); nothing was written`);
    return 1;
  }

  const metaDir = join(options.rootDir, toolkit.META_DIR);
  mkdirSync(metaDir, { recursive: true });
  toolkit.writeSymbolArtifacts(index.autoload(), options.rootDir);
  toolkit.writeGeneratedFile(
    join(metaDir, MODELS_REGISTRY_FILE),
    toolkit.emitModelsRegistry(snapshot.models, options.rootDir),
  );
  toolkit.writeGeneratedFile(
    join(metaDir, toolkit.CODE_INDEX_FILE),
    toolkit.emitCodeIndex(codeIndexOf(snapshot, toolkit.CODE_INDEX_VERSION)),
  );
  toolkit.writeGeneratedFile(
    join(options.rootDir, ...REGISTER_SOURCE.split('/')),
    emitRouteRegister(snapshot),
  );
  toolkit.writeGeneratedFile(
    join(options.rootDir, ...MANIFEST_SOURCE.split('/')),
    emitAppManifest(snapshot),
  );
  options.stdout(
    `Generated .jsails/ (${snapshot.routes.length} route(s), ${snapshot.components.length} component(s), ${snapshot.models.length} model(s)).`,
  );
  return 0;
};
