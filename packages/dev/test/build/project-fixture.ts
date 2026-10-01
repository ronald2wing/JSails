/** A project on disk for the build tests, and the build of one. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runBuild, type RunBuildOptions } from '../../src/index.js';

// Below the package's own `dist/`, where the packages an app imports resolve.
const FIXTURES = fileURLToPath(new URL('..', import.meta.url));

export type Files = Readonly<Record<string, string>>;

/** Write `files` below `root`. */
export function write(root: string, files: Files): void {
  for (const [path, contents] of Object.entries(files)) {
    const absolute = join(root, ...path.split('/'));
    mkdirSync(join(absolute, '..'), { recursive: true });
    writeFileSync(absolute, contents);
  }
}

/** A project of `files` that the test's end removes. */
export function project(t: TestContext, files: Files): string {
  const root = mkdtempSync(join(FIXTURES, 'app-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, { 'package.json': '{ "name": "app", "type": "module" }\n', ...files });
  return root;
}

/** Build the project at `root` as `jsails build` does, answering what it printed. */
export async function build(
  root: string,
  options: Pick<RunBuildOptions, 'test' | 'publicDir' | 'configDir'> = {},
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runBuild({
    rootDir: root,
    env: process.env,
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    ...options,
  });
  return { code, stdout, stderr, output: [...stdout, ...stderr].join('\n') };
}
