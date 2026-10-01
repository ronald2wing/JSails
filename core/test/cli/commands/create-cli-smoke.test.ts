/**
 * End-to-end smoke of `jsails create --cli`: scaffold the CLI-only preset,
 * build it with `jsails build` (the repo's `@jsails/dev`), and run its sample
 * commands through the CLI. It is a serial chain of child processes, so it lives apart
 * from the other `create` cases and runs beside them.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

import { runCli as spawnCli, type ProcessResult } from '../spawn-cli.js';

/** The framework package root, resolved from the compiled test module. */
const PACKAGE_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));

/** The repo's own build package, which the fixture installs by a link. */
const DEV_PACKAGE_ROOT = join(PACKAGE_ROOT, '..', 'packages', 'dev');

const workspace = mkdtempSync(join(tmpdir(), 'jsails-create-cli-smoke-'));

after(() => {
  rmSync(workspace, { recursive: true, force: true });
});

function runCli(args: string[], cwd: string): Promise<ProcessResult> {
  return spawnCli(args, { cwd });
}

describe('cli: --cli smoke', () => {
  it('scaffolds, compiles, and runs the hello command end to end', async () => {
    const create = await runCli(['create', 'cli-smoke', '--cli', '--no-git'], workspace);
    assert.equal(create.status, 0, create.stderr);

    const dir = join(workspace, 'cli-smoke');

    // Resolve `jsails` and `@jsails/dev` without a real `npm install`: link the
    // repo's own packages into the fixture's node_modules. This keeps the smoke
    // offline.
    const nodeModules = join(dir, 'node_modules');
    mkdirSync(join(nodeModules, '@jsails'), { recursive: true });
    symlinkSync(PACKAGE_ROOT, join(nodeModules, 'jsails'), 'dir');
    symlinkSync(DEV_PACKAGE_ROOT, join(nodeModules, '@jsails', 'dev'), 'dir');

    const build = await runCli(['build'], dir);
    assert.equal(build.status, 0, build.stderr);
    assert.ok(existsSync(join(dir, 'dist', 'manifest.js')), 'the manifest is built');
    assert.ok(existsSync(join(dir, 'dist', 'commands', 'hello.js')), 'hello.js is compiled');
    assert.match(build.stdout, /no page or public file to export/);

    // The three invocations only read the compiled project, so they run at once.
    const [run, help, about] = await Promise.all([
      runCli(['hello', 'World'], dir),
      runCli(['hello', '--help'], dir),
      runCli(['about'], dir),
    ]);

    // Run the sample command with an explicit name (no interactive prompt).
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Hello, World!/);

    // `jsails <name>` runs the commands the manifest lists; the CLI shape also ships a
    // real app config, so a config-declared command loads it.
    assert.equal(existsSync(join(dir, 'jsails.app.js')), true);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /hello - Greet someone by name/);

    // The app config declares an `about` command (plain ESM, no `dist/`
    // import, so it loads as it is).
    assert.equal(about.status, 0, about.stderr);
    assert.match(about.stdout, /JSails CLI project/);
  });
});
