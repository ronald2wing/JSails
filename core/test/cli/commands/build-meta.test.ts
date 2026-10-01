/**
 * Tests for `runMetaCommand` (`jsails build:meta`): it runs the `@jsails/dev`
 * installed for the project, and refuses value-free when there is none or it
 * is not one the framework can drive.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { after, describe, it } from 'node:test';

import { runMetaCommand } from '../../../src/cli/commands/build-meta.js';

const createdDirs: string[] = [];

after(() => {
  for (const dir of createdDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'jsails-meta-cmd-'));
  createdDirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'meta-app', type: 'module' }));
  return dir;
}

/** Install a stand-in `@jsails/dev` under the project whose entry is `source`. */
function installDev(root: string, source: string): void {
  const dir = join(root, 'node_modules', '@jsails', 'dev');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: '@jsails/dev', type: 'module', exports: './index.js' }),
  );
  writeFileSync(join(dir, 'index.js'), source);
}

/** A stand-in runner that records what it was handed and prints one line to each stream. */
const RECORDING_RUNNER = `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
export async function runBuildMeta({ rootDir, stdout, stderr }) {
  writeFileSync(join(rootDir, 'ran.json'), JSON.stringify({ rootDir }));
  stdout('dev out');
  stderr('dev err');
  return 7;
}
`;

/** Capture `console.log`/`console.error` so tests can assert on output. */
function captureConsole(): { logs: string[]; errors: string[]; restore: () => void } {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  };
  return {
    logs,
    errors,
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

async function run(dir?: string) {
  const cap = captureConsole();
  try {
    const code = await runMetaCommand(dir === undefined ? {} : { dir });
    return { code, logs: cap.logs, errors: cap.errors };
  } finally {
    cap.restore();
  }
}

describe('runMetaCommand', () => {
  it("runs the project's @jsails/dev and returns its exit code", async () => {
    const root = makeProject();
    installDev(root, RECORDING_RUNNER);

    const { code, logs, errors } = await run(root);

    assert.equal(code, 7);
    assert.deepEqual(logs, ['dev out']);
    assert.deepEqual(errors, ['dev err']);
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'ran.json'), 'utf8')), { rootDir: root });
  });

  it('defaults the project root to the current working directory', async () => {
    const root = makeProject();
    installDev(root, RECORDING_RUNNER);
    const originalCwd = process.cwd();
    let code: number;
    try {
      process.chdir(root);
      code = (await run()).code;
    } finally {
      process.chdir(originalCwd);
    }

    assert.equal(code, 7);
    // The working directory is the real path, which differs from `root` when
    // the temporary directory is behind a symlink.
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'ran.json'), 'utf8')), {
      rootDir: realpathSync(root),
    });
  });

  it('refuses a project without @jsails/dev, naming the install line', async () => {
    const root = makeProject();

    const { code, logs, errors } = await run(root);

    assert.equal(code, 1);
    assert.deepEqual(logs, []);
    const text = errors.join('\n');
    assert.match(text, /@jsails\/dev is not installed in this project/);
    assert.match(text, /npm install --save-dev @jsails\/dev/);
    assert.doesNotMatch(text, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });

  it('refuses a @jsails/dev that does not export runBuildMeta', async () => {
    const root = makeProject();
    installDev(root, 'export const somethingElse = 1;\n');

    const { code, errors } = await run(root);

    assert.equal(code, 1);
    assert.match(errors.join('\n'), /does not export runBuildMeta/);
  });
});
