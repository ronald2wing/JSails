/**
 * `.jsails/`: what editors, the type checker and the introspection tools read
 * of a project. The ambient declarations of its bare names (one file per
 * side), the route register, the code index, and the sidecars of its
 * `.jsails` components (`.jsails/sfc/`, `sfc/shadow.ts`), which `tsc` checks
 * in their place. `.jsails/sfc` exists after every sync, also in a project
 * without a component, because that is how a command that makes a component
 * folder knows the project syncs its sidecars (`syncsSidecars`). Nothing a
 * running app loads is here, and a file is written only when its text
 * changes, whole, so a watcher or an open editor never sees half of one.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { loadBuildToolkit, type BuildToolkit } from 'jsails/build';

import { codeIndexOf, emitRouteRegister, REGISTER_SOURCE } from '../manifest/index.js';
import type { ProjectIndex } from '../project-index/index.js';
import type { SfcLowering } from '../sfc/lower.js';
import { AUTOLOAD_DECLARATIONS, emitAmbientDeclarations } from '../symbols/index.js';
import type { SfcStage } from './sfc-stage.js';

/** What {@link writeProjectMeta} wrote the sidecars from. */
export interface SyncedSidecars {
  /** The lowerings the sidecars were written from: what `tsc`'s positions map back through. */
  readonly lowerings: readonly SfcLowering[];
  /**
   * Their compiler diagnostics as the build prints them, one line each: why
   * a component has no sidecars, which `tsc` therefore never reports on.
   */
  readonly diagnostics: readonly string[];
  /** How many components did not lower. */
  readonly failed: number;
  /** The stage that lowered them; `null` in a project without a component. */
  readonly stage: SfcStage | null;
}

const NO_SIDECARS: SyncedSidecars = Object.freeze({
  lowerings: Object.freeze([]),
  diagnostics: Object.freeze([]),
  failed: 0,
  stage: null,
});

/**
 * Write the project's `.jsails/` from `index`, lowering its components with
 * `stage` when the caller has one.
 *
 * @internal
 */
export async function writeProjectMeta(
  index: ProjectIndex,
  stage?: SfcStage,
): Promise<SyncedSidecars> {
  const toolkit = await loadBuildToolkit();
  const snapshot = index.snapshot();
  const metaDir = join(index.rootDir, toolkit.META_DIR);
  mkdirSync(metaDir, { recursive: true });
  const write = (path: string, text: string): void =>
    toolkit.writeGeneratedFile(join(index.rootDir, ...path.split('/')), text);
  for (const side of ['server', 'client'] as const) {
    write(AUTOLOAD_DECLARATIONS[side], emitAmbientDeclarations(index.symbols(), side));
  }
  write(REGISTER_SOURCE, emitRouteRegister(snapshot));
  toolkit.writeGeneratedFile(
    join(metaDir, toolkit.CODE_INDEX_FILE),
    toolkit.emitCodeIndex(codeIndexOf(snapshot, toolkit.CODE_INDEX_VERSION)),
  );
  return writeSidecarsOf(index, toolkit, stage);
}

/**
 * Lower every component and write its sidecars, removing those of deleted
 * ones; a project without a component gets the empty `.jsails/sfc` and
 * loads no compiler.
 */
async function writeSidecarsOf(
  index: ProjectIndex,
  toolkit: BuildToolkit,
  given: SfcStage | undefined,
): Promise<SyncedSidecars> {
  const { rootDir } = index;
  const files = index.snapshot().sfc.map((entry) => entry.file);
  const { writeSidecars } = await import('../sfc/shadow.js');
  if (files.length === 0) {
    writeSidecars(rootDir, []);
    return NO_SIDECARS;
  }
  const { createSfcStage } = await import('./sfc-stage.js');
  const stage =
    given ??
    createSfcStage(
      rootDir,
      (id) => {
        const inside = toolkit.relativePathInside(rootDir, id);
        return inside === undefined || inside === '' ? undefined : toolkit.toPosixId(inside);
      },
      index.symbols(),
      index.snapshot().islands,
    );
  const lowerings = stage.lowerAll(files);
  writeSidecars(rootDir, lowerings);
  return Object.freeze({
    lowerings,
    diagnostics: Object.freeze(lowerings.flatMap((lowering) => stage.diagnosticLines(lowering))),
    failed: lowerings.filter((lowering) => lowering.shadow === null).length,
    stage,
  });
}
