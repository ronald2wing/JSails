/**
 * The build child: `node build-child.js <root> [--test] [--public-dir <dir>]
 * [--config-dir <dir>]` builds one project and exits 0, or prints why it could
 * not and exits 1. Run by `run-build.ts`.
 */

import { parseArgs } from 'node:util';

import { isRegistryError } from 'jsails/errors';

import { buildProject } from './build-project.js';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    test: { type: 'boolean', default: false },
    'public-dir': { type: 'string' },
    'config-dir': { type: 'string' },
  },
});
const [rootDir = process.cwd()] = positionals;
const publicDir = values['public-dir'];
const configDir = values['config-dir'];

/**
 * What a failed build prints. The bundler's messages name the module, the
 * position and the code frame of the developer's own source, which is what a
 * build failure is read for; the framework's errors are one line.
 */
function describe(error: unknown): string {
  if (isRegistryError(error)) {
    const { message, suggestion } = error as Error & { readonly suggestion?: string };
    return suggestion === undefined ? message : `${message} (${suggestion})`;
  }
  return error instanceof Error ? error.message : 'the build failed';
}

try {
  await buildProject({
    rootDir,
    test: values.test,
    ...(publicDir === undefined ? {} : { publicDir }),
    ...(configDir === undefined ? {} : { configDir }),
  });
} catch (error) {
  console.error(`jsails build: ${describe(error)}`);
  process.exitCode = 1;
}
