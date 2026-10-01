/** `jsails sync`: write what editors and the type checker read of the project. */

import { createProjectIndex } from '../project-index/index.js';
import { reportDiagnostics } from '../build/report-diagnostics.js';
import { writeProjectMeta } from '../build/sync.js';
import type { SfcStage } from '../build/sfc-stage.js';
import type { SfcLowering } from '../sfc/lower.js';

/**
 * What `@jsails/dev`'s commands are run with. Lines are unterminated.
 *
 * @internal
 */
export interface DevCommandOptions {
  readonly rootDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

/**
 * Index the project and write its `.jsails/`; resolves the exit code. An index
 * error is printed and nothing is written, so declarations never describe a
 * tree that contradicts itself. A component that does not lower is printed
 * with its compiler diagnostics and gets no sidecars, and the rest is still
 * written: what editors read stays current while the author fixes it.
 *
 * @internal
 */
export async function runSync(options: DevCommandOptions): Promise<number> {
  return (await syncProject(options)).code;
}

/**
 * {@link runSync}, answering as well the lowerings the sidecars were written
 * from, how many components did not lower, and the stage that lowered them
 * (`null` without a component).
 *
 * @internal
 */
export async function syncProject(options: DevCommandOptions): Promise<{
  readonly code: number;
  readonly lowerings: readonly SfcLowering[];
  readonly failed: number;
  readonly stage: SfcStage | null;
}> {
  const index = await createProjectIndex(options.rootDir);
  const snapshot = index.snapshot();
  const errors = reportDiagnostics(snapshot, options.stderr);
  if (errors > 0) {
    options.stderr(`jsails sync: ${errors} error(s); nothing was written`);
    return { code: 1, lowerings: [], failed: 0, stage: null };
  }
  const { lowerings, diagnostics, failed, stage } = await writeProjectMeta(index);
  for (const line of diagnostics) options.stderr(line);
  options.stdout(
    `Synced .jsails/ (${snapshot.routes.length} route(s), ${snapshot.components.length} component(s), ${snapshot.models.length} model(s)${lowerings.length === 0 ? '' : `, ${lowerings.length} .jsails sidecar set(s)`}${failed === 0 ? '' : `, ${failed} not lowered`}).`,
  );
  return { code: 0, lowerings, failed, stage };
}
