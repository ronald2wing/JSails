/**
 * `jsails convert <path>`: toggle a `.jsails` component between one file and
 * a folder named after it. The `.jsails` compiler lives in `@jsails/dev`, so
 * the command resolves the project's copy (the working directory's) and runs
 * its `runConvert`; without it the command prints the install line and exits 1.
 *
 * ```sh
 * jsails convert pages/about.jsails     # → pages/about/about.jsails, about.ts, about.css
 * jsails convert pages/about            # → pages/about.jsails (also pages/about/about.jsails)
 * ```
 */

import { importDevPackage, type DevPackage } from '../dev-package.js';
import type { CommandModule } from '../descriptor.js';
import type { NO_OPTIONS } from '../manifest.js';
import { writeFailure } from '../report.js';

/** `jsails convert <path>`. */
export const convertCommand: CommandModule<typeof NO_OPTIONS, 'nothing'> = {
  async run(context) {
    let dev: DevPackage;
    try {
      dev = await importDevPackage(context.cwd);
    } catch (error) {
      await writeFailure(error, (line) => context.stderr(line), {
        label: 'convert',
        env: context.env,
      });
      return 1;
    }
    return dev.runConvert(context.positionals[0] as string, {
      cwd: context.cwd,
      stdout: (line) => context.stdout(line),
      stderr: (line) => context.stderr(line),
    });
  },
};
